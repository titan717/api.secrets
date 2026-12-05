/**
 * Every password decision in one place. With Supabase on, Supabase Auth owns the secret;
 * otherwise bcrypt hashes live in users.password_hash. Accounts made before Supabase was
 * switched on move over the first time they sign in, with the password they just typed.
 */
import { db, type Queryable } from "../../db/index.js";
import {
  SUPABASE_PW,
  NO_EMAIL_DOMAIN,
  sbCheckPassword,
  sbCreateUser,
  sbDeleteUser,
  sbUpdateUser,
  supabaseOn,
} from "../../lib/supabase.js";
import { HttpError } from "../../lib/http.js";
import { hashPassword, verifyPassword } from "./service.js";

interface CredRow {
  id: string;
  username: string;
  email: string | null;
  email_verified_at: Date | string | null;
  password_hash: string;
  supabase_id: string | null;
}

const COLS = `id, username, email, email_verified_at, password_hash, supabase_id`;
/** Stable per account, so renaming yourself never breaks sign-in. */
const authEmail = (id: string, email: string | null) => email || `${id}@${NO_EMAIL_DOMAIN}`;
const DUMMY = "$2a$10$CwTycUXWue0Thq9StjUM0uJ8u1Yk2oHBl8G9D4yPZbOQ1Q2G7tW1u";

/** What to write into a new users row. Call before INSERT; undo with `discardCredentials` if it fails. */
export async function newCredentials(a: { id: string; username: string; email: string | null; password: string }) {
  if (!supabaseOn()) return { password_hash: await hashPassword(a.password), supabase_id: null as string | null };
  const u = await sbCreateUser({
    email: authEmail(a.id, a.email),
    password: a.password,
    confirmed: !a.email,
    username: a.username,
    mercuryId: a.id,
  });
  return { password_hash: SUPABASE_PW, supabase_id: u.id };
}

export async function discardCredentials(c: { supabase_id: string | null }) {
  if (c.supabase_id) await sbDeleteUser(c.supabase_id).catch(() => {});
}

async function load(userId: string, q: Queryable = db): Promise<CredRow | null> {
  const r = await q.query<CredRow>(`SELECT ${COLS} FROM users WHERE id = $1`, [userId]);
  return r[0] ?? null;
}

/** Check a password for a known account. Moves bcrypt accounts to Supabase on success. */
export async function checkPassword(userId: string, password: string, log?: { warn: (o: unknown, m?: string) => void }): Promise<boolean> {
  const u = await load(userId);
  if (!u || u.password_hash === "!") {
    await verifyPassword(password, DUMMY).catch(() => false);
    return false;
  }
  if (u.password_hash === SUPABASE_PW) {
    if (!supabaseOn() || !u.supabase_id) return false;
    return sbCheckPassword(authEmail(u.id, u.email), password);
  }
  const ok = await verifyPassword(password, u.password_hash);
  if (ok && supabaseOn() && !u.supabase_id) {
    try {
      const sbu = await sbCreateUser({
        email: authEmail(u.id, u.email),
        password,
        confirmed: !u.email || !!u.email_verified_at,
        username: u.username,
        mercuryId: u.id,
      });
      await db.query(`UPDATE users SET supabase_id = $2, password_hash = $3 WHERE id = $1`, [u.id, sbu.id, SUPABASE_PW]);
    } catch (e) {
      // Keep the bcrypt hash and try again next time; signing in still works.
      log?.warn({ err: e }, "supabase: could not move account");
    }
  }
  return ok;
}

export async function setPassword(userId: string, password: string): Promise<void> {
  const u = await load(userId);
  if (!u) throw new HttpError(404, "not_found", "Account not found");
  if (supabaseOn() && u.supabase_id) {
    await sbUpdateUser(u.supabase_id, { password });
    await db.query(`UPDATE users SET password_hash = $2, failed_logins = 0, locked_until = NULL WHERE id = $1`, [userId, SUPABASE_PW]);
    return;
  }
  await db.query(`UPDATE users SET password_hash = $2, failed_logins = 0, locked_until = NULL WHERE id = $1`, [userId, await hashPassword(password)]);
}

export async function markEmailVerified(userId: string): Promise<void> {
  const u = await load(userId);
  if (u?.supabase_id && supabaseOn()) await sbUpdateUser(u.supabase_id, { email_confirm: true }).catch(() => {});
}

/** Account deletion: the Supabase identity goes too, so the email can be used again. */
export async function dropCredentials(userId: string): Promise<void> {
  const u = await load(userId);
  if (u?.supabase_id && supabaseOn()) await sbDeleteUser(u.supabase_id);
  await db.query(`UPDATE users SET supabase_id = NULL WHERE id = $1`, [userId]);
}
