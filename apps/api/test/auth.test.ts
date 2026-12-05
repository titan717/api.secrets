import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import type { FastifyInstance } from "fastify";
import { db } from "../src/db/index.js";
import { config } from "../src/config.js";
import { resetAllLimits } from "../src/lib/rate.js";
import { ORIGIN, JWT_SECRET, account, bearer, cookieOf, json, lastMail, login, mailToken, signup, startApp, uniq } from "./helpers.js";

let app: FastifyInstance;
beforeAll(async () => {
  app = await startApp();
});
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  resetAllLimits();
  config.refreshReuseGraceS = 0;
});

const audits = async (event: string, userId?: string) =>
  db.query(`SELECT * FROM audit_log WHERE event = $1 ${userId ? "AND user_id = $2" : ""}`, userId ? [event, userId] : [event]);

describe("signup", () => {
  it("creates an unverified account, answers 202 and emails a verify link", async () => {
    const username = uniq("ava");
    const email = `${username}@example.com`;
    const r = await app.inject({ method: "POST", url: "/v1/auth/signup", payload: { username: username.toUpperCase(), email: email.toUpperCase(), password: "correct horse battery" } });
    expect(r.statusCode).toBe(202);
    expect(json(r)).toEqual({ ok: true, next: "verify_email" });
    expect(cookieOf(r)).toBeUndefined();
    const u = await db.one(`SELECT username, email, email_verified_at, password_hash FROM users WHERE username = $1`, [username]);
    expect(u.email).toBe(email);
    expect(u.email_verified_at).toBeNull();
    expect(u.password_hash).toMatch(/^\$argon2id\$/);
    const m = lastMail(email, "verify_email");
    expect(m?.subject).toBe("Confirm your email for Mercury");
    expect(m?.link).toMatch(new RegExp(`^${ORIGIN}/verify\\?token=[\\w-]{40,}$`));
    expect(m?.text).not.toMatch(/!/);
    expect((await audits("signup")).length).toBeGreaterThan(0);
  });

  it.each(["admin", "Admin", "MERCURY", "ad.min", "support_", "settings", "root", "null", "undefined", "welcome", "chats"])("refuses reserved username %s", async (username) => {
    const r = await app.inject({ method: "POST", url: "/v1/auth/signup", payload: { username, email: `${uniq()}@example.com`, password: "correct horse battery" } });
    if (r.statusCode === 400 && json(r).error === "invalid_username") return; // e.g. "support_" fails the pattern first
    expect(r.statusCode).toBe(400);
    expect(json(r).error).toBe("username_reserved");
  });

  it("validates username, email and password with stable codes", async () => {
    const bad = async (payload: object) => json(await app.inject({ method: "POST", url: "/v1/auth/signup", payload }));
    expect((await bad({ username: "a", email: "a@example.com", password: "correct horse" })).error).toBe("invalid_username");
    expect((await bad({ username: "has space", email: "a@example.com", password: "correct horse" })).error).toBe("invalid_username");
    expect((await bad({ username: uniq(), email: "not-an-email", password: "correct horse" })).error).toBe("invalid_email");
    const weak = await bad({ username: uniq(), email: `${uniq()}@example.com`, password: "short" });
    expect(weak.error).toBe("weak_password");
    expect(weak.message).toMatch(/at least 8/);
    expect((await bad({ username: uniq(), email: `${uniq()}@example.com` })).error).toBe("weak_password");
  });

  it("returns 409 username_taken for a taken username (case-insensitive)", async () => {
    const s = await signup(app);
    const r = await app.inject({ method: "POST", url: "/v1/auth/signup", payload: { username: s.username.toUpperCase(), email: `${uniq()}@example.com`, password: "correct horse battery" } });
    expect(r.statusCode).toBe(409);
    expect(json(r).error).toBe("username_taken");
  });

  it("is enumeration-safe for an email already in use", async () => {
    const s = await signup(app);
    const other = uniq("bo");
    const r = await app.inject({ method: "POST", url: "/v1/auth/signup", payload: { username: other, email: s.email, password: "another password" } });
    expect(r.statusCode).toBe(202);
    expect(json(r)).toEqual({ ok: true, next: "verify_email" });
    expect(await db.one(`SELECT 1 FROM users WHERE username = $1`, [other])).toBeNull();
    const m = lastMail(s.email);
    expect(m?.kind).toBe("signup_existing");
    expect(m?.subject).toBe("Someone tried to sign up with your email");
    expect((await audits("signup_existing_email")).length).toBe(1);
  });
});

