import type { FastifyInstance } from "fastify";
import type { Session } from "@secrets/shared";
import { db } from "../../db/index.js";
import { badRequest, conflict, unauthorized, uuid, str, notFound, iso, forbidden } from "../../lib/http.js";
import { userView, USER_COLS } from "../../lib/views.js";
import { USERNAME_RE, normalizeUsername, hashPassword, verifyPassword, signSession, signService, requireAuth, bearer } from "./service.js";
import { issueToken, consumeToken } from "./tokens.js";
import { joinDefaultDocks } from "../docks/service.js";
import { dropDevice } from "../realtime/bus.js";
import { closeConn } from "../realtime/ws.js";
import { authLimit } from "../../lib/rate.js";
import { welcomeDm } from "../../db/seed.js";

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

export async function authRoutes(app: FastifyInstance) {
  app.post("/v1/auth/signup", async (req, reply) => {
    authLimit(`signup:${req.ip}`);
    const b = (req.body ?? {}) as any;
    const username = validateUsername(b.username);
    const password = validatePassword(b.password);
    const display_name = str(b.display_name, "display_name", { optional: true, max: 48 }) || username;
    const email = validateEmail(b.email);
    const birthday = validateBirthday(b.birthday);
    if (email && (await db.one(`SELECT 1 FROM users WHERE lower(email) = $1`, [email]))) throw conflict("That email is already in use", "email_taken");
    const id = uuid();
    const hash = await hashPassword(password);
    try {
      await db.query(`INSERT INTO users (id, username, password_hash, display_name, email, birthday) VALUES ($1, $2, $3, $4, $5, $6)`, [
        id, username, hash, display_name, email, birthday,
      ]);
    } catch (e: any) {
      if (e?.code === "23505" || /unique|duplicate/i.test(e?.message ?? "")) {
        if (/email/i.test(e?.constraint ?? "") || /users_email_uq/i.test(e?.message ?? "")) throw conflict("That email is already in use", "email_taken");
        throw conflict("That username is taken", "username_taken");
      }
      throw e;
    }
    await joinDefaultDocks(id).catch((e) => req.log.warn({ err: e }, "auto-join failed"));
    await welcomeDm(id, display_name).catch((e) => req.log.warn({ err: e }, "welcome dm failed"));
    reply.code(201);
    return createSession(id, username, req.headers["user-agent"]);
  });

  app.post("/v1/auth/login", async (req) => {
    authLimit(`login:${req.ip}`);
    const b = (req.body ?? {}) as any;
    if (typeof b.username !== "string" || typeof b.password !== "string") throw badRequest("username and password are required");
    const username = normalizeUsername(b.username);
    const u = await db.one<{ id: string; password_hash: string; is_bot: boolean; deleted_at: Date | null }>(
      `SELECT id, password_hash, is_bot, deleted_at FROM users WHERE username = $1`,
      [username],
    );
    if (!u || u.is_bot || u.deleted_at || !(await verifyPassword(b.password, u.password_hash))) throw unauthorized("Wrong username or password");
    return createSession(u.id, username, req.headers["user-agent"]);
  });

  app.post("/v1/auth/logout", { preHandler: requireAuth }, async (req) => {
    await db.query(`UPDATE sessions SET revoked_at = now() WHERE device_id = $1`, [req.auth.device_id]);
    dropDevice(req.auth.device_id, closeConn);
    return { ok: true as const };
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
    return { user: userView(row, true), device_id: req.auth.device_id, token: bearer(req) };
  });

  app.post("/v1/auth/resend-verification", { preHandler: requireAuth }, async (req) => {
    authLimit(`resend:${req.ip}`);
    const row = await db.one<{ email: string | null; email_verified_at: Date | null }>(
      `SELECT email, email_verified_at FROM users WHERE id = $1`,
      [req.auth.id],
    );
    if (!row?.email) throw badRequest("Add an email address first", "no_email");
    if (row.email_verified_at) return { ok: true as const, already: true };
    const dev_token = await issueToken(req.auth.id, "verify", 60);
    return { ok: true as const, ...(process.env.NODE_ENV !== "production" ? { dev_token } : {}) };
  });

  app.post("/v1/auth/verify-email", async (req) => {
    const b = (req.body ?? {}) as any;
    if (typeof b.token !== "string" || !b.token) throw badRequest("token is required");
    const userId = await consumeToken(b.token, "verify");
    await db.query(`UPDATE users SET email_verified_at = now() WHERE id = $1`, [userId]);
    return { ok: true as const, verified: true as const };
  });

  app.post("/v1/auth/forgot-password", async (req) => {
    authLimit(`forgot:${req.ip}`);
    const b = (req.body ?? {}) as any;
    const email = typeof b.email === "string" ? b.email.trim().toLowerCase() : "";
    let dev_token: string | undefined;
    if (email) {
      const u = await db.one<{ id: string }>(`SELECT id FROM users WHERE lower(email) = $1 AND deleted_at IS NULL`, [email]);
      if (u) dev_token = await issueToken(u.id, "reset", 30);
    }
    return { ok: true as const, ...(dev_token && process.env.NODE_ENV !== "production" ? { dev_token } : {}) };
  });

  app.post("/v1/auth/reset-password", async (req) => {
    authLimit(`reset:${req.ip}`);
    const b = (req.body ?? {}) as any;
    if (typeof b.token !== "string" || !b.token) throw badRequest("token is required");
    const password = validatePassword(b.password);
    const userId = await consumeToken(b.token, "reset");
    const hash = await hashPassword(password);
    await db.query(`UPDATE users SET password_hash = $1 WHERE id = $2`, [hash, userId]);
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
    const current = await db.one<{ password_hash: string }>(`SELECT password_hash FROM users WHERE id = $1`, [req.auth.id]);
    if (!current || !(await verifyPassword(b.current_password, current.password_hash))) throw unauthorized("Wrong password");
    const newPassword = validatePassword(b.new_password);
    const hash = await hashPassword(newPassword);
    await db.query(`UPDATE users SET password_hash = $1 WHERE id = $2`, [hash, req.auth.id]);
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
