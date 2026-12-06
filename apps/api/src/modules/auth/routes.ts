import type { FastifyInstance } from "fastify";
import type { Session } from "@secrets/shared";
import { db } from "../../db/index.js";
import { badRequest, conflict, unauthorized, uuid, str, notFound, iso, forbidden, HttpError } from "../../lib/http.js";
import { userView, USER_COLS } from "../../lib/views.js";
import { USERNAME_RE, normalizeUsername, verifyPassword, signSession, signService, requireAuth, bearer, cookieOnly } from "./service.js";
import { setSessionCookie, clearSessionCookie, wantsCookie } from "../../lib/cookie.js";
import type { FastifyReply, FastifyRequest } from "fastify";
import { issueToken, consumeToken } from "./tokens.js";
import { checkPassword, discardCredentials, markEmailVerified, newCredentials, setPassword } from "./credentials.js";
import { joinDefaultDocks } from "../docks/service.js";
import { dropDevice } from "../realtime/bus.js";
import { closeConn } from "../realtime/ws.js";
import { authLimit } from "../../lib/rate.js";
import { welcomeDm } from "../../db/seed.js";
import { config } from "../../config.js";
import { layout, sendMail } from "../../lib/mail.js";

async function mailVerify(to: string, name: string, raw: string, log: any) {
  const url = `${config.appUrl}/verify?token=${encodeURIComponent(raw)}`;
  const body = layout({
    heading: `Confirm your email, ${name}`,
    body: "Tap the button to confirm this address. It lets you sign in with your email and get back into your account if you forget your password.",
    cta: "Confirm email",
    url,
    foot: "This link works for 24 hours. If you didn't create a Mercury account, you can ignore this email.",
  });
  await sendMail({ to, subject: "Confirm your email for Mercury", ...body }, log);
}

async function mailReset(to: string, name: string, raw: string, log: any) {
  const url = `${config.appUrl}/reset?token=${encodeURIComponent(raw)}`;
  const body = layout({
    heading: `Reset your password, ${name}`,
    body: "Someone asked to reset the password for your Mercury account. If it was you, choose a new one below. Every other device will be signed out.",
    cta: "Choose a new password",
    url,
    foot: "This link works for 30 minutes. If you didn't ask for this, your password stays the same.",
  });
  await sendMail({ to, subject: "Reset your Mercury password", ...body }, log);
}

const dev = (dev_token: string | undefined) => (dev_token && config.exposeDevTokens ? { dev_token } : {});

function validateUsername(raw: unknown): string {
  const u = normalizeUsername(str(raw, "username")!);
  if (!USERNAME_RE.test(u))
    throw badRequest("Username must be 3-24 characters: lowercase letters, numbers, underscores or dots", "invalid_username");
  return u;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function validateEmail(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") throw badRequest("email must be a string", "invalid_email");
  const email = raw.trim().toLowerCase();
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) throw badRequest("That email address looks wrong", "invalid_email");
  return email;
}

function validateBirthday(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) throw badRequest("birthday must be YYYY-MM-DD", "invalid_birthday");
  const [y, m, d] = raw.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d)
    throw badRequest("birthday must be a real date", "invalid_birthday");
  const today = new Date();
  if (dt.getTime() > Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()))
    throw badRequest("birthday cannot be in the future", "invalid_birthday");
  let age = today.getUTCFullYear() - y;
  if (today.getUTCMonth() < m - 1 || (today.getUTCMonth() === m - 1 && today.getUTCDate() < d)) age--;
  if (age < 13) throw badRequest("You must be at least 13 years old", "too_young");
  return raw;
}

function validatePassword(raw: unknown): string {
  if (typeof raw !== "string") throw badRequest("password is required");
  if (raw.length < 8) throw badRequest("Password must be at least 8 characters", "weak_password");
  if (raw.length > 200) throw badRequest("Password is too long", "invalid_password");
  return raw;
}

async function createSession(userId: string, username: string, userAgent: string | undefined): Promise<Session> {
  const device_id = uuid();
  await db.query(`INSERT INTO sessions (device_id, user_id, user_agent) VALUES ($1, $2, $3)`, [device_id, userId, userAgent?.slice(0, 300) ?? null]);
  const row = await db.one(`SELECT ${USER_COLS} FROM users u WHERE u.id = $1`, [userId]);
  return { token: signSession({ sub: userId, username, did: device_id }), user: userView(row, true), device_id };
}