describe("username check", () => {
  it("reports available, taken, reserved and invalid", async () => {
    const s = await signup(app);
    const get = async (n: string) => json(await app.inject({ url: `/v1/auth/username/${encodeURIComponent(n)}` }));
    expect(await get(uniq("free"))).toEqual({ available: true });
    expect(await get(s.username.toUpperCase())).toEqual({ available: false, reason: "taken" });
    expect(await get("Security")).toEqual({ available: false, reason: "reserved" });
    expect(await get("no")).toEqual({ available: false, reason: "invalid" });
    expect(await get("a..b")).toEqual({ available: false, reason: "invalid" });
  });
});

describe("email verification", () => {
  it("verifies once, signs in, and refuses reuse", async () => {
    const s = await signup(app);
    const token = mailToken(s.email, "verify_email")!;
    const r = await app.inject({ method: "POST", url: "/v1/auth/verify", payload: { token } });
    expect(r.statusCode).toBe(200);
    const body = json(r);
    expect(body.ok).toBe(true);
    expect(body.user.email_verified).toBe(true);
    expect(body.token_type).toBe("Bearer");
    expect(cookieOf(r)?.httpOnly).toBe(true);
    const again = await app.inject({ method: "POST", url: "/v1/auth/verify", payload: { token } });
    expect(again.statusCode).toBe(400);
    expect(json(again).error).toBe("invalid_token");
  });

  it("rejects an expired verify token", async () => {
    const s = await signup(app);
    const token = mailToken(s.email, "verify_email")!;
    await db.query(`UPDATE auth_tokens SET expires_at = now() - interval '1 minute' WHERE kind = 'verify' AND used_at IS NULL`);
    const r = await app.inject({ method: "POST", url: "/v1/auth/verify", payload: { token } });
    expect(r.statusCode).toBe(400);
    expect(json(r).error).toBe("invalid_token");
  });

  it("stores only a hash of the token", async () => {
    const s = await signup(app);
    const token = mailToken(s.email, "verify_email")!;
    const rows = await db.query(`SELECT token_hash FROM auth_tokens WHERE token_hash = $1`, [token]);
    expect(rows.length).toBe(0);
  });

  it("resend works signed out by email, retires the old link, and is always 202", async () => {
    const s = await signup(app);
    const first = mailToken(s.email, "verify_email")!;
    const r = await app.inject({ method: "POST", url: "/v1/auth/verify/resend", payload: { email: s.email } });
    expect(r.statusCode).toBe(202);
    const second = mailToken(s.email, "verify_email")!;
    expect(second).not.toBe(first);
    expect((await app.inject({ method: "POST", url: "/v1/auth/verify", payload: { token: first } })).statusCode).toBe(400);
    const unknown = await app.inject({ method: "POST", url: "/v1/auth/verify/resend", payload: { email: `${uniq()}@example.com` } });
    expect(unknown.statusCode).toBe(202);
    expect(json(unknown)).toEqual(json(r));
  });

  it("resend uses the bearer session when present", async () => {
    const a = await account(app);
    const before = mailToken(a.email, "verify_email");
    const r = await app.inject({ method: "POST", url: "/v1/auth/verify/resend", headers: a.auth, payload: {} });
    expect(r.statusCode).toBe(202);
    expect(mailToken(a.email, "verify_email")).not.toBe(before);
  });

  it("resend is rate limited per email", async () => {
    const s = await signup(app);
    let last = 0;
    for (let i = 0; i < 4; i++) last = (await app.inject({ method: "POST", url: "/v1/auth/verify/resend", payload: { email: s.email } })).statusCode;
    expect(last).toBe(429);
  });
});

