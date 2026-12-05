/**
 * Sessions, access-token verification and refresh-token rotation (auth contract v2).
 *
 * A session is one signed-in device (`sessions.device_id`, the JWT `did`). Each session
 * has a chain of opaque refresh tokens; only sha256 hashes are stored. Rotating marks the
 * old token used and links it to its successor. Presenting a used token again after the
 * grace window means it leaked, so the whole session is revoked.
 */
import { createHash, randomBytes } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { REFRESH_COOKIE, REFRESH_COOKIE_PATH, REFRESH_TOKEN_TTL_S, ACCESS_TOKEN_TTL_S, normalizeUsername, type AuthResult, type DeviceSession } from "@secrets/shared";
import { config } from "../../config.js";
import { db } from "../../db/index.js";
import { HttpError, unauthorized, uuid, iso } from "../../lib/http.js";
import { userView, USER_COLS } from "../../lib/views.js";
import { readJwt, signAccess } from "./jwt.js";

export { normalizeUsername };
export { hashPassword, verifyPassword } from "./passwords.js";

export interface AuthUser {
  id: string;
  username: string;
  device_id: string;
  /** True for short-lived service tokens minted for ai.secrets. */
  svc: boolean;
}

declare module "fastify" {
  interface FastifyRequest {
    auth: AuthUser;
  }
}

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const newOpaque = () => randomBytes(32).toString("base64url");

// ---- access tokens --------------------------------------------------------

/** Verify an access or service token: signature, expiry, claims, and that the session is live. */
export async function verifyToken(token: string | undefined | null): Promise<AuthUser> {
  if (!token) throw unauthorized();
  const r = readJwt(token);
  if (!r.ok) throw unauthorized(r.reason === "expired" ? "Your session expired. Refresh or sign in again." : "Sign in to continue.");
  const c = r.claims;
  const s = await db.one<{ user_id: string; revoked_at: Date | null; expires_at: Date | null; username: string; deleted_at: Date | null }>(
    `SELECT s.user_id, s.revoked_at, s.expires_at, u.username, u.deleted_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.device_id = $1`,
    [c.did],
  );
  if (!s || s.user_id !== c.sub || s.deleted_at) throw unauthorized("Sign in to continue.");
  if (s.revoked_at || (s.expires_at && new Date(s.expires_at).getTime() < Date.now()))
    throw unauthorized("This device was signed out. Sign in again.", "session_revoked");
  touch(c.did);
  return { id: s.user_id, username: s.username, device_id: c.did, svc: c.typ === "service" };
}

// Throttled last_seen updates (at most once per minute per device).
const touched = new Map<string, number>();
function touch(did: string) {
  const now = Date.now();
  if ((touched.get(did) ?? 0) > now - 60_000) return;
  touched.set(did, now);
  if (touched.size > 50_000) touched.clear();
  db.query(`UPDATE sessions SET last_seen_at = now() WHERE device_id = $1`, [did]).catch(() => {});
}

export function bearer(req: FastifyRequest): string | null {
  const h = req.headers.authorization;
  if (h && /^bearer /i.test(h)) return h.slice(7).trim() || null;
  const x = req.headers["x-secrets-token"];
  if (typeof x === "string" && x) return x;
  return null;
}

export async function requireAuth(req: FastifyRequest) {
  req.auth = await verifyToken(bearer(req));
}

/** Like requireAuth, but service tokens are refused (account-changing routes). */
export async function requireUser(req: FastifyRequest) {
  await requireAuth(req);
  if (req.auth.svc) throw new HttpError(403, "forbidden", "Service tokens cannot do this. Use your account session.");
}

// ---- sessions ---------------------------------------------------------------

export interface IssuedSession {
  sessionId: string;
  refresh: string;
}

export async function createSession(userId: string, req: FastifyRequest): Promise<IssuedSession> {
  const sessionId = uuid();
  const refresh = newOpaque();
  await db.tx(async (q) => {
    await q.query(
      `INSERT INTO sessions (device_id, user_id, user_agent, ip, expires_at) VALUES ($1, $2, $3, $4, now() + ($5::int * interval '1 second'))`,
      [sessionId, userId, (req.headers["user-agent"] ?? "").slice(0, 300) || null, req.ip ?? null, REFRESH_TOKEN_TTL_S],
    );
    await q.query(
      `INSERT INTO refresh_tokens (id, session_id, token_hash, expires_at) VALUES ($1, $2, $3, now() + ($4::int * interval '1 second'))`,
      [uuid(), sessionId, sha256(refresh), REFRESH_TOKEN_TTL_S],
    );
  });
  return { sessionId, refresh };
}

