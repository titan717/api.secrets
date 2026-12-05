/**
 * Auth contract v2. Source of truth for the Mercury client (mirrored into
 * titan717/mercury packages/contracts) and for apps/api.
 *
 * Every error body is `{ error: AuthErrorCode | string, message: string }`.
 * Codes are stable snake_case; messages are human sentences that may change.
 *
 * Transport rules:
 * - Access token: HS256 JWT, 15 minutes, sent as `Authorization: Bearer <token>`.
 *   Keep it in memory only.
 * - Refresh token: opaque, HttpOnly cookie `mercury_rt` scoped to Path=/v1/auth.
 *   Send refresh and logout with `credentials: "include"`.
 * - On a 401 from any route: call POST /v1/auth/refresh once (single flight), retry,
 *   and sign out if that fails.
 */
import type { User } from "./types";

export const AUTH_VERSION = 2 as const;

/** Name of the HttpOnly refresh cookie. */
export const REFRESH_COOKIE = "mercury_rt";
/** Cookie path. The browser only sends the refresh cookie to /v1/auth/*. */
export const REFRESH_COOKIE_PATH = "/v1/auth";

/** Access token lifetime in seconds (15 minutes). */
export const ACCESS_TOKEN_TTL_S = 15 * 60;
/** Refresh token lifetime in seconds (30 days, sliding on every refresh). */
export const REFRESH_TOKEN_TTL_S = 30 * 24 * 60 * 60;
/** Email verification link lifetime (24 hours). */
export const VERIFY_TOKEN_TTL_S = 24 * 60 * 60;
/** Password reset link lifetime (1 hour). */
export const RESET_TOKEN_TTL_S = 60 * 60;
/** Service token lifetime for ai.secrets (10 minutes). */
export const SERVICE_TOKEN_TTL_S = 10 * 60;

export const USERNAME_MIN = 3;
export const USERNAME_MAX = 24;
/**
 * Lowercase letters, digits, underscore and dot. Must start and end with a letter
 * or digit, no two dots in a row. Usernames are compared case-insensitively
 * (always stored lowercase).
 */
export const USERNAME_PATTERN = "^(?=.{3,24}$)[a-z0-9](?:[a-z0-9_]|\\.(?!\\.))*[a-z0-9]$";
export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 200;
export const EMAIL_MAX = 254;

/**
 * Names nobody can register (case-insensitive). Covers product routes, system
 * words and staff-looking handles. Also matched with dots and underscores removed,
 * so "ad.min" and "support_" are reserved as well.
 */
export const RESERVED_USERNAMES: readonly string[] = [
  "admin", "administrator", "root", "mercury", "support", "api", "www", "help", "security", "settings",
  "login", "logout", "signin", "signup", "signout", "register", "hello", "start", "welcome", "ai", "calls",
  "docks", "dock", "chats", "chat", "activity", "u", "me", "you", "system", "null", "undefined", "nil",
  "none", "anonymous", "staff", "team", "official", "moderator", "mod", "owner", "billing", "status",
  "docs", "blog", "about", "legal", "privacy", "terms", "abuse", "postmaster", "hostmaster", "webmaster",
  "mail", "email", "noreply", "no_reply", "info", "contact", "account", "accounts", "auth", "oauth",
  "verify", "reset", "forgot", "password", "new", "edit", "delete", "search", "explore", "home",
  "notifications", "messages", "inbox", "invite", "invites", "app", "apps", "dev", "test", "demo",
  "bot", "bots", "secrets", "everyone", "here", "channel", "channels", "voice", "video", "agent", "agents",
];

export type UsernameUnavailableReason = "taken" | "reserved" | "invalid";

/** Stable error codes returned by /v1/auth/* and by the auth guard on every route. */
export type AuthErrorCode =
  | "invalid_request" // body failed validation; `message` names the field
  | "invalid_username"
  | "username_reserved"
  | "username_taken"
  | "invalid_email"
  | "weak_password"
  | "invalid_credentials" // "Wrong username, email or password."
  | "rate_limited" // 429 with Retry-After header (seconds)
  | "unauthorized" // missing/invalid/expired access token
  | "session_revoked"
  | "refresh_missing"
  | "refresh_invalid"
  | "refresh_reused" // a rotated refresh token was replayed; the whole session is revoked
  | "origin_not_allowed" // refresh/logout from an Origin outside the allow-list
  | "invalid_token" // verify/reset token unknown, used or expired
  | "wrong_password" // change-password with a wrong current password
  | "same_password"
  | "forbidden"
  | "not_found";

