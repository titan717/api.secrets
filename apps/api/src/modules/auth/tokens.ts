import { createHash } from "node:crypto";
import { db } from "../../db/index.js";
import { token, uuid, badRequest } from "../../lib/http.js";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export async function issueToken(userId: string, kind: "verify" | "reset", ttlMinutes: number): Promise<string> {
  const raw = token(24);
  await db.query(
    `INSERT INTO auth_tokens (id, user_id, kind, token_hash, expires_at) VALUES ($1,$2,$3,$4, now() + ($5::int * interval '1 minute'))`,
    [uuid(), userId, kind, sha(raw), ttlMinutes],
  );
  return raw;
}

export async function consumeToken(raw: string, kind: "verify" | "reset"): Promise<string> {
  const row = await db.one<{ user_id: string }>(
    `UPDATE auth_tokens SET used_at = now() WHERE kind=$1 AND token_hash=$2 AND used_at IS NULL AND expires_at > now() RETURNING user_id`,
    [kind, sha(raw)],
  );
  if (!row) throw badRequest("Invalid or expired token", "invalid_token");
  return row.user_id;
}
