/**
 * Single-use email tokens (verify, reset). 32 random bytes, only the sha256 is stored,
 * expiring, and issuing a new one retires any older unused token of the same kind.
 */
import { randomBytes } from "node:crypto";
import { db } from "../../db/index.js";
import { HttpError, uuid } from "../../lib/http.js";
import { sha256 } from "./service.js";

export type EmailTokenKind = "verify" | "reset";

export async function issueToken(userId: string, kind: EmailTokenKind, ttlSeconds: number): Promise<string> {
  const raw = randomBytes(32).toString("base64url");
  await db.tx(async (q) => {
    await q.query(`UPDATE auth_tokens SET used_at = now() WHERE user_id = $1 AND kind = $2 AND used_at IS NULL`, [userId, kind]);
    await q.query(
      `INSERT INTO auth_tokens (id, user_id, kind, token_hash, expires_at) VALUES ($1, $2, $3, $4, now() + ($5::int * interval '1 second'))`,
      [uuid(), userId, kind, sha256(raw), ttlSeconds],
    );
  });
  return raw;
}

/** Atomically use a token. Unknown, used and expired tokens all fail the same way. */
export async function consumeToken(raw: string, kind: EmailTokenKind): Promise<string> {
  const row = await db.one<{ user_id: string }>(
    `UPDATE auth_tokens SET used_at = now() WHERE kind = $1 AND token_hash = $2 AND used_at IS NULL AND expires_at > now() RETURNING user_id`,
    [kind, sha256(raw)],
  );
  if (!row) {
    const what = kind === "verify" ? "This confirmation link" : "This reset link";
    throw new HttpError(400, "invalid_token", `${what} has expired or was already used. Ask for a new one.`);
  }
  return row.user_id;
}

/** Retire every outstanding token of a kind (e.g. after a successful reset). */
export async function retireTokens(userId: string, kind: EmailTokenKind) {
  await db.query(`UPDATE auth_tokens SET used_at = now() WHERE user_id = $1 AND kind = $2 AND used_at IS NULL`, [userId, kind]);
}
