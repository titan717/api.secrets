import { afterAll, beforeAll, describe, expect, it } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import type { FastifyInstance } from "fastify";

// A fake Supabase project: just enough of Auth and Storage for the server's calls.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "secrets-sb-"));
process.env.PGLITE_DIR = dir;
process.env.LOG_LEVEL = "silent";
process.env.SUPABASE_URL = "https://proj.supabase.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key";
process.env.SUPABASE_ANON_KEY = "anon-key";
process.env.SUPABASE_JWT_SECRET = "sb-jwt-secret-for-tests-only-0123456789";
delete process.env.DATABASE_URL;

const users = new Map<string, { id: string; email: string; password: string; confirmed: boolean }>();
const objects = new Map<string, Buffer>();
const calls: string[] = [];
const broadcasts: { topic: string; event: string; payload: any }[] = [];

const fake = async (input: any, init: any = {}): Promise<Response> => {
  const url = new URL(String(input));
  const method = init.method ?? "GET";
  const body = typeof init.body === "string" ? JSON.parse(init.body) : init.body;
  const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
  calls.push(`${method} ${url.pathname}`);
  if (url.pathname === "/auth/v1/admin/users" && method === "POST") {
    if ([...users.values()].some((u) => u.email === body.email)) return json(422, { msg: "A user with this email address has already been registered" });
    const u = { id: randomUUID(), email: body.email, password: body.password, confirmed: !!body.email_confirm };
    users.set(u.id, u);
    return json(200, { id: u.id, email: u.email });
  }
  const m = /^\/auth\/v1\/admin\/users\/(.+)$/.exec(url.pathname);
  if (m) {
    const u = users.get(decodeURIComponent(m[1]));
    if (!u) return json(404, { msg: "User not found" });
    if (method === "PUT") {
      if (body.password) u.password = body.password;
      if (body.email_confirm) u.confirmed = true;
      return json(200, { id: u.id, email: u.email });
    }
    if (method === "DELETE") {
      users.delete(u.id);
      return json(200, {});
    }
  }
  if (url.pathname === "/auth/v1/token") {
    const u = [...users.values()].find((x) => x.email === body.email);
    if (!u || u.password !== body.password) return json(400, { error: "invalid_grant", error_description: "Invalid login credentials" });
    return json(200, { access_token: "x", user: { id: u.id } });
  }
  if (url.pathname === "/realtime/v1/api/broadcast") {
    broadcasts.push(...body.messages);
    return json(202, {});
  }
  if (url.pathname.startsWith("/storage/v1/bucket")) return json(200, { id: "attachments" });
  const o = /^\/storage\/v1\/object\/attachments\/(.+)$/.exec(url.pathname);
  if (o) {
    const key = decodeURIComponent(o[1]);
    if (method === "POST") {
      objects.set(key, Buffer.from(init.body));
      return json(200, { Key: key });
    }
    const b = objects.get(key);
    return b ? new Response(b, { status: 200 }) : json(404, { message: "not found" });
  }
  return json(404, { message: `unhandled ${method} ${url.pathname}` });
};