export interface AuthError {
  error: AuthErrorCode;
  message: string;
}

/** Claims inside the access JWT (voice.secretsapi reads sub, username, did). */
export interface AccessClaims {
  sub: string;
  username: string;
  /** Device session id. Same value as AuthResult.session_id. */
  did: string;
  typ: "access";
  ver: 2;
  iat: number;
  exp: number;
}

/** Claims inside a service token minted for ai.secrets. */
export interface ServiceClaims {
  sub: string;
  username: string;
  did: string;
  typ: "service";
  svc: true;
  ver: 2;
  iat: number;
  exp: number;
}

export interface AuthResult {
  access_token: string;
  token_type: "Bearer";
  /** Seconds until the access token expires. */
  expires_in: number;
  user: User;
  session_id: string;
}

export interface DeviceSession {
  id: string;
  /** Short human label derived from the user agent, e.g. "Firefox on macOS". */
  label: string;
  user_agent: string | null;
  /** Client IP at sign-in or last refresh (may be null behind some proxies). */
  ip: string | null;
  created_at: string;
  last_seen_at: string;
  current: boolean;
}

// ---- request bodies -------------------------------------------------------
export interface SignupBody { username: string; email: string; password: string }
export interface LoginBody { identifier: string; password: string }
export interface VerifyBody { token: string }
/** Bearer token, or `{ email }` when signed out. Always answers 202. */
export interface VerifyResendBody { email?: string }
export interface ForgotBody { email: string }
export interface ResetBody { token: string; password: string }
export interface ChangePasswordBody { current_password: string; new_password: string }

// ---- responses ------------------------------------------------------------
export interface SignupAccepted { ok: true; next: "verify_email" }
export interface UsernameCheck { available: boolean; reason?: UsernameUnavailableReason }
export interface OkResponse { ok: true }
export interface VerifyResult extends AuthResult { ok: true }
export interface SessionsList { sessions: DeviceSession[] }
export interface RevokedCount { revoked: number }
export interface ServiceToken { token: string; expires_in: number }

/** Route table for auth v2. Base path /v1/auth. */
export interface AuthRoutes {
  "POST /v1/auth/signup": { body: SignupBody; res: SignupAccepted; status: 202 };
  "POST /v1/auth/login": { body: LoginBody; res: AuthResult };
  "POST /v1/auth/refresh": { body: Record<string, never>; res: AuthResult };
  "POST /v1/auth/logout": { body: Record<string, never>; res: void; status: 204 };
  "GET /v1/auth/sessions": { res: SessionsList };
  "DELETE /v1/auth/sessions/:id": { res: void; status: 204 };
  "POST /v1/auth/sessions/revoke-others": { res: RevokedCount };
  "GET /v1/auth/username/:name": { res: UsernameCheck };
  "POST /v1/auth/verify": { body: VerifyBody; res: VerifyResult };
  "POST /v1/auth/verify/resend": { body: VerifyResendBody; res: OkResponse; status: 202 };
  "POST /v1/auth/password/forgot": { body: ForgotBody; res: OkResponse; status: 202 };
  "POST /v1/auth/password/reset": { body: ResetBody; res: OkResponse };
  "POST /v1/auth/password/change": { body: ChangePasswordBody; res: OkResponse };
  "POST /v1/auth/service-token": { res: ServiceToken };
}

/** Normalise a username the way the server does: trim, drop a leading @, lowercase. */
export function normalizeUsername(raw: string): string {
  return raw.trim().replace(/^@/, "").toLowerCase();
}

/** Client-side mirror of the server's username check (the server is authoritative). */
export function checkUsername(raw: string): { ok: true; username: string } | { ok: false; reason: "invalid" | "reserved" } {
  const u = normalizeUsername(raw);
  if (!new RegExp(USERNAME_PATTERN).test(u)) return { ok: false, reason: "invalid" };
  if (isReservedUsername(u)) return { ok: false, reason: "reserved" };
  return { ok: true, username: u };
}

export function isReservedUsername(u: string): boolean {
  const n = normalizeUsername(u);
  const squashed = n.replace(/[._]/g, "");
  return RESERVED_USERNAMES.some((r) => r === n || r.replace(/[._]/g, "") === squashed);
}