export async function authResult(userId: string, sessionId: string): Promise<AuthResult> {
  const row = await db.one(`SELECT ${USER_COLS} FROM users u WHERE u.id = $1`, [userId]);
  if (!row) throw unauthorized();
  return {
    access_token: signAccess({ sub: userId, username: row.username, did: sessionId }),
    token_type: "Bearer",
    expires_in: ACCESS_TOKEN_TTL_S,
    user: userView(row, true),
    session_id: sessionId,
  };
}

export type RotateResult =
  | { kind: "rotated"; userId: string; sessionId: string; refresh: string }
  /** The token was rotated a moment ago (another tab raced us): new access token, cookie unchanged. */
  | { kind: "grace"; userId: string; sessionId: string }
  | { kind: "reused"; userId: string; sessionId: string }
  | { kind: "invalid" };

export async function rotateRefresh(raw: string, req: FastifyRequest): Promise<RotateResult> {
  const row = await db.one<{
    id: string;
    session_id: string;
    expires_at: Date;
    rotated_at: Date | null;
    user_id: string;
    revoked_at: Date | null;
    deleted_at: Date | null;
  }>(
    `SELECT rt.id, rt.session_id, rt.expires_at, rt.rotated_at, s.user_id, s.revoked_at, u.deleted_at
     FROM refresh_tokens rt JOIN sessions s ON s.device_id = rt.session_id JOIN users u ON u.id = s.user_id
     WHERE rt.token_hash = $1`,
    [sha256(raw)],
  );
  if (!row || row.revoked_at || row.deleted_at) return { kind: "invalid" };
  if (new Date(row.expires_at).getTime() <= Date.now()) return { kind: "invalid" };
  if (row.rotated_at) {
    const age = Date.now() - new Date(row.rotated_at).getTime();
    if (age <= config.refreshReuseGraceS * 1000) return { kind: "grace", userId: row.user_id, sessionId: row.session_id };
    await revokeSessions(row.user_id, { only: row.session_id, reason: "refresh_reuse" });
    return { kind: "reused", userId: row.user_id, sessionId: row.session_id };
  }
  const refresh = newOpaque();
  const nextId = uuid();
  const ok = await db.tx(async (q) => {
    // Conditional update: of two concurrent rotations only one wins.
    const won = await q.query(`UPDATE refresh_tokens SET rotated_at = now(), replaced_by = $2 WHERE id = $1 AND rotated_at IS NULL RETURNING id`, [
      row.id,
      nextId,
    ]);
    if (!won.length) return false;
    await q.query(
      `INSERT INTO refresh_tokens (id, session_id, token_hash, expires_at) VALUES ($1, $2, $3, now() + ($4::int * interval '1 second'))`,
      [nextId, row.session_id, sha256(refresh), REFRESH_TOKEN_TTL_S],
    );
    await q.query(`UPDATE sessions SET last_seen_at = now(), ip = $2, expires_at = now() + ($3::int * interval '1 second') WHERE device_id = $1`, [
      row.session_id,
      req.ip ?? null,
      REFRESH_TOKEN_TTL_S,
    ]);
    return true;
  });
  if (!ok) return { kind: "grace", userId: row.user_id, sessionId: row.session_id };
  return { kind: "rotated", userId: row.user_id, sessionId: row.session_id, refresh };
}

/** Find the session a refresh token belongs to (rotated or not), for logout. */
export async function sessionOfRefresh(raw: string): Promise<{ sessionId: string; userId: string } | null> {
  const r = await db.one<{ session_id: string; user_id: string }>(
    `SELECT rt.session_id, s.user_id FROM refresh_tokens rt JOIN sessions s ON s.device_id = rt.session_id WHERE rt.token_hash = $1`,
    [sha256(raw)],
  );
  return r ? { sessionId: r.session_id, userId: r.user_id } : null;
}