describe("login", () => {
  it("signs in with username or email, any case, and sets a refresh cookie", async () => {
    const s = await signup(app);
    for (const id of [s.username, s.username.toUpperCase(), s.email, s.email.toUpperCase(), `@${s.username}`]) {
      const r = await app.inject({ method: "POST", url: "/v1/auth/login", payload: { identifier: id, password: s.password } });
      expect(r.statusCode, id).toBe(200);
      const c = cookieOf(r)!;
      expect(c.httpOnly).toBe(true);
      expect(c.path).toBe("/v1/auth");
      expect(c.sameSite).toBe("Lax");
      expect(c.maxAge).toBe(30 * 24 * 3600);
    }
  });

  it("accepts the v1 `username` field as an alias", async () => {
    const s = await signup(app);
    const r = await app.inject({ method: "POST", url: "/v1/auth/login", payload: { username: s.username, password: s.password } });
    expect(r.statusCode).toBe(200);
  });

  it("issues an access JWT voice.secretsapi can read (HS256, sub/username/did)", async () => {
    const a = await account(app);
    const c = jwt.verify(a.token, JWT_SECRET, { algorithms: ["HS256"] }) as Record<string, unknown>;
    expect(c).toMatchObject({ sub: a.user.id, username: a.username, did: a.sessionId, typ: "access", ver: 2 });
    expect((c.exp as number) - (c.iat as number)).toBe(900);
    expect(Object.keys(c).sort()).toEqual(["did", "exp", "iat", "sub", "typ", "username", "ver"]);
  });

  it("gives one message for wrong password and unknown account", async () => {
    const s = await signup(app);
    const wrong = await app.inject({ method: "POST", url: "/v1/auth/login", payload: { identifier: s.username, password: "nope nope nope" } });
    const unknown = await app.inject({ method: "POST", url: "/v1/auth/login", payload: { identifier: uniq("ghost"), password: "nope nope nope" } });
    for (const r of [wrong, unknown]) {
      expect(r.statusCode).toBe(401);
      expect(json(r)).toEqual({ error: "invalid_credentials", message: "Wrong username, email or password." });
    }
    expect((await audits("login_fail")).length).toBeGreaterThanOrEqual(2);
  });

  it("locks an account after 5 failures (429 with retry-after), even for the right password", async () => {
    const s = await signup(app);
    for (let i = 0; i < 5; i++) {
      const r = await app.inject({ method: "POST", url: "/v1/auth/login", payload: { identifier: i % 2 ? s.email : s.username, password: "wrong password" } });
      expect(r.statusCode).toBe(401);
    }
    const locked = await app.inject({ method: "POST", url: "/v1/auth/login", payload: { identifier: s.username, password: s.password } });
    expect(locked.statusCode).toBe(429);
    expect(json(locked).error).toBe("rate_limited");
    expect(Number(locked.headers["retry-after"])).toBeGreaterThan(0);
  });

  it("limits sign-in attempts per IP", async () => {
    let status = 0;
    for (let i = 0; i < 31; i++) {
      status = (await app.inject({ method: "POST", url: "/v1/auth/login", payload: { identifier: uniq("nobody"), password: "x" }, remoteAddress: "10.9.9.9" })).statusCode;
    }
    expect(status).toBe(429);
    const other = await app.inject({ method: "POST", url: "/v1/auth/login", payload: { identifier: uniq("nobody"), password: "x" }, remoteAddress: "10.9.9.8" });
    expect(other.statusCode).toBe(401);
  });

  it("migrates a legacy bcrypt hash to argon2id on the next good sign-in", async () => {
    const s = await signup(app);
    await db.query(`UPDATE users SET password_hash = $1 WHERE username = $2`, [await bcrypt.hash(s.password, 4), s.username]);
    expect((await app.inject({ method: "POST", url: "/v1/auth/login", payload: { identifier: s.username, password: "bad bad bad" } })).statusCode).toBe(401);
    const ok = await app.inject({ method: "POST", url: "/v1/auth/login", payload: { identifier: s.username, password: s.password } });
    expect(ok.statusCode).toBe(200);
    const row = await db.one(`SELECT password_hash FROM users WHERE username = $1`, [s.username]);
    expect(row.password_hash).toMatch(/^\$argon2id\$/);
  });
});

