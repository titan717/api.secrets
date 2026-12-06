import { afterAll, beforeAll, describe, expect, it } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import type { FastifyInstance } from "fastify";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "secrets-cookie-"));
process.env.PGLITE_DIR = dir;
process.env.LOG_LEVEL = "silent";
process.env.COOKIE_ORIGINS = "https://app.example";
delete process.env.DATABASE_URL;

let app: FastifyInstance;
let ip = 0;
const call = async (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
  const r = await app.inject({ method: method as any, url, payload: body as any, remoteAddress: `10.1.0.${++ip % 250}`, headers });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null, headers: r.headers };
};
const cookieOf = (h: Record<string, unknown>) => {
  const raw = h["set-cookie"];
  const list = Array.isArray(raw) ? raw : raw ? [String(raw)] : [];
  return list.map(String).find((c) => c.startsWith("mx_session="));
};

beforeAll(async () => {
  const { initDb } = await import("../src/db/index.js");
  const { migrate } = await import("../src/db/migrations.js");
  const { seed } = await import("../src/db/seed.js");
  const { buildApp } = await import("../src/app.js");
  await migrate(await initDb(), () => {});
  await seed(() => {});
  app = await buildApp();
}, 60_000);

afterAll(async () => {
  await app?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("cookie sessions", () => {
  let jar = "";
  it("signup in cookie mode sets an HttpOnly cookie and returns no token", async () => {
    const r = await call("POST", "/v1/auth/signup", { accept_tos: true, username: "cora", password: "secrets123" }, { "x-mx-session": "cookie" });
    expect(r.status).toBe(201);
    expect(r.body.token).toBeUndefined();
    expect(r.body.session).toBe("cookie");
    const c = cookieOf(r.headers)!;
    expect(c).toMatch(/HttpOnly/);
    expect(c).toMatch(/SameSite=Lax/);
    expect(c).toMatch(/Path=\//);
    jar = c.split(";")[0];
  });

  it("reads with the cookie and never echoes the token", async () => {
    const me = await call("GET", "/v1/me", undefined, { cookie: jar });
    expect(me.status).toBe(200);
    expect(me.body.username).toBe("cora");
    const s = await call("GET", "/v1/auth/session", undefined, { cookie: jar });
    expect(s.body.session).toBe("cookie");
    expect(s.body.token).toBeUndefined();
  });

  it("blocks cookie mutations without the CSRF header or from a foreign origin", async () => {
    const body = { display_name: "Cora" };
    expect((await call("PATCH", "/v1/me", body, { cookie: jar })).status).toBe(403);
    expect((await call("PATCH", "/v1/me", body, { cookie: jar, "x-mx-csrf": "1", origin: "https://evil.example" })).status).toBe(403);
    expect((await call("PATCH", "/v1/me", body, { cookie: jar, "x-mx-csrf": "1", origin: "https://app.example" })).status).toBe(200);
  });

  it("upgrades a bearer token into a cookie once", async () => {
    const r = await call("POST", "/v1/auth/login", { identifier: "cora", password: "secrets123" });
    expect(r.body.token).toBeTruthy();
    const up = await call("POST", "/v1/auth/cookie", {}, { authorization: `Bearer ${r.body.token}` });
    expect(up.status).toBe(200);
    expect(cookieOf(up.headers)).toMatch(/HttpOnly/);
  });

  it("logout clears the cookie and revokes the session", async () => {
    const out = await call("POST", "/v1/auth/logout", {}, { cookie: jar, "x-mx-csrf": "1" });
    expect(out.status).toBe(200);
    expect(cookieOf(out.headers)).toMatch(/Max-Age=0/);
    expect((await call("GET", "/v1/me", undefined, { cookie: jar })).status).toBe(401);
  });
});

describe("github integration", () => {
  it("seals the token server-side and only returns the account", async () => {
    const { setGithubFetch } = await import("../src/modules/integrations/routes.js");
    setGithubFetch((async (u: string) =>
      new Response(JSON.stringify(String(u).includes("/repos") ? [{ id: 1, full_name: "cora/x", private: false, html_url: "h", language: "TS", pushed_at: "2026-01-01", stargazers_count: 2 }] : { login: "cora", name: "Cora", avatar_url: "a", html_url: "h", public_repos: 3 }), { status: 200 })) as any);
    const r = await call("POST", "/v1/auth/login", { identifier: "cora", password: "secrets123" });
    const h = { authorization: `Bearer ${r.body.token}` };
    const put = await call("PUT", "/v1/integrations/github", { token: "github_pat_" + "x".repeat(40) }, h);
    expect(put.status).toBe(200);
    expect(put.body.profile.login).toBe("cora");
    expect(JSON.stringify(put.body)).not.toContain("github_pat_");
    const { db } = await import("../src/db/index.js");
    const row = await db.one<{ sealed: string }>(`SELECT sealed FROM user_secrets WHERE kind='github'`);
    expect(row!.sealed).not.toContain("github_pat_");
    const { githubToken } = await import("../src/modules/integrations/routes.js");
    const { rows } = { rows: await db.query<{ id: string }>(`SELECT id FROM users WHERE username='cora'`) };
    expect(await githubToken(rows[0].id)).toBe("github_pat_" + "x".repeat(40));
    expect((await call("GET", "/v1/integrations/github", undefined, h)).body.connected).toBe(true);
    expect((await call("DELETE", "/v1/integrations/github", undefined, h)).status).toBe(200);
    expect((await call("GET", "/v1/integrations/github", undefined, h)).body.connected).toBe(false);
    setGithubFetch(null);
  });
});

describe("calls", () => {
  it("relays call signals to conversation members only and serves ICE", async () => {
    const a = await call("POST", "/v1/auth/signup", { accept_tos: true, username: "callera", password: "secrets123" });
    const b = await call("POST", "/v1/auth/signup", { accept_tos: true, username: "callerb", password: "secrets123" });
    const ha = { authorization: `Bearer ${a.body.token}` };
    await call("POST", "/v1/friends", { user_id: b.body.user.id }, ha);
    await call("POST", "/v1/friends", { user_id: a.body.user.id }, { authorization: `Bearer ${b.body.token}` });
    const dm = await call("POST", "/v1/conversations/dm", { user_id: b.body.user.id }, ha);
    expect(dm.status).toBeLessThan(300);
    const ok = await call("POST", "/v1/rt/frame", { t: "call.signal", conversation_id: dm.body.id, call_id: "c1", kind: "invite", media: "video" }, ha);
    expect(ok.status).toBe(200);
    expect(ok.body.frames).toEqual([]);
    const bad = await call("POST", "/v1/rt/frame", { t: "call.signal", conversation_id: dm.body.id, call_id: "c1", kind: "nope" }, ha);
    expect(bad.body.frames[0].t).toBe("error");
    const c = await call("POST", "/v1/auth/signup", { accept_tos: true, username: "callerc", password: "secrets123" });
    const stranger = await call("POST", "/v1/rt/frame", { t: "call.signal", conversation_id: dm.body.id, call_id: "c1", kind: "invite" }, { authorization: `Bearer ${c.body.token}` });
    expect(stranger.status).toBeGreaterThanOrEqual(400);
    const ice = await call("GET", "/v1/calls/ice", undefined, ha);
    expect(ice.body.ice_servers[0].urls.length).toBeGreaterThan(0);
  });
});
