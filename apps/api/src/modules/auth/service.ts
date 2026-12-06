import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import type { FastifyRequest } from "fastify";
import { config } from "../../config.js";
import { db } from "../../db/index.js";
import { unauthorized, isUuid } from "../../lib/http.js";
import { verifySupabaseJwt, type SbClaims } from "../../lib/supabase.js";
import { sessionCookie } from "../../lib/cookie.js";

export interface AuthUser {
  id: string;
  username: string;
  device_id: string;
  svc: boolean;
}

export interface SessionClaims {
  sub: string;
  username: string;
  did: string;
  svc?: boolean;
}

export function signService(c: { sub: string; username: string; did: string }): string {
  return jwt.sign({ sub: c.sub, username: c.username, did: c.did, svc: true }, config.jwtSecret, {
    algorithm: "HS256",
    expiresIn: "600s",
  });
}

declare module "fastify" {
  interface FastifyRequest {
    auth: AuthUser;
  }
}

export interface SessionClaims {
  sub: string;
  username: string;
  did: string;
}

export const USERNAME_RE = /^[a-z0-9_.]{3,24}$/;
export const normalizeUsername = (u: string) => u.trim().toLowerCase().replace(/^@/, "");

export const hashPassword = (pw: string) => bcrypt.hash(pw, 10);
export const verifyPassword = (pw: string, hash: string) => bcrypt.compare(pw, hash);

export function signSession(c: SessionClaims): string {
  return jwt.sign({ sub: c.sub, username: c.username, did: c.did }, config.jwtSecret, {
    algorithm: "HS256",
    expiresIn: config.jwtTtl,
  });
}

/** Verify a session token: signature, expiry, and that the device session isn't revoked. */
export async function verifyToken(token: string | undefined | null): Promise<AuthUser> {
  if (!token) throw unauthorized();
  let claims: SessionClaims;
  try {
    claims = jwt.verify(token, config.jwtSecret, { algorithms: ["HS256"] }) as unknown as SessionClaims;
  } catch {
    const sbc = verifySupabaseJwt(token);
    if (sbc) return supabaseSession(sbc);
    throw unauthorized("Invalid or expired session");
  }
  if (!claims?.sub || !claims.did) throw unauthorized("Invalid session");
  const s = await db.one<{ user_id: string; revoked_at: Date | null; username: string }>(
    `SELECT s.user_id, s.revoked_at, u.username FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.device_id = $1`,
    [claims.did],
  );
  if (!s || s.revoked_at || s.user_id !== claims.sub) throw unauthorized("Session has been signed out");
  touch(claims.did);
  return { id: s.user_id, username: s.username, device_id: claims.did, svc: !!claims.svc };
}

// Throttled last_seen updates (at most once per minute per device).
const touched = new Map<string, number>();
function touch(did: string) {
  const now = Date.now();
  if ((touched.get(did) ?? 0) > now - 60_000) return;
  touched.set(did, now);
  db.query(`UPDATE sessions SET last_seen_at = now() WHERE device_id = $1`, [did]).catch(() => {});
}

export function bearer(req: FastifyRequest): string | null {
  const h = req.headers.authorization;
  if (h && /^bearer /i.test(h)) return h.slice(7).trim();
  const x = req.headers["x-secrets-token"];
  if (typeof x === "string" && x) return x;
  return sessionCookie(req);
}

/** True when the request is authenticated only by the session cookie (no explicit header). */
export function cookieOnly(req: FastifyRequest): boolean {
  const h = req.headers.authorization;
  if (h && /^bearer /i.test(h)) return false;
  if (typeof req.headers["x-secrets-token"] === "string" && req.headers["x-secrets-token"]) return false;
  return !!sessionCookie(req);
}

export async function requireAuth(req: FastifyRequest) {
  req.auth = await verifyToken(bearer(req));
}

/**
 * A supabase-js access token. The Supabase session id doubles as the Mercury device id, so the
 * session shows up under Devices and can be signed out like any other.
 */
async function supabaseSession(c: SbClaims): Promise<AuthUser> {
  const u = await db.one<{ id: string; username: string; deleted_at: Date | null }>(
    `SELECT id, username, deleted_at FROM users WHERE supabase_id = $1`,
    [c.sub],
  );
  if (!u || u.deleted_at) throw unauthorized("No Mercury account for this Supabase user yet");
  const did = isUuid(c.session_id) ? c.session_id : c.sub;
  await db.query(
    `INSERT INTO sessions (device_id, user_id, user_agent) VALUES ($1, $2, 'Supabase session') ON CONFLICT (device_id) DO NOTHING`,
    [did, u.id],
  );
  const s = await db.one<{ user_id: string; revoked_at: Date | null }>(`SELECT user_id, revoked_at FROM sessions WHERE device_id = $1`, [did]);
  if (!s || s.revoked_at || s.user_id !== u.id) throw unauthorized("Session has been signed out");
  touch(did);
  return { id: u.id, username: u.username, device_id: did, svc: false };
}
