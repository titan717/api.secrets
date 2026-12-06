import { afterAll, beforeAll, describe, expect, it } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import type { FastifyInstance } from "fastify";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "secrets-test-"));
process.env.PGLITE_DIR = dir;
process.env.MAX_FAILED_LOGINS = "3";
process.env.LOG_LEVEL = "silent";
delete process.env.DATABASE_URL;

let app: FastifyInstance;
let ipN = 0;
const call = async (method: string, url: string, body?: unknown, token?: string) => {
  const r = await app.inject({
    method: method as any,
    url,
    payload: body as any,
    remoteAddress: `10.0.0.${++ipN % 250}`,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null, headers: r.headers };
};

beforeAll(async () => {
  const { initDb } = await import("../src/db/index.js");
  const { migrate } = await import("../src/db/migrations.js");
  const { seed } = await import("../src/db/seed.js");
  const { buildApp } = await import("../src/app.js");
  const db = await initDb();
  await migrate(db, () => {});
  await seed(() => {});
  app = await buildApp();
}, 60_000);

afterAll(async () => {
  await app?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("auth", () => {
  let ava = "";
  it("signs up with username + email and returns a verify token in dev", async () => {
    const r = await call("POST", "/v1/auth/signup", { accept_tos: true, username: "ava", password: "secrets123", email: "Ava@Example.com", display_name: "Ava" });
    expect(r.status).toBe(201);
    expect(r.body.token).toBeTruthy();
    expect(r.body.dev_token).toBeTruthy();
    ava = r.body.token;
    const v = await call("POST", "/v1/auth/verify-email", { token: r.body.dev_token });
    expect(v.body.verified).toBe(true);
  });

  it("rejects a taken username and a taken email", async () => {
    expect((await call("POST", "/v1/auth/signup", { accept_tos: true, username: "ava", password: "secrets123" })).body.error).toBe("username_taken");
    expect((await call("POST", "/v1/auth/signup", { accept_tos: true, username: "ava2", password: "secrets123", email: "ava@example.com" })).body.error).toBe("email_taken");
  });

  it("logs in by username, @username and email", async () => {
    for (const identifier of ["ava", "@Ava", "AVA@example.com"]) {
      const r = await call("POST", "/v1/auth/login", { identifier, password: "secrets123" });
      expect(r.status, identifier).toBe(200);
      expect(r.body.user.username).toBe("ava");
    }
    expect((await call("POST", "/v1/auth/login", { username: "ava", password: "secrets123" })).status).toBe(200);
  });

  it("reports email availability", async () => {
    expect((await call("GET", "/v1/auth/email-available?email=ava@example.com")).body.available).toBe(false);
    expect((await call("GET", "/v1/auth/email-available?email=new@example.com")).body.available).toBe(true);
  });

  it("locks after repeated wrong passwords and reset unlocks", async () => {
    await call("POST", "/v1/auth/signup", { accept_tos: true, username: "lockme", password: "rightpass1", email: "lock@example.com" });
    for (let i = 0; i < 3; i++) expect((await call("POST", "/v1/auth/login", { identifier: "lockme", password: "nope" })).status).toBe(401);
    const locked = await call("POST", "/v1/auth/login", { identifier: "lockme", password: "rightpass1" });
    expect(locked.status).toBe(423);
    expect(locked.body.error).toBe("locked");
    const f = await call("POST", "/v1/auth/forgot-password", { email: "lock@example.com" });
    expect(f.body.dev_token).toBeTruthy();
    expect((await call("POST", "/v1/auth/reset-password", { token: f.body.dev_token, password: "newpass123" })).status).toBe(200);
    expect((await call("POST", "/v1/auth/login", { identifier: "lock@example.com", password: "newpass123" })).status).toBe(200);
  });

  it("forgot-password does not reveal unknown emails", async () => {
    const r = await call("POST", "/v1/auth/forgot-password", { email: "ghost@example.com" });
    expect(r.status).toBe(200);
    expect(r.body.dev_token).toBeUndefined();
  });

  it("refuses to change to the same password", async () => {
    const r = await call("POST", "/v1/auth/change-password", { current_password: "secrets123", new_password: "secrets123" }, ava);
    expect(r.status).toBe(400);
    expect(r.body.error).toBe("same_password");
  });

  it("sets security headers", async () => {
    const r = await call("GET", "/health");
    expect(r.headers["x-content-type-options"]).toBe("nosniff");
    expect(r.headers["x-frame-options"]).toBe("DENY");
  });
});

describe("friends, config, changelog", () => {
  let a = "";
  let bId = "";
  let b = "";
  beforeAll(async () => {
    a = (await call("POST", "/v1/auth/signup", { accept_tos: true, username: "finn", password: "secrets123" })).body.token;
    const rb = await call("POST", "/v1/auth/signup", { accept_tos: true, username: "fern", password: "secrets123" });
    b = rb.body.token;
    bId = rb.body.user.id;
  });

  it("sends, accepts and removes friend requests and gates DMs on friendship", async () => {
    const aId = (await call("GET", "/v1/me", undefined, a)).body.id ?? (await call("GET", "/v1/me", undefined, a)).body.user?.id;
    expect((await call("POST", "/v1/conversations/dm", { user_id: bId }, a)).body.error).toBe("friends_only");
    const req = await call("POST", "/v1/friends", { user_id: bId }, a);
    expect(req.status).toBe(201);
    expect(req.body.status).toBe("outgoing");
    expect((await call("POST", "/v1/friends", { user_id: bId }, a)).body.status).toBe("outgoing");
    const human = (r: any) => r.body.filter((u: any) => !u.official).map((u: any) => u.username);
    expect(human(await call("GET", "/v1/friends", undefined, a))).toEqual([]);
    const inbox = await call("GET", "/v1/friends/requests", undefined, b);
    expect(inbox.body.incoming.map((u: any) => u.username)).toEqual(["finn"]);
    const n = await call("GET", "/v1/notifications", undefined, b);
    expect(JSON.stringify(n.body)).toContain("@finn sent you a friend request");
    expect((await call("POST", "/v1/friends", { user_id: aId }, b)).body.status).toBe("friends");
    expect(human(await call("GET", "/v1/friends", undefined, a))).toEqual(["fern"]);
    expect((await call("GET", `/v1/friends/status/${bId}`, undefined, a)).body.status).toBe("friends");
    expect((await call("POST", "/v1/conversations/dm", { user_id: bId }, a)).status).toBeLessThan(300);
    expect((await call("DELETE", `/v1/friends/${bId}`, undefined, a)).status).toBe(200);
    expect(human(await call("GET", "/v1/friends", undefined, a))).toEqual([]);
  });

  it("requires accepting the terms at sign-up", async () => {
    const r = await call("POST", "/v1/auth/signup", { username: "notos", password: "secrets123" });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe("tos_required");
  });

  it("stores an end-to-end key and serves only the public half to others", async () => {
    const kp = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
    const pub = Buffer.from(await crypto.subtle.exportKey("spki", kp.publicKey)).toString("base64url");
    const backup = { v: 1, kdf: "pbkdf2-sha256", salt: "c2FsdHNhbHRzYWx0c2FsdA", iter: 600000, iv: "aXZpdml2aXZpdml2", ct: "Y2lwaGVyY2lwaGVy" };
    const put = await call("PUT", "/v1/me/e2e", { public_key: pub, key_id: (await import("node:crypto")).createHash("sha256").update(Buffer.from(pub, "base64url")).digest("hex").slice(0, 32), backup }, a);
    expect(put.body.error ?? "").toBe("");
    expect(put.status).toBeLessThan(300);
    const mine = await call("GET", "/v1/me/e2e", undefined, a);
    expect(mine.body.backup).toBeTruthy();
    const aId = (await call("GET", "/v1/me", undefined, a)).body.id;
    const others = await call("GET", `/v1/keys?user_ids=${aId}`, undefined, b);
    expect(JSON.stringify(others.body)).toContain(pub);
    expect(JSON.stringify(others.body)).not.toContain("Y2lwaGVyY2lwaGVy");
  });

  it("lists connections and hides private ones from others", async () => {
    const put = await call("PUT", "/v1/me/connections/website", { handle: "https://finn.dev" }, a);
    expect(put.status).toBeLessThan(300);
    const aId = (await call("GET", "/v1/me", undefined, a)).body.id;
    expect(JSON.stringify((await call("GET", `/v1/users/${aId}/connections`, undefined, b)).body)).toContain("finn.dev");
    await call("PUT", "/v1/me/connections/website", { handle: "https://finn.dev", visible: false }, a);
    expect(JSON.stringify((await call("GET", `/v1/users/${aId}/connections`, undefined, b)).body)).not.toContain("finn.dev");
    expect((await call("PUT", "/v1/me/connections/website", { handle: "javascript:alert(1)" }, a)).status).toBe(400);
  });

  it("serves public config", async () => {
    const r = await call("GET", "/v1/config");
    expect(r.status).toBe(200);
    expect(r.body.features).toBeTruthy();
  });

  it("tracks unseen changelog entries per user", async () => {
    const first = await call("GET", "/v1/changelog", undefined, a);
    expect(first.body.entries.length).toBeGreaterThan(0);
    expect(first.body.unseen).toBeGreaterThan(0);
    await call("POST", "/v1/changelog/seen", {}, a);
    expect((await call("GET", "/v1/changelog", undefined, a)).body.unseen).toBe(0);
  });
});

describe("ai", () => {
  it("is healthy and requires sign-in to chat", async () => {
    expect((await call("GET", "/ai/health")).body.ok).toBe(true);
    expect((await call("POST", "/ai/v1/chat", { provider: "openrouter", model: "x", messages: [{ role: "user", content: "hi" }] })).status).toBe(401);
  });
  it("asks for a key when none is configured", async () => {
    const t = (await call("POST", "/v1/auth/signup", { accept_tos: true, username: "aiuser", password: "secrets123" })).body.token;
    const r = await call("POST", "/ai/v1/chat", { provider: "gemini", model: "gemini-2.5-flash", messages: [{ role: "user", content: "hi" }] }, t);
    expect(r.status).toBe(401);
    expect(r.body.error).toBe("missing_key");
  });
  it("echoes Gemini thought signatures and runs app tools", async () => {
    const t = (await call("POST", "/v1/auth/signup", { accept_tos: true, username: "aisig", password: "secrets123" })).body.token;
    const realFetch = globalThis.fetch;
    const bodies: any[] = [];
    const sse = (chunks: unknown[]) =>
      new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    (globalThis as any).fetch = async (url: string, init: any) => {
      if (!String(url).includes("/chat/completions")) return realFetch(url, init);
      const body = JSON.parse(init.body);
      bodies.push(body);
      if (bodies.length === 1)
        return sse([
          { choices: [{ delta: { tool_calls: [{ id: "c1", type: "function", function: { name: "list_tasks", arguments: "{}" }, extra_content: { google: { thought_signature: "SIG1" } } }] } }] },
          { choices: [{ delta: { tool_calls: [{ id: "c2", type: "function", function: { name: "app_ping", arguments: "{}" } }] } }] },
        ]);
      return sse([{ choices: [{ delta: { content: "done" } }] }]);
    };
    try {
      const { activeRunIds } = await import("../src/modules/ai/routes.js");
      const run = app.inject({
        method: "POST",
        url: "/ai/v1/chat",
        headers: { authorization: `Bearer ${t}`, "x-provider-key": "k" },
        payload: {
          provider: "gemini",
          model: "gemini-3-flash",
          agent_mode: true,
          tools_enabled: { github: false, secrets: true },
          auto_approve: false,
          effort: { level: "low" },
          messages: [{ role: "user", content: "hi" }],
          client_tools: [{ name: "app_ping", description: "ping", parameters: { type: "object", properties: {} } }],
        },
      });
      let runId: string | undefined;
      for (let i = 0; i < 100 && !runId; i++) {
        await new Promise((r) => setTimeout(r, 30));
        runId = activeRunIds()[0];
      }
      expect(runId).toBeTruthy();
      for (let i = 0; i < 100 && bodies.length < 1; i++) await new Promise((r) => setTimeout(r, 30));
      await new Promise((r) => setTimeout(r, 200));
      const posted = await call("POST", `/ai/v1/chat/${runId}/result`, { call_id: "c2", result: { pong: true } }, t);
      expect(posted.status).toBe(200);
      const res = await run;
      expect(res.body).toContain('"type":"client_tool"');
      expect(res.body).toContain('"type":"done"');
      const second = bodies[1];
      const assistant = second.messages.find((m: any) => m.role === "assistant" && m.tool_calls);
      expect(assistant.tool_calls).toHaveLength(2);
      expect(assistant.tool_calls[0].extra_content.google.thought_signature).toBe("SIG1");
      const toolMsg = second.messages.find((m: any) => m.role === "tool" && m.tool_call_id === "c2");
      expect(JSON.parse(toolMsg.content)).toEqual({ pong: true });
      expect(bodies[0].tools.some((x: any) => x.function.name === "app_ping")).toBe(true);
    } finally {
      (globalThis as any).fetch = realFetch;
    }
  }, 20_000);
});
