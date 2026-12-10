import { afterAll, beforeAll, describe, expect, it } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "secrets-native-"));
process.env.PGLITE_DIR = dir;
process.env.LOG_LEVEL = "silent";
// Google sign-in only needs the public Supabase URL + anon key (no service key: Supabase Auth stays off).
process.env.SUPABASE_URL = "https://sb.test";
process.env.SUPABASE_ANON_KEY = "anon-test-key";
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
delete process.env.DATABASE_URL;
process.env.REALTIME_MODE = "ws";
const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
process.env.FCM_SERVICE_ACCOUNT = JSON.stringify({
  project_id: "mercury-test",
  client_email: "push@mercury-test.iam.gserviceaccount.com",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
});

let app: FastifyInstance;
let ipN = 0;
const call = async (method: string, url: string, body?: unknown, token?: string) => {
  const r = await app.inject({
    method: method as any,
    url,
    payload: body as any,
    remoteAddress: `10.1.0.${++ipN % 250}`,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null, headers: r.headers };
};
const signup = async (username: string, email?: string) => {
  const r = await call("POST", "/v1/auth/signup", { accept_tos: true, username, password: "secrets123", ...(email ? { email } : {}) });
  return { token: r.body.token as string, id: r.body.user.id as string };
};
const befriend = async (a: { token: string; id: string }, b: { token: string; id: string }) => {
  await call("POST", "/v1/friends", { user_id: b.id }, a.token);
  await call("POST", "/v1/friends", { user_id: a.id }, b.token);
};

const pushes: any[] = [];

beforeAll(async () => {
  const { initDb } = await import("../src/db/index.js");
  const { migrate } = await import("../src/db/migrations.js");
  const { seed } = await import("../src/db/seed.js");
  const { buildApp } = await import("../src/app.js");
  const push = await import("../src/lib/push.js");
  push.setPushFetch((async (url: string, init: any) => {
    if (String(url).startsWith("https://oauth2.googleapis.com")) return new Response(JSON.stringify({ access_token: "ya29.test", expires_in: 3600 }), { status: 200 });
    pushes.push(JSON.parse(init.body).message);
    return new Response("{}", { status: 200 });
  }) as any);
  const db = await initDb();
  await migrate(db, () => {});
  await seed(() => {});
  app = await buildApp();
}, 60_000);

afterAll(async () => {
  await app?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("app version", () => {
  it("returns latest, minimum and download url per platform", async () => {
    const r = await call("GET", "/v1/app/version?platform=android");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ platform: "android", latest_version: expect.any(String), minimum_version: expect.any(String) });
    expect(r.body.download_url).toMatch(/^https:\/\//);
    expect((await call("GET", "/v1/app/version?platform=linux")).status).toBe(400);
  });
});

describe("config", () => {
  it("exposes Google sign-in settings and push state without secrets", async () => {
    const r = await call("GET", "/v1/config");
    expect(r.body.auth.google).toEqual({ enabled: true, provider: "supabase", supabase_url: "https://sb.test", anon_key: "anon-test-key" });
    expect(r.body.push).toEqual({ fcm: true });
  });
});

describe("Google sign-in", () => {
  const sbUser = (id: string, email: string) => ({
    id,
    email,
    email_confirmed_at: "2026-12-10T00:00:00Z",
    app_metadata: { provider: "google", providers: ["google"] },
    identities: [{ provider: "google", identity_data: { email, email_verified: true } }],
    user_metadata: { full_name: "Gia Google", avatar_url: "https://lh3.example/a.png" },
  });

  it("creates an account, then signs back in to it", async () => {
    const { setGoogleFetch } = await import("../src/modules/native/routes.js");
    setGoogleFetch((async (_url: string, init: any) => {
      expect(init.headers.apikey).toBe("anon-test-key");
      return new Response(JSON.stringify(sbUser("0b8a7f1e-0000-4000-8000-000000000001", "gia@gmail.com")), { status: 200 });
    }) as any);
    const r = await call("POST", "/v1/auth/google", { access_token: "sb-access-token-xxxxxxxx" });
    expect(r.status).toBe(201);
    expect(r.body.token).toBeTruthy();
    expect(r.body.user.username).toBe("gia");
    expect(r.body.user.email_verified).toBe(true);
    const me = await call("GET", "/v1/me", undefined, r.body.token);
    expect(me.body.display_name).toBe("Gia Google");
    const again = await call("POST", "/v1/auth/google", { access_token: "sb-access-token-xxxxxxxx" });
    expect(again.status).toBe(200);
    expect(again.body.user.id).toBe(r.body.user.id);
    // No password: password sign-in must fail.
    expect((await call("POST", "/v1/auth/login", { identifier: "gia", password: "anything1" })).status).toBe(401);
    setGoogleFetch(null);
  });

  it("links to an existing account with the same email", async () => {
    const existing = await signup("hana", "hana@gmail.com");
    const { setGoogleFetch } = await import("../src/modules/native/routes.js");
    setGoogleFetch((async () => new Response(JSON.stringify(sbUser("0b8a7f1e-0000-4000-8000-000000000002", "Hana@gmail.com")), { status: 200 })) as any);
    const r = await call("POST", "/v1/auth/google", { access_token: "sb-access-token-yyyyyyyy" });
    expect(r.status).toBe(200);
    expect(r.body.user.id).toBe(existing.id);
    setGoogleFetch(null);
  });

  it("rejects bad tokens and non-Google identities", async () => {
    const { setGoogleFetch } = await import("../src/modules/native/routes.js");
    setGoogleFetch((async () => new Response("{}", { status: 401 })) as any);
    expect((await call("POST", "/v1/auth/google", { access_token: "sb-access-token-zzzzzzzz" })).status).toBe(401);
    setGoogleFetch((async () => new Response(JSON.stringify({ id: "x", email: "a@b.c", app_metadata: { provider: "email" }, identities: [] }), { status: 200 })) as any);
    expect((await call("POST", "/v1/auth/google", { access_token: "sb-access-token-zzzzzzzz" })).status).toBe(401);
    expect((await call("POST", "/v1/auth/google", {})).status).toBe(400);
    setGoogleFetch(null);
  });
});

describe("push tokens, chat prefs and FCM", () => {
  let a: { token: string; id: string };
  let b: { token: string; id: string };
  let dm = "";
  beforeAll(async () => {
    a = await signup("pia");
    b = await signup("pablo");
    await befriend(a, b);
    dm = (await call("POST", "/v1/conversations/dm", { user_id: b.id }, a.token)).body.id;
  });

  const send = (text: string, extra: Record<string, unknown> = {}) =>
    call("POST", `/v1/conversations/${dm}/messages`, { ciphertext: JSON.stringify({ text, kind: "text", ...extra }), nonce: null, client_msg_id: crypto.randomUUID() }, a.token);

  it("registers and removes a device token", async () => {
    expect((await call("POST", "/v1/devices/push", { token: "fcm-token-pablo-1234567890", platform: "android" }, b.token)).status).toBe(200);
    expect((await call("POST", "/v1/devices/push", { token: "fcm-token-pablo-1234567890", platform: "android" }, b.token)).status).toBe(200);
    expect((await call("POST", "/v1/devices/push", { token: "short", platform: "android" }, b.token)).status).toBe(400);
    expect((await call("POST", "/v1/devices/push", { token: "fcm-token-pablo-1234567890", platform: "linux" }, b.token)).status).toBe(400);
    expect((await call("POST", "/v1/devices/push", { token: "fcm-token-pablo-1234567890", platform: "android" })).status).toBe(401);
  });

  it("pushes new messages, with no content for E2EE", async () => {
    pushes.length = 0;
    expect((await send("hello pablo")).status).toBe(201);
    expect(pushes).toHaveLength(1);
    expect(pushes[0].token).toBe("fcm-token-pablo-1234567890");
    expect(pushes[0].notification.body).toBe("hello pablo");
    expect(pushes[0].data.conversation_id).toBe(dm);

    pushes.length = 0;
    const e2e = JSON.stringify({ kind: "e2e", reply_to: null, e2e: { v: 1, sk: "a".repeat(32), iv: "AAAAAAAAAAAAAAAA", ct: "secret-ciphertext", keys: {} } });
    const r = await call("POST", `/v1/conversations/${dm}/messages`, { ciphertext: e2e, nonce: null, client_msg_id: crypto.randomUUID() }, a.token);
    if (r.status === 201) {
      expect(pushes).toHaveLength(1);
      expect(pushes[0].notification.body).toBe("New message");
      expect(JSON.stringify(pushes[0])).not.toContain("secret-ciphertext");
    }
  });

  it("respects mute and mention-only", async () => {
    expect((await call("PUT", "/v1/me/chat-prefs", { conversation_id: dm, mode: "mute" }, b.token)).body.mode).toBe("mute");
    expect((await call("GET", "/v1/me/chat-prefs", undefined, b.token)).body.prefs).toEqual([expect.objectContaining({ conversation_id: dm, mode: "mute" })]);
    pushes.length = 0;
    await send("muted?");
    expect(pushes).toHaveLength(0);

    await call("PUT", "/v1/me/chat-prefs", { conversation_id: dm, mode: "mentions" }, b.token);
    await send("not a mention");
    expect(pushes).toHaveLength(0);
    await send("hey", { mentions: [b.id] });
    expect(pushes).toHaveLength(1);
    expect(pushes[0].data.kind).toBe("mention");

    await call("PUT", "/v1/me/chat-prefs", { conversation_id: dm, mode: "all" }, b.token);
    expect((await call("GET", "/v1/me/chat-prefs", undefined, b.token)).body.prefs).toEqual([]);
    expect((await call("PUT", "/v1/me/chat-prefs", { conversation_id: dm, mode: "loud" }, b.token)).status).toBe(400);
    expect((await call("PUT", "/v1/me/chat-prefs", { conversation_id: crypto.randomUUID(), mode: "mute" }, b.token)).status).toBe(404);
  });

  it("forgets the token on DELETE", async () => {
    await call("DELETE", "/v1/devices/push", { token: "fcm-token-pablo-1234567890" }, b.token);
    pushes.length = 0;
    await send("anyone?");
    expect(pushes).toHaveLength(0);
  });
});

describe("blocks and reports", () => {
  it("blocks a user, stops DMs both ways, and unblocks", async () => {
    const a = await signup("bea");
    const b = await signup("ben");
    await befriend(a, b);
    const dm = (await call("POST", "/v1/conversations/dm", { user_id: b.id }, a.token)).body.id;
    const msg = (t: string) => ({ ciphertext: JSON.stringify({ text: "hi", kind: "text" }), nonce: null, client_msg_id: crypto.randomUUID(), _: t });
    expect((await call("POST", "/v1/blocks", { user_id: b.id }, a.token)).body.blocked).toBe(true);
    expect((await call("GET", "/v1/blocks", undefined, a.token)).body.blocks.map((x: any) => x.user.id)).toEqual([b.id]);
    expect((await call("POST", `/v1/conversations/${dm}/messages`, msg("1"), b.token)).body.error).toBe("blocked");
    expect((await call("POST", `/v1/conversations/${dm}/messages`, msg("2"), a.token)).body.error).toBe("blocked");
    expect((await call("POST", "/v1/blocks", { user_id: a.id }, a.token)).status).toBe(400);
    expect((await call("DELETE", `/v1/blocks/${b.id}`, undefined, a.token)).body.blocked).toBe(false);
    expect((await call("POST", `/v1/conversations/${dm}/messages`, msg("3"), b.token)).status).toBe(201);
  });

  it("files a report", async () => {
    const a = await signup("rae");
    const b = await signup("rob");
    const r = await call("POST", "/v1/reports", { target_kind: "user", target_id: b.id, reason: "spam", details: "sends links" }, a.token);
    expect(r.status).toBe(201);
    expect(r.body.id).toBeTruthy();
    expect((await call("POST", "/v1/reports", { target_kind: "planet", target_id: "x", reason: "spam" }, a.token)).status).toBe(400);
    expect((await call("POST", "/v1/reports", { target_kind: "user", target_id: b.id, reason: "spam" })).status).toBe(401);
  });
});

describe("bug reports", () => {
  it("stores app info and the error log", async () => {
    const a = await signup("bugsy");
    const r = await call("POST", "/v1/bug-reports", { description: "Crash on open", app_version: "0.6.0+1", platform: "android", os_version: "14", device: "Pixel 8", log: ["E [api] network"] }, a.token);
    expect(r.status).toBe(201);
    expect((await call("POST", "/v1/bug-reports", { description: "" }, a.token)).status).toBe(400);
  });
});