describe("access tokens", () => {
  it("rejects expired, tampered, v1-style and missing tokens", async () => {
    const a = await account(app);
    const me = (h: Record<string, string>) => app.inject({ url: "/v1/me", headers: h });
    expect((await me(a.auth)).statusCode).toBe(200);
    const now = Math.floor(Date.now() / 1000);
    const expired = jwt.sign({ sub: a.user.id, username: a.username, did: a.sessionId, typ: "access", ver: 2, iat: now - 1000, exp: now - 10 }, JWT_SECRET);
    const r1 = await me(bearer(expired));
    expect(r1.statusCode).toBe(401);
    expect(json(r1).error).toBe("unauthorized");
    const v1 = jwt.sign({ sub: a.user.id, username: a.username, did: a.sessionId }, JWT_SECRET, { expiresIn: 3600 });
    expect((await me(bearer(v1))).statusCode).toBe(401);
    const forged = jwt.sign({ sub: a.user.id, username: a.username, did: a.sessionId, typ: "access", ver: 2 }, "not-the-secret", { expiresIn: 60 });
    expect((await me(bearer(forged))).statusCode).toBe(401);
    expect((await me({})).statusCode).toBe(401);
  });
});

describe("refresh", () => {
  it("rotates the cookie and the new access token works", async () => {
    const a = await account(app);
    const r = await app.inject({ method: "POST", url: "/v1/auth/refresh", cookies: { mercury_rt: a.refresh }, headers: { origin: ORIGIN } });
    expect(r.statusCode).toBe(200);
    const next = cookieOf(r)!.value;
    expect(next).not.toBe(a.refresh);
    expect(json(r).session_id).toBe(a.sessionId);
    expect((await app.inject({ url: "/v1/me", headers: bearer(json(r).access_token) })).statusCode).toBe(200);
    const r2 = await app.inject({ method: "POST", url: "/v1/auth/refresh", cookies: { mercury_rt: next } });
    expect(r2.statusCode).toBe(200);
  });

  it("revokes the whole session when a rotated token is replayed", async () => {
    const a = await account(app);
    const r = await app.inject({ method: "POST", url: "/v1/auth/refresh", cookies: { mercury_rt: a.refresh } });
    const next = cookieOf(r)!.value;
    const replay = await app.inject({ method: "POST", url: "/v1/auth/refresh", cookies: { mercury_rt: a.refresh } });
    expect(replay.statusCode).toBe(401);
    expect(json(replay).error).toBe("refresh_reused");
    // The legitimate successor is dead too, and so is the access token of that session.
    const after = await app.inject({ method: "POST", url: "/v1/auth/refresh", cookies: { mercury_rt: next } });
    expect(json(after).error).toBe("refresh_invalid");
    const me = await app.inject({ url: "/v1/me", headers: bearer(json(r).access_token) });
    expect(me.statusCode).toBe(401);
    expect(json(me).error).toBe("session_revoked");
    expect((await audits("refresh_reuse", a.user.id)).length).toBe(1);
  });

  it("lets a racing tab reuse the old token within the grace window without rotating", async () => {
    config.refreshReuseGraceS = 10;
    const a = await account(app);
    const first = await app.inject({ method: "POST", url: "/v1/auth/refresh", cookies: { mercury_rt: a.refresh } });
    const racing = await app.inject({ method: "POST", url: "/v1/auth/refresh", cookies: { mercury_rt: a.refresh } });
    expect(first.statusCode).toBe(200);
    expect(racing.statusCode).toBe(200);
    expect(cookieOf(racing)).toBeUndefined();
    expect((await app.inject({ method: "POST", url: "/v1/auth/refresh", cookies: { mercury_rt: cookieOf(first)!.value } })).statusCode).toBe(200);
  });

  it("needs a cookie, and refuses foreign origins (CSRF)", async () => {
    const a = await account(app);
    const none = await app.inject({ method: "POST", url: "/v1/auth/refresh" });
    expect(none.statusCode).toBe(401);
    expect(json(none).error).toBe("refresh_missing");
    const evil = await app.inject({ method: "POST", url: "/v1/auth/refresh", cookies: { mercury_rt: a.refresh }, headers: { origin: "https://evil.example" } });
    expect(evil.statusCode).toBe(403);
    expect(json(evil).error).toBe("origin_not_allowed");
    const junk = await app.inject({ method: "POST", url: "/v1/auth/refresh", cookies: { mercury_rt: "not-a-token" } });
    expect(json(junk).error).toBe("refresh_invalid");
  });

  it("refuses an expired refresh token", async () => {
    const a = await account(app);
    await db.query(`UPDATE refresh_tokens SET expires_at = now() - interval '1 second' WHERE session_id = $1`, [a.sessionId]);
    const r = await app.inject({ method: "POST", url: "/v1/auth/refresh", cookies: { mercury_rt: a.refresh } });
    expect(json(r).error).toBe("refresh_invalid");
  });
});