/**
 * Cookie clients get the session as an HttpOnly cookie and no token in the body, so nothing a
 * script can read ever holds it. Bearer clients (native, CLI, tests) keep the token.
 */
function deliver<T extends { token: string }>(req: FastifyRequest, reply: FastifyReply, s: T): Omit<T, "token"> & { token?: string; session: "cookie" | "bearer" } {
  if (!wantsCookie(req)) return { ...s, session: "bearer" };
  setSessionCookie(reply, s.token);
  const { token: _t, ...rest } = s;
  return { ...rest, session: "cookie" };
}

export async function authRoutes(app: FastifyInstance) {
  app.post("/v1/auth/signup", async (req, reply) => {
    authLimit(`signup:${req.ip}`);
    const b = (req.body ?? {}) as any;
    const username = validateUsername(b.username);
    const password = validatePassword(b.password);
    const display_name = str(b.display_name, "display_name", { optional: true, max: 48 }) || username;
    const email = validateEmail(b.email);
    const birthday = validateBirthday(b.birthday);
    // Sign-up needs an explicit yes to the Terms of Service and Privacy Policy.
    if (b.accept_tos !== true) throw badRequest("Please accept the Terms of Service and Privacy Policy to create an account.", "tos_required");
    const tosVersion = typeof b.tos_version === "string" ? b.tos_version.slice(0, 20) : "2026-12";
    if (email && (await db.one(`SELECT 1 FROM users WHERE lower(email) = $1`, [email]))) throw conflict("That email is already in use", "email_taken");
    if (await db.one(`SELECT 1 FROM users WHERE username = $1`, [username])) throw conflict("That username is taken", "username_taken");
    const id = uuid();
    const cred = await newCredentials({ id, username, email, password });
    try {
      await db.query(`INSERT INTO users (id, username, password_hash, supabase_id, display_name, email, birthday, tos_accepted_at, tos_version) VALUES ($1, $2, $3, $4, $5, $6, $7, now(), $8)`, [
        id, username, cred.password_hash, cred.supabase_id, display_name, email, birthday, tosVersion,
      ]);
    } catch (e: any) {
      await discardCredentials(cred);
      if (e?.code === "23505" || /unique|duplicate/i.test(e?.message ?? "")) {
        if (/email/i.test(e?.constraint ?? "") || /users_email_uq/i.test(e?.message ?? "")) throw conflict("That email is already in use", "email_taken");
        throw conflict("That username is taken", "username_taken");
      }
      throw e;
    }
    await joinDefaultDocks(id).catch((e) => req.log.warn({ err: e }, "auto-join failed"));
    await welcomeDm(id, display_name).catch((e) => req.log.warn({ err: e }, "welcome dm failed"));
    let dev_token: string | undefined;
    if (email) {
      dev_token = await issueToken(id, "verify", 60 * 24);
      void mailVerify(email, display_name, dev_token, req.log);
    }
    reply.code(201);
    return { ...deliver(req, reply, await createSession(id, username, req.headers["user-agent"])), ...dev(dev_token) };
  });

  app.post("/v1/auth/login", async (req, reply) => {
    authLimit(`login:${req.ip}`);
    const b = (req.body ?? {}) as any;
    const ident = typeof b.identifier === "string" ? b.identifier : typeof b.username === "string" ? b.username : typeof b.email === "string" ? b.email : null;
    if (!ident || typeof b.password !== "string") throw badRequest("Username or email and password are required");
    const raw = ident.trim();
    const byEmail = raw.includes("@") && !raw.startsWith("@");
    const u = await db.one<{ id: string; username: string; is_bot: boolean; deleted_at: Date | null; failed_logins: number; locked_until: Date | null }>(
      byEmail
        ? `SELECT id, username, is_bot, deleted_at, failed_logins, locked_until FROM users WHERE lower(email) = $1`
        : `SELECT id, username, is_bot, deleted_at, failed_logins, locked_until FROM users WHERE username = $1`,
      [byEmail ? raw.toLowerCase() : normalizeUsername(raw)],
    );
    const wrong = byEmail ? "Wrong email or password" : "Wrong username or password";
    if (!u || u.is_bot || u.deleted_at) {
      await verifyPassword(b.password, "$2a$10$CwTycUXWue0Thq9StjUM0uJ8u1Yk2oHBl8G9D4yPZbOQ1Q2G7tW1u").catch(() => false); // even timing
      throw unauthorized(wrong);
    }
    if (u.locked_until && new Date(u.locked_until).getTime() > Date.now()) {
      const mins = Math.ceil((new Date(u.locked_until).getTime() - Date.now()) / 60000);
      throw new HttpError(423, "locked", `Too many wrong passwords. Try again in ${mins} minute${mins === 1 ? "" : "s"}, or reset your password.`);
    }
    if (!(await checkPassword(u.id, b.password, req.log))) {
      const n = (u.failed_logins ?? 0) + 1;
      await db.query(
        `UPDATE users SET failed_logins = $2, locked_until = CASE WHEN $4::int >= $3::int THEN now() + interval '15 minutes' ELSE locked_until END WHERE id = $1`,
        [u.id, n >= config.maxFailedLogins ? 0 : n, config.maxFailedLogins, n],
      );
      throw unauthorized(wrong);
    }
    if (u.failed_logins || u.locked_until) await db.query(`UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = $1`, [u.id]);
    return deliver(req, reply, await createSession(u.id, u.username, req.headers["user-agent"]));
  });

  app.get("/v1/auth/email-available", async (req) => {
    const raw = (req.query as any)?.email;
    if (typeof raw !== "string") throw badRequest("email is required");
    const e = raw.trim().toLowerCase();
    if (!EMAIL_RE.test(e)) return { available: false };
    const row = await db.one(`SELECT 1 FROM users WHERE lower(email) = $1`, [e]);
    return { available: !row };
  });

  app.post("/v1/auth/logout", { preHandler: requireAuth }, async (req, reply) => {
    await db.query(`UPDATE sessions SET revoked_at = now() WHERE device_id = $1`, [req.auth.device_id]);
    dropDevice(req.auth.device_id, closeConn);
    clearSessionCookie(reply);
    return { ok: true as const };
  });

  /** Clear the cookie even when the session is already gone (e.g. revoked from another device). */
  app.post("/v1/auth/cookie/clear", async (_req, reply) => {
    clearSessionCookie(reply);
    return { ok: true as const };
  });

  /**
   * One-time upgrade for builds that kept a bearer token in localStorage: send it once as a
   * header, get the same session back as an HttpOnly cookie, then forget the token.
   */
  app.post("/v1/auth/cookie", { preHandler: requireAuth }, async (req, reply) => {
    if (req.auth.svc) throw unauthorized("Service tokens can't become sessions");
    const t = bearer(req);
    if (!t) throw unauthorized();
    setSessionCookie(reply, t);
    return { ok: true as const, session: "cookie" as const };
  });

  app.get("/v1/auth/username-available", async (req) => {
    const raw = (req.query as any)?.username;
    if (typeof raw !== "string") throw badRequest("username is required");
    const u = normalizeUsername(raw);
    if (!USERNAME_RE.test(u)) return { available: false };
    const row = await db.one(`SELECT 1 FROM users WHERE username = $1`, [u]);
    return { available: !row };
  });

  app.get("/v1/auth/session", { preHandler: requireAuth }, async (req) => {
    const row = await db.one(`SELECT ${USER_COLS} FROM users u WHERE u.id = $1`, [req.auth.id]);
    if (!row) throw unauthorized("Session has been signed out");
    if (cookieOnly(req)) return { user: userView(row, true), device_id: req.auth.device_id, session: "cookie" as const };
    return { user: userView(row, true), device_id: req.auth.device_id, token: bearer(req), session: "bearer" as const };
  });

  app.post("/v1/auth/resend-verification", { preHandler: requireAuth }, async (req) => {
    authLimit(`resend:${req.ip}`);
    const row = await db.one<{ email: string | null; email_verified_at: Date | null; display_name: string }>(
      `SELECT email, email_verified_at, display_name FROM users WHERE id = $1`,
      [req.auth.id],
    );
    if (!row?.email) throw badRequest("Add an email address first", "no_email");
    if (row.email_verified_at) return { ok: true as const, already: true };
    const dev_token = await issueToken(req.auth.id, "verify", 60 * 24);
    await mailVerify(row.email, row.display_name, dev_token, req.log);
    return { ok: true as const, ...dev(dev_token) };
  });

  app.post("/v1/auth/verify-email", async (req) => {
    const b = (req.body ?? {}) as any;
    if (typeof b.token !== "string" || !b.token) throw badRequest("token is required");
    const userId = await consumeToken(b.token, "verify");
    await db.query(`UPDATE users SET email_verified_at = now() WHERE id = $1`, [userId]);
    await markEmailVerified(userId);
    return { ok: true as const, verified: true as const };
  });

  app.post("/v1/auth/forgot-password", async (req) => {
    authLimit(`forgot:${req.ip}`);
    const b = (req.body ?? {}) as any;
    const email = typeof b.email === "string" ? b.email.trim().toLowerCase() : "";
    let dev_token: string | undefined;
    if (email) {
      const u = await db.one<{ id: string; display_name: string }>(`SELECT id, display_name FROM users WHERE lower(email) = $1 AND deleted_at IS NULL`, [email]);
      if (u) {
        dev_token = await issueToken(u.id, "reset", 30);
        await mailReset(email, u.display_name, dev_token, req.log);
      }
    }
    // Same answer whether or not the email exists, so this can't be used to find accounts.
    return { ok: true as const, ...dev(dev_token) };
  });

  app.post("/v1/auth/reset-password", async (req) => {
    authLimit(`reset:${req.ip}`);
    const b = (req.body ?? {}) as any;
    if (typeof b.token !== "string" || !b.token) throw badRequest("token is required");
    const password = validatePassword(b.password);
    const userId = await consumeToken(b.token, "reset");
    await setPassword(userId, password);
    const revoked = await db.query<{ device_id: string }>(
      `UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL RETURNING device_id`,
      [userId],
    );
    for (const r of revoked) dropDevice(r.device_id, closeConn);
    return { ok: true as const, revoked_all: true as const };
  });

  app.post("/v1/auth/change-password", { preHandler: requireAuth }, async (req) => {
    if (req.auth.svc) throw forbidden("Service tokens cannot change passwords");
    const b = (req.body ?? {}) as any;
    if (typeof b.current_password !== "string") throw badRequest("current_password is required");
    if (!(await checkPassword(req.auth.id, b.current_password, req.log))) throw unauthorized("Wrong password");
    const newPassword = validatePassword(b.new_password);
    if (newPassword === b.current_password) throw badRequest("Pick a password you haven't used here", "same_password");
    await setPassword(req.auth.id, newPassword);
    const revoked = await db.query<{ device_id: string }>(
      `UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND device_id <> $2 AND revoked_at IS NULL RETURNING device_id`,
      [req.auth.id, req.auth.device_id],
    );
    for (const r of revoked) dropDevice(r.device_id, closeConn);
    return { ok: true as const };
  });

  app.post("/v1/auth/service-token", { preHandler: requireAuth }, async (req) => {
    if (req.auth.svc) throw forbidden("Service tokens cannot mint service tokens");
    const token = signService({ sub: req.auth.id, username: req.auth.username, did: req.auth.device_id });
    return { token, expires_in: 600 };
  });

  // Extras: list / revoke device sessions.
  app.get("/v1/auth/sessions", { preHandler: requireAuth }, async (req) => {
    const rows = await db.query(
      `SELECT device_id, user_agent, created_at, last_seen_at FROM sessions WHERE user_id = $1 AND revoked_at IS NULL ORDER BY last_seen_at DESC`,
      [req.auth.id],
    );
    return rows.map((r: any) => ({
      device_id: r.device_id,
      user_agent: r.user_agent,
      created_at: iso(r.created_at),
      last_seen_at: iso(r.last_seen_at),
      current: r.device_id === req.auth.device_id,
    }));
  });

  app.delete("/v1/auth/sessions/:deviceId", { preHandler: requireAuth }, async (req) => {
    const { deviceId } = req.params as { deviceId: string };
    const rows = await db.query(`UPDATE sessions SET revoked_at = now() WHERE device_id = $1 AND user_id = $2 AND revoked_at IS NULL RETURNING device_id`, [
      deviceId,
      req.auth.id,
    ]);
    if (!rows.length) throw notFound("Session not found");
    dropDevice(deviceId, closeConn);
    return { ok: true as const };
  });
}