let app: FastifyInstance;
let dbRef: any;
let ipN = 0;
const call = async (method: string, url: string, body?: unknown, token?: string) => {
  const r = await app.inject({
    method: method as any,
    url,
    payload: body as any,
    remoteAddress: `10.1.0.${++ipN % 250}`,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  return { status: r.statusCode, body: r.body ? (r.headers["content-type"]?.includes("json") ? JSON.parse(r.body) : r.rawPayload) : null };
};

beforeAll(async () => {
  const sb = await import("../src/lib/supabase.js");
  sb.setSupabaseFetch(fake as any);
  (await import("../src/modules/realtime/cloud.js")).setRealtimeFetch(fake as any);
  const { initDb } = await import("../src/db/index.js");
  const { migrate } = await import("../src/db/migrations.js");
  const { seed } = await import("../src/db/seed.js");
  const { buildApp } = await import("../src/app.js");
  dbRef = await initDb();
  await migrate(dbRef, () => {});
  await seed(() => {});
  app = await buildApp();
}, 60_000);

afterAll(async () => {
  await app?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("Supabase auth", () => {
  let token = "";
  it("signs up through Supabase and keeps no password hash", async () => {
    const r = await call("POST", "/v1/auth/signup", { accept_tos: true, username: "rhea", password: "secrets123", email: "rhea@example.com" });
    expect(r.status).toBe(201);
    token = r.body.token;
    const row = await dbRef.one(`SELECT password_hash, supabase_id FROM users WHERE username = 'rhea'`);
    expect(row.password_hash).toBe("supabase");
    expect(users.get(row.supabase_id)?.email).toBe("rhea@example.com");
    expect((await call("GET", "/health")).body.auth).toBe("supabase");
  });

  it("gives the Supabase identity back when the username is taken", async () => {
    const before = users.size;
    const r = await call("POST", "/v1/auth/signup", { accept_tos: true, username: "rhea", password: "secrets123", email: "other@example.com" });
    expect(r.body.error).toBe("username_taken");
    expect(users.size).toBe(before);
  });

  it("checks passwords with Supabase", async () => {
    expect((await call("POST", "/v1/auth/login", { identifier: "rhea", password: "nope-nope" })).status).toBe(401);
    expect((await call("POST", "/v1/auth/login", { identifier: "rhea@example.com", password: "secrets123" })).status).toBe(200);
  });

  it("changes the password in Supabase", async () => {
    const r = await call("POST", "/v1/auth/change-password", { current_password: "secrets123", new_password: "brand-new-9" }, token);
    expect(r.status).toBe(200);
    expect((await call("POST", "/v1/auth/login", { identifier: "rhea", password: "brand-new-9" })).status).toBe(200);
  });

  it("accepts accounts with no email", async () => {
    const r = await call("POST", "/v1/auth/signup", { accept_tos: true, username: "quietone", password: "secrets123" });
    expect(r.status).toBe(201);
    expect((await call("POST", "/v1/auth/login", { identifier: "quietone", password: "secrets123" })).status).toBe(200);
  });

  it("moves a bcrypt account over on its next sign-in", async () => {
    const { hashPassword } = await import("../src/modules/auth/service.js");
    await dbRef.query(`INSERT INTO users (id, username, password_hash, display_name) VALUES ($1, 'oldtimer', $2, 'Old timer')`, [
      randomUUID(),
      await hashPassword("legacy-pass1"),
    ]);
    expect((await call("POST", "/v1/auth/login", { identifier: "oldtimer", password: "legacy-pass1" })).status).toBe(200);
    const row = await dbRef.one(`SELECT password_hash, supabase_id FROM users WHERE username = 'oldtimer'`);
    expect(row.password_hash).toBe("supabase");
    expect(row.supabase_id).toBeTruthy();
    expect((await call("POST", "/v1/auth/login", { identifier: "oldtimer", password: "legacy-pass1" })).status).toBe(200);
  });

  it("accepts supabase-js access tokens and lists them as a device", async () => {
    const row = await dbRef.one(`SELECT supabase_id FROM users WHERE username = 'rhea'`);
    const sid = randomUUID();
    const t = jwt.sign({ sub: row.supabase_id, role: "authenticated", session_id: sid }, process.env.SUPABASE_JWT_SECRET!, { audience: "authenticated", expiresIn: 600 });
    const me = await call("GET", "/v1/me", undefined, t);
    expect(me.status).toBe(200);
    expect(me.body.username).toBe("rhea");
    const forged = jwt.sign({ sub: row.supabase_id, role: "authenticated" }, "wrong-secret", { audience: "authenticated" });
    expect((await call("GET", "/v1/me", undefined, forged)).status).toBe(401);
    const devices = await call("GET", "/v1/auth/sessions", undefined, token);
    expect(JSON.stringify(devices.body)).toContain(sid);
  });

  it("stores uploads in Supabase Storage", async () => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    const boundary = "----mercury";
    const payload = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="dot.png"\r\nContent-Type: image/png\r\n\r\n`),
      png,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const up = await app.inject({
      method: "POST",
      url: "/v1/attachments",
      payload,
      headers: { authorization: `Bearer ${token}`, "content-type": `multipart/form-data; boundary=${boundary}` },
    });
    expect(up.statusCode).toBe(201);
    const att = up.json();
    expect([...objects.keys()].some((k) => k.endsWith(att.id))).toBe(true);
    const row = await dbRef.one(`SELECT data FROM attachments WHERE id = $1`, [att.id]);
    expect(row.data).toBeNull();
    const got = await app.inject({ method: "GET", url: att.url });
    expect(got.statusCode).toBe(200);
    expect(Buffer.compare(got.rawPayload, png)).toBe(0);
  });

  it("deletes the Supabase identity with the account", async () => {
    const row = await dbRef.one(`SELECT supabase_id FROM users WHERE username = 'rhea'`);
    const r = await app.inject({ method: "DELETE", url: "/v1/me", payload: { password: "brand-new-9" }, headers: { authorization: `Bearer ${token}` } });
    expect(r.statusCode).toBe(200);
    expect(users.has(row.supabase_id)).toBe(false);
  });
});

describe("Cloud realtime over Supabase", () => {
  let a = "", b = "", aId = "", bId = "", conv = "";
  it("hands out a private topic per user", async () => {
    const ra = await call("POST", "/v1/auth/signup", { accept_tos: true, username: "kiro", password: "secrets123" });
    const rb = await call("POST", "/v1/auth/signup", { accept_tos: true, username: "lumi", password: "secrets123" });
    a = ra.body.token; b = rb.body.token; aId = ra.body.user.id; bId = rb.body.user.id;
    await call("POST", "/v1/friends", { user_id: bId }, a);
    await call("POST", "/v1/friends", { user_id: aId }, b);
    const s = await call("POST", "/v1/rt/session", {}, a);
    expect(s.body.mode).toBe("supabase");
    expect(s.body.key).toBe("anon-key");
    expect(s.body.topic).toMatch(/^mx:[\w-]{32}$/);
    expect(JSON.stringify(s.body)).not.toContain("service-key");
    const s2 = await call("POST", "/v1/rt/session", {}, b);
    expect(s2.body.topic).not.toBe(s.body.topic);
    expect((await call("POST", "/v1/rt/session", {})).status).toBe(401);
    expect((await call("GET", "/health")).body.realtime).toBe("supabase");
  });

  it("sends a message over HTTP and broadcasts it to the other person", async () => {
    const dm = await call("POST", "/v1/conversations/dm", { user_id: bId }, a);
    conv = dm.body.conversation?.id ?? dm.body.id;
    expect(conv).toBeTruthy();
    const bTopic = (await call("POST", "/v1/rt/session", {}, b)).body.topic;
    broadcasts.length = 0;
    const r = await call("POST", "/v1/rt/frame", { t: "msg.send", conversation_id: conv, client_msg_id: "c1", device_id: "d", ciphertext: "aGk=", nonce: null }, a);
    expect(r.status).toBe(200);
    expect(r.body.frames[0].t).toBe("msg.ack");
    const toB = broadcasts.filter((m) => m.topic === bTopic);
    expect(toB.some((m) => m.payload.f.t === "msg.new")).toBe(true);
  });

  it("tracks presence with hello and bye", async () => {
    await call("POST", "/v1/rt/hello", {}, a);
    const h = await call("POST", "/v1/rt/hello", {}, b);
    expect(h.body.frames[0]).toEqual({ t: "ready", user_id: bId });
    expect(h.body.frames.find((f: any) => f.user_id === aId)?.online).toBe(true);
    await call("POST", "/v1/rt/bye", {}, a);
    const h2 = await call("POST", "/v1/rt/hello", {}, b);
    expect(h2.body.frames.find((f: any) => f.user_id === aId)?.online).toBe(false);
  });

  it("rejects junk frames", async () => {
    expect((await call("POST", "/v1/rt/frame", { nope: 1 }, a)).status).toBe(400);
  });
});
