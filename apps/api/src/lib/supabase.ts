/**
 * Supabase as the identity, database and file store.
 *
 * Turned on by SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY. When on:
 * - Passwords live in Supabase Auth. Mercury never stores or checks a hash; sign-up creates the
 *   Supabase user, sign-in asks Supabase, password changes go through the admin API.
 * - Access tokens issued by Supabase (supabase-js) are accepted as API bearer tokens when
 *   SUPABASE_JWT_SECRET is set, next to Mercury's own device-bound session tokens.
 * - Attachments go to a Storage bucket instead of a bytea column.
 * - DATABASE_URL should point at the project's Postgres (pooler URL). Row level security is
 *   switched on for every table so the public anon key can't read anything through PostgREST;
 *   the API connects as the database owner and is not affected.
 *
 * Plain fetch, no SDK: the server only needs a handful of endpoints.
 */
import jwt from "jsonwebtoken";
import { config } from "../config.js";
import { HttpError, unauthorized } from "./http.js";

export const supabaseOn = () => !!(config.supabase.url && config.supabase.serviceKey);

/** Accounts made without an email still need one in Supabase Auth. This domain never receives mail. */
export const NO_EMAIL_DOMAIN = "users.mercury.invalid";
export const authEmailFor = (username: string, email: string | null) => email || `${username}@${NO_EMAIL_DOMAIN}`;

/** Marker stored in users.password_hash once Supabase owns the password. */
export const SUPABASE_PW = "supabase";

type Fetch = typeof fetch;
let fetchImpl: Fetch = (...a) => fetch(...a);
/** Tests swap the network for a fake. */
export function setSupabaseFetch(f: Fetch | null) {
  fetchImpl = f ?? ((...a) => fetch(...a));
}

async function sb<T = any>(path: string, init: { method?: string; body?: unknown; key?: string; raw?: Uint8Array; headers?: Record<string, string> } = {}): Promise<T> {
  const { url, serviceKey } = config.supabase;
  const key = init.key ?? serviceKey!;
  const headers: Record<string, string> = { apikey: key, authorization: `Bearer ${key}`, ...init.headers };
  if (init.body !== undefined) headers["content-type"] = "application/json";
  let res: Response;
  try {
    res = await fetchImpl(`${url}${path}`, {
      method: init.method ?? (init.body !== undefined || init.raw ? "POST" : "GET"),
      headers,
      body: init.raw ?? (init.body !== undefined ? JSON.stringify(init.body) : undefined),
    });
  } catch {
    throw new HttpError(503, "auth_unavailable", "Sign-in is unavailable for a moment. Try again shortly.");
  }
  const text = await res.text();
  const data = text ? safeJson(text) : null;
  if (!res.ok) {
    const msg = (data && (data.msg || data.error_description || data.message || data.error)) || `Supabase ${res.status}`;
    throw Object.assign(new HttpError(res.status >= 500 ? 503 : res.status, "supabase", String(msg)), { code: data?.error_code ?? data?.code });
  }
  return data as T;
}

function safeJson(t: string) {
  try {
    return JSON.parse(t);
  } catch {
    return { message: t };
  }
}

/* ---------- Auth ---------- */

export interface SbUser {
  id: string;
  email: string;
  email_confirmed_at?: string | null;
}

/** Create the Supabase identity for a new or migrating Mercury account. */
export async function sbCreateUser(a: { email: string; password: string; confirmed: boolean; username: string; mercuryId: string }): Promise<SbUser> {
  try {
    return await sb<SbUser>("/auth/v1/admin/users", {
      body: {
        email: a.email,
        password: a.password,
        email_confirm: a.confirmed,
        user_metadata: { username: a.username },
        app_metadata: { mercury_id: a.mercuryId },
      },
    });
  } catch (e: any) {
    if (e instanceof HttpError && (e.status === 422 || /already|registered|exists/i.test(e.message))) {
      throw new HttpError(409, "email_taken", "That email is already in use");
    }
    if (e instanceof HttpError && /password/i.test(e.message)) throw new HttpError(400, "weak_password", e.message);
    throw e;
  }
}

/** True when Supabase accepts the email + password. Wrong credentials are false, outages throw. */
export async function sbCheckPassword(email: string, password: string): Promise<boolean> {
  try {
    await sb("/auth/v1/token?grant_type=password", { body: { email, password }, key: config.supabase.anonKey ?? undefined });
    return true;
  } catch (e) {
    if (e instanceof HttpError && e.status >= 400 && e.status < 500) return false;
    throw e;
  }
}

export async function sbUpdateUser(id: string, patch: { password?: string; email?: string; email_confirm?: boolean; ban_duration?: string }) {
  await sb(`/auth/v1/admin/users/${encodeURIComponent(id)}`, { method: "PUT", body: patch });
}

export async function sbDeleteUser(id: string) {
  await sb(`/auth/v1/admin/users/${encodeURIComponent(id)}`, { method: "DELETE" }).catch((e) => {
    if (!(e instanceof HttpError && e.status === 404)) throw e;
  });
}

/* ---------- Supabase access tokens ---------- */

export interface SbClaims {
  sub: string;
  email?: string;
  session_id?: string;
  role?: string;
}

/** Verify an access token minted by Supabase Auth. Returns null for tokens that aren't Supabase's. */
export function verifySupabaseJwt(token: string): SbClaims | null {
  const secret = config.supabase.jwtSecret;
  if (!secret) return null;
  try {
    const c = jwt.verify(token, secret, { algorithms: ["HS256"], audience: "authenticated" }) as SbClaims;
    if (!c?.sub || c.role !== "authenticated") throw unauthorized("Invalid session");
    return c;
  } catch (e) {
    if (e instanceof HttpError) throw e;
    return null;
  }
}

/* ---------- Storage ---------- */

const objectPath = (key: string) => `/storage/v1/object/${encodeURIComponent(config.supabase.bucket)}/${key.split("/").map(encodeURIComponent).join("/")}`;

export async function sbPutObject(key: string, data: Buffer, mime: string) {
  await sb(objectPath(key), {
    raw: new Uint8Array(data),
    headers: { "content-type": mime, "cache-control": "31536000", "x-upsert": "false" },
  });
}

export async function sbGetObject(key: string): Promise<Buffer | null> {
  const { url, serviceKey } = config.supabase;
  const res = await fetchImpl(`${url}${objectPath(key)}`, { headers: { apikey: serviceKey!, authorization: `Bearer ${serviceKey}` } }).catch(() => null);
  if (!res || !res.ok) return null;
  return Buffer.from(await res.arrayBuffer());
}

export async function sbDeleteObject(key: string) {
  await sb(`/storage/v1/object/${encodeURIComponent(config.supabase.bucket)}`, { method: "DELETE", body: { prefixes: [key] } }).catch(() => {});
}

/** Create the private bucket on boot if it isn't there yet. */
export async function sbEnsureBucket(log: (m: string) => void) {
  try {
    await sb(`/storage/v1/bucket/${encodeURIComponent(config.supabase.bucket)}`);
  } catch (e) {
    if (e instanceof HttpError && (e.status === 400 || e.status === 404)) {
      await sb("/storage/v1/bucket", {
        body: { id: config.supabase.bucket, name: config.supabase.bucket, public: false, file_size_limit: config.maxUploadBytes },
      });
      log(`supabase: created storage bucket "${config.supabase.bucket}"`);
    } else throw e;
  }
}
