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
    const r = await call("POST", "/v1/auth/signup", { username: "ava", password: "secrets123", email: "Ava@Example.com", display_name: "Ava" });
    expect(r.status).toBe(201);
    expect(r.body.token).toBeTruthy();
    expect(r.body.dev_token).toBeTruthy();
    ava = r.body.token;
    const v = await call("POST", "/v1/auth/verify-email", { token: r.body.dev_token });
    expect(v.body.verified).toBe(true);
  });

  it("rejects a taken username and a taken email", async () => {
    expect((await call("POST", "/v1/auth/signup", { username: "ava", password: "secrets123" })).body.error).toBe("username_taken");
    expect((await call("POST", "/v1/auth/signup", { username: "ava2", password: "secrets123", email: "ava@example.com" })).body.error).toBe("email_taken");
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
    await call("POST", "/v1/auth/signup", { username: "lockme", password: "rightpass1", email: "lock@example.com" });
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
    a = (await call("POST", "/v1/auth/signup", { username: "finn", password: "secrets123" })).body.token;
    const rb = await call("POST", "/v1/auth/signup", { username: "fern", password: "secrets123" });
    b = rb.body.token;
    bId = rb.body.user.id;
  });

  it("adds, lists and removes friends and notifies the other side", async () => {
    expect((await call("POST", "/v1/friends", { user_id: bId }, a)).status).toBe(201);
    expect((await call("POST", "/v1/friends", { user_id: bId }, a)).body.error).toBe("already_friends");
    const list = await call("GET", "/v1/friends", undefined, a);
    expect(list.body.map((u: any) => u.username)).toEqual(["fern"]);
    const n = await call("GET", "/v1/notifications", undefined, b);
    expect(JSON.stringify(n.body)).toContain("@finn added you");
    expect((await call("DELETE", `/v1/friends/${bId}`, undefined, a)).status).toBe(200);
    expect((await call("GET", "/v1/friends", undefined, a)).body).toEqual([]);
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
    const t = (await call("POST", "/v1/auth/signup", { username: "aiuser", password: "secrets123" })).body.token;
    const r = await call("POST", "/ai/v1/chat", { provider: "gemini", model: "gemini-2.5-flash", messages: [{ role: "user", content: "hi" }] }, t);
    expect(r.status).toBe(401);
    expect(r.body.error).toBe("missing_key");
  });
});