describe("logout and device sessions", () => {
  it("logout revokes the session and clears the cookie", async () => {
    const a = await account(app);
    const r = await app.inject({ method: "POST", url: "/v1/auth/logout", cookies: { mercury_rt: a.refresh }, headers: { origin: ORIGIN } });
    expect(r.statusCode).toBe(204);
    const c = cookieOf(r)!;
    expect(c.value).toBe("");
    expect((await app.inject({ url: "/v1/me", headers: a.auth })).statusCode).toBe(401);
    expect(json(await app.inject({ method: "POST", url: "/v1/auth/refresh", cookies: { mercury_rt: a.refresh } })).error).toBe("refresh_invalid");
    expect((await app.inject({ method: "POST", url: "/v1/auth/logout", headers: { origin: "https://evil.example" } })).statusCode).toBe(403);
  });

  it("lists devices, revokes one, and revokes all others", async () => {
    const a = await account(app);
    const b = await login(app, a.username, a.password, { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) Gecko/20100101 Firefox/133.0" });
    const c = await login(app, a.email, a.password);
    const list = json(await app.inject({ url: "/v1/auth/sessions", headers: a.auth })).sessions;
    expect(list.length).toBe(3);
    expect(list.filter((s: any) => s.current).map((s: any) => s.id)).toEqual([a.sessionId]);
    expect(list.find((s: any) => s.id === b.sessionId).label).toBe("Firefox on macOS");
    expect(Object.keys(list[0]).sort()).toEqual(["created_at", "current", "id", "ip", "label", "last_seen_at", "user_agent"]);

    expect((await app.inject({ method: "DELETE", url: `/v1/auth/sessions/${b.sessionId}`, headers: a.auth })).statusCode).toBe(204);
    expect((await app.inject({ url: "/v1/me", headers: bearer(b.token) })).statusCode).toBe(401);
    expect((await app.inject({ method: "DELETE", url: `/v1/auth/sessions/${b.sessionId}`, headers: a.auth })).statusCode).toBe(404);

    const other = await account(app);
    expect((await app.inject({ method: "DELETE", url: `/v1/auth/sessions/${other.sessionId}`, headers: a.auth })).statusCode).toBe(404);

    const ro = await app.inject({ method: "POST", url: "/v1/auth/sessions/revoke-others", headers: a.auth });
    expect(json(ro)).toEqual({ revoked: 1 });
    expect((await app.inject({ url: "/v1/me", headers: bearer(c.token) })).statusCode).toBe(401);
    expect((await app.inject({ url: "/v1/me", headers: a.auth })).statusCode).toBe(200);
    expect((await audits("session_revoke", a.user.id)).length).toBe(1);
  });
});

describe("password reset and change", () => {
  it("forgot is 202 for known and unknown emails with identical bodies", async () => {
    const s = await signup(app);
    const known = await app.inject({ method: "POST", url: "/v1/auth/password/forgot", payload: { email: s.email } });
    const unknown = await app.inject({ method: "POST", url: "/v1/auth/password/forgot", payload: { email: `${uniq()}@example.com` } });
    expect(known.statusCode).toBe(202);
    expect(unknown.statusCode).toBe(202);
    expect(known.body).toBe(unknown.body);
    expect(lastMail(s.email, "reset_password")?.link).toContain(`${ORIGIN}/reset?token=`);
  });

  it("reset sets the password, signs out everywhere, and the link works once", async () => {
    const a = await account(app);
    await app.inject({ method: "POST", url: "/v1/auth/password/forgot", payload: { email: a.email } });
    const token = mailToken(a.email, "reset_password")!;
    const r = await app.inject({ method: "POST", url: "/v1/auth/password/reset", payload: { token, password: "a brand new password" } });
    expect(r.statusCode).toBe(200);
    expect(json(r)).toEqual({ ok: true });
    expect((await app.inject({ url: "/v1/me", headers: a.auth })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/v1/auth/login", payload: { identifier: a.username, password: a.password } })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/v1/auth/login", payload: { identifier: a.username, password: "a brand new password" } })).statusCode).toBe(200);
    const again = await app.inject({ method: "POST", url: "/v1/auth/password/reset", payload: { token, password: "another new password" } });
    expect(json(again).error).toBe("invalid_token");
    expect(lastMail(a.email)?.kind).toBe("password_changed");
    expect((await audits("password_reset", a.user.id)).length).toBe(1);
  });

  it("reset refuses expired tokens and weak passwords", async () => {
    const s = await signup(app);
    await app.inject({ method: "POST", url: "/v1/auth/password/forgot", payload: { email: s.email } });
    const token = mailToken(s.email, "reset_password")!;
    const weak = await app.inject({ method: "POST", url: "/v1/auth/password/reset", payload: { token, password: "short" } });
    expect(json(weak).error).toBe("weak_password");
    await db.query(`UPDATE auth_tokens SET expires_at = now() - interval '1 second' WHERE kind = 'reset'`);
    const r = await app.inject({ method: "POST", url: "/v1/auth/password/reset", payload: { token, password: "long enough password" } });
    expect(json(r).error).toBe("invalid_token");
  });

  it("change needs the right current password (400, not 401) and signs out other devices", async () => {
    const a = await account(app);
    const other = await login(app, a.username, a.password);
    const wrong = await app.inject({ method: "POST", url: "/v1/auth/password/change", headers: a.auth, payload: { current_password: "nope", new_password: "fresh password 1" } });
    expect(wrong.statusCode).toBe(400);
    expect(json(wrong).error).toBe("wrong_password");
    const same = await app.inject({ method: "POST", url: "/v1/auth/password/change", headers: a.auth, payload: { current_password: a.password, new_password: a.password } });
    expect(json(same).error).toBe("same_password");
    const ok = await app.inject({ method: "POST", url: "/v1/auth/password/change", headers: a.auth, payload: { current_password: a.password, new_password: "fresh password 1" } });
    expect(ok.statusCode).toBe(200);
    expect((await app.inject({ url: "/v1/me", headers: a.auth })).statusCode).toBe(200);
    expect((await app.inject({ url: "/v1/me", headers: bearer(other.token) })).statusCode).toBe(401);
    expect((await audits("password_change", a.user.id)).length).toBe(1);
  });
});