type DropFn = (deviceId: string) => void;
let dropHook: DropFn = () => {};
/** Realtime registers a hook so revoked sessions lose their sockets at once. */
export const onSessionRevoked = (fn: DropFn) => void (dropHook = fn);

/** Revoke sessions of a user. Returns revoked ids. */
export async function revokeSessions(
  userId: string,
  opts: { only?: string; except?: string; reason: string },
): Promise<string[]> {
  const params: unknown[] = [userId, opts.reason];
  let where = `user_id = $1 AND revoked_at IS NULL`;
  if (opts.only) {
    params.push(opts.only);
    where += ` AND device_id = $${params.length}`;
  }
  if (opts.except) {
    params.push(opts.except);
    where += ` AND device_id <> $${params.length}`;
  }
  const rows = await db.query<{ device_id: string }>(
    `UPDATE sessions SET revoked_at = now(), revoked_reason = $2 WHERE ${where} RETURNING device_id`,
    params,
  );
  for (const r of rows) dropHook(r.device_id);
  return rows.map((r) => r.device_id);
}

export async function listSessions(userId: string, currentId: string): Promise<DeviceSession[]> {
  const rows = await db.query<{ device_id: string; user_agent: string | null; ip: string | null; created_at: Date; last_seen_at: Date }>(
    `SELECT device_id, user_agent, ip, created_at, last_seen_at FROM sessions
     WHERE user_id = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())
     ORDER BY last_seen_at DESC`,
    [userId],
  );
  return rows.map((r) => ({
    id: r.device_id,
    label: deviceLabel(r.user_agent),
    user_agent: r.user_agent,
    ip: r.ip,
    created_at: iso(r.created_at),
    last_seen_at: iso(r.last_seen_at),
    current: r.device_id === currentId,
  }));
}

/** "Firefox on macOS" style label from a user agent. Unknown agents get "Unknown device". */
export function deviceLabel(ua: string | null): string {
  if (!ua) return "Unknown device";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /OPR\/|Opera/.test(ua)
      ? "Opera"
      : /Firefox\//.test(ua)
        ? "Firefox"
        : /Chrome\/|CriOS\//.test(ua)
          ? "Chrome"
          : /Safari\//.test(ua)
            ? "Safari"
            : /curl\//.test(ua)
              ? "curl"
              : /node|undici|Playwright/i.test(ua)
                ? "Script"
                : null;
  const os = /iPhone|iPad|iPod/.test(ua)
    ? "iOS"
    : /Android/.test(ua)
      ? "Android"
      : /Mac OS X|Macintosh/.test(ua)
        ? "macOS"
        : /Windows/.test(ua)
          ? "Windows"
          : /CrOS/.test(ua)
            ? "ChromeOS"
            : /Linux/.test(ua)
              ? "Linux"
              : null;
  if (browser && os) return `${browser} on ${os}`;
  return browser ?? os ?? "Unknown device";
}

// ---- cookies & origin ---------------------------------------------------------

export function setRefreshCookie(reply: FastifyReply, raw: string) {
  reply.setCookie(REFRESH_COOKIE, raw, {
    httpOnly: true,
    path: REFRESH_COOKIE_PATH,
    secure: config.isProd,
    sameSite: config.isProd ? "none" : "lax",
    maxAge: REFRESH_TOKEN_TTL_S,
  });
}

export function clearRefreshCookie(reply: FastifyReply) {
  reply.clearCookie(REFRESH_COOKIE, {
    httpOnly: true,
    path: REFRESH_COOKIE_PATH,
    secure: config.isProd,
    sameSite: config.isProd ? "none" : "lax",
  });
}

export const originAllowed = (origin: string) => config.corsOrigins.includes("*") || config.corsOrigins.includes(origin.replace(/\/$/, ""));

/** CSRF guard for cookie-authenticated routes: when an Origin is sent it must be allowed. */
export function assertOrigin(req: FastifyRequest) {
  const origin = req.headers.origin;
  if (origin && !originAllowed(origin)) throw new HttpError(403, "origin_not_allowed", "This site is not allowed to use your Mercury session.");
}