describe("service tokens", () => {
  it("mints a 10-minute service token that works on data routes but cannot mint again", async () => {
    const a = await account(app);
    const r = await app.inject({ method: "POST", url: "/v1/auth/service-token", headers: a.auth });
    expect(r.statusCode).toBe(200);
    const { token, expires_in } = json(r);
    expect(expires_in).toBe(600);
    expect((await app.inject({ url: "/v1/me", headers: { "x-secrets-token": token } })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/v1/auth/service-token", headers: bearer(token) })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/v1/auth/password/change", headers: bearer(token), payload: { current_password: a.password, new_password: "something else 1" } })).statusCode).toBe(403);
  });
});

describe("onboarding progress", () => {
  it("defaults, merges and validates", async () => {
    const a = await account(app);
    expect(a.user.onboarding).toEqual({ step: "", done: [], skipped: [], completed_at: null, hints_seen: [] });
    await app.inject({ method: "PATCH", url: "/v1/me", headers: a.auth, payload: { onboarding: { step: "profile", done: ["welcome"] } } });
    const r = await app.inject({ method: "PATCH", url: "/v1/me", headers: a.auth, payload: { onboarding: { skipped: ["invite"] } } });
    expect(json(r).onboarding).toEqual({ step: "profile", done: ["welcome"], skipped: ["invite"], completed_at: null, hints_seen: [] });
    const bad = await app.inject({ method: "PATCH", url: "/v1/me", headers: a.auth, payload: { onboarding: { done: "nope" } } });
    expect(bad.statusCode).toBe(400);
    const other = await account(app);
    const pub = json(await app.inject({ url: `/v1/users/${a.username}`, headers: other.auth }));
    expect(pub.onboarding).toBeUndefined();
    expect(pub.email).toBeUndefined();
  });
});

describe("http hygiene", () => {
  it("CORS allows the app origin with credentials and ignores others", async () => {
    const ok = await app.inject({ method: "OPTIONS", url: "/v1/auth/refresh", headers: { origin: ORIGIN, "access-control-request-method": "POST" } });
    expect(ok.headers["access-control-allow-origin"]).toBe(ORIGIN);
    expect(ok.headers["access-control-allow-credentials"]).toBe("true");
    const evil = await app.inject({ method: "OPTIONS", url: "/v1/auth/refresh", headers: { origin: "https://evil.example", "access-control-request-method": "POST" } });
    expect(evil.headers["access-control-allow-origin"]).toBeUndefined();
    const get = await app.inject({ url: "/health", headers: { origin: "https://evil.example" } });
    expect(get.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("serves health, ready and the OpenAPI document", async () => {
    expect(json(await app.inject({ url: "/health" }))).toMatchObject({ ok: true, db: "pglite" });
    const ready = await app.inject({ url: "/ready" });
    expect(ready.statusCode).toBe(200);
    expect(json(ready).checks).toMatchObject({ db: { ok: true }, redis: { ok: true }, mailer: { ok: true } });
    const doc = json(await app.inject({ url: "/docs/openapi.json" }));
    expect(doc.openapi).toBe("3.1.0");
    for (const p of ["/v1/auth/signup", "/v1/auth/login", "/v1/auth/refresh", "/v1/auth/sessions/{id}", "/v1/auth/password/reset"]) expect(doc.paths[p], p).toBeTruthy();
  });

  it("returns { error, message } for unknown routes and malformed JSON", async () => {
    expect(json(await app.inject({ url: "/v1/nope" }))).toEqual({ error: "not_found", message: "Route not found" });
    const bad = await app.inject({ method: "POST", url: "/v1/auth/login", headers: { "content-type": "application/json" }, payload: "{nope" });
    expect(bad.statusCode).toBe(400);
    expect(Object.keys(json(bad)).sort()).toEqual(["error", "message"]);
  });

  it("marks auth responses no-store and sets a request id", async () => {
    const r = await app.inject({ url: "/v1/auth/username/someone", headers: { "x-request-id": "trace-12345678" } });
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(r.headers["x-request-id"]).toBe("trace-12345678");
  });
});

describe("GET /v1/config", () => {
  it("serves feature flags without auth", async () => {
    const r = await app.inject({ url: "/v1/config" });
    expect(r.statusCode).toBe(200);
    expect(Object.keys(r.json().features).sort()).toEqual(["ai", "attachments", "calls", "docks", "emailVerification", "experimental"]);
    expect(r.json().features.experimental).toBe(false);
  });
});
