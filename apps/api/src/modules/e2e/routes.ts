/**
 * End-to-end encryption key directory.
 *
 * Each account has one P-256 identity key pair, made in the browser. The server stores:
 *  - the public key (SPKI, base64url) and its id (first 16 bytes of SHA-256(spki), hex), and
 *  - a backup of the private key, encrypted in the browser with a key derived from the
 *    account password (PBKDF2-SHA256). The server can't open it.
 * Messages in DMs and groups are encrypted to these keys (see shared/envelope.ts E2EPayload).
 *
 *   GET   /v1/keys?user_ids=a,b         public keys of these users
 *   GET   /v1/me/e2e                    my key and encrypted backup (404 if none yet)
 *   PUT   /v1/me/e2e                    publish my first key; replacing needs { password, replace: true }
 *   PATCH /v1/me/e2e                    re-wrapped backup after a password change
 */
import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { db } from "../../db/index.js";
import { requireAuth } from "../auth/service.js";
import { checkPassword } from "../auth/credentials.js";
import { badRequest, conflict, isUuid, notFound, unauthorized } from "../../lib/http.js";
import { publish } from "../realtime/bus.js";

const B64U = /^[A-Za-z0-9_-]+$/;

export function keyIdOf(spkiB64u: string): string {
  return createHash("sha256").update(Buffer.from(spkiB64u, "base64url")).digest("hex").slice(0, 32);
}

function validBackup(b: any) {
  if (!b || typeof b !== "object") throw badRequest("backup is required", "bad_backup");
  const { v, kdf, iter, salt, iv, ct } = b;
  if (v !== 1 || kdf !== "pbkdf2-sha256" || !Number.isInteger(iter) || iter < 200_000 || iter > 5_000_000) throw badRequest("Unsupported key backup", "bad_backup");
  for (const x of [salt, iv, ct]) if (typeof x !== "string" || !B64U.test(x) || x.length > 2048) throw badRequest("Malformed key backup", "bad_backup");
  return { v, kdf, iter, salt, iv, ct };
}

function validPublic(pk: unknown, kid: unknown) {
  if (typeof pk !== "string" || !B64U.test(pk) || pk.length < 80 || pk.length > 200) throw badRequest("public_key must be base64url SPKI", "bad_key");
  const id = keyIdOf(pk);
  if (kid !== id) throw badRequest("key_id doesn't match public_key", "bad_key");
  return id;
}

export async function e2eRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAuth);

  app.get("/v1/keys", async (req) => {
    const raw = String((req.query as any)?.user_ids ?? "");
    const ids = [...new Set(raw.split(",").map((s) => s.trim()).filter(Boolean))];
    if (ids.length > 256 || ids.some((i) => !isUuid(i))) throw badRequest("user_ids must be up to 256 user ids");
    if (!ids.length) return { keys: [] };
    const rows = await db.query<{ user_id: string; key_id: string; public_key: string; updated_at: Date }>(
      `SELECT k.user_id, k.key_id, k.public_key, k.updated_at FROM user_keys k JOIN users u ON u.id = k.user_id
       WHERE k.user_id = ANY($1::uuid[]) AND u.deleted_at IS NULL`,
      [ids],
    );
    return { keys: rows.map((r) => ({ user_id: r.user_id, key_id: r.key_id, public_key: r.public_key, updated_at: new Date(r.updated_at).toISOString() })) };
  });

  app.get("/v1/me/e2e", async (req) => {
    const r = await db.one<{ key_id: string; public_key: string; backup: any }>(`SELECT key_id, public_key, backup FROM user_keys WHERE user_id = $1`, [req.auth.id]);
    if (!r) throw notFound("No encryption key yet");
    return { key_id: r.key_id, public_key: r.public_key, backup: typeof r.backup === "string" ? JSON.parse(r.backup) : r.backup };
  });

  app.put("/v1/me/e2e", async (req) => {
    const b = (req.body ?? {}) as any;
    const keyId = validPublic(b.public_key, b.key_id);
    const backup = validBackup(b.backup);
    const existing = await db.one<{ key_id: string }>(`SELECT key_id FROM user_keys WHERE user_id = $1`, [req.auth.id]);
    if (existing && existing.key_id !== keyId) {
      if (b.replace !== true) throw conflict("This account already has an encryption key", "key_exists");
      // Replacing the identity key (e.g. after a password reset) needs the current password.
      if (typeof b.password !== "string" || !(await checkPassword(req.auth.id, b.password, req.log))) throw unauthorized("Wrong password");
    }
    await db.query(
      `INSERT INTO user_keys (user_id, key_id, public_key, backup) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id) DO UPDATE SET key_id = EXCLUDED.key_id, public_key = EXCLUDED.public_key, backup = EXCLUDED.backup, updated_at = now()`,
      [req.auth.id, keyId, b.public_key, JSON.stringify(backup)],
    );
    if (existing && existing.key_id !== keyId) {
      // Everyone who shares a chat with me learns my security code changed.
      const peers = await db.query<{ user_id: string }>(
        `SELECT DISTINCT cm2.user_id FROM conversation_members cm JOIN conversation_members cm2 ON cm2.conversation_id = cm.conversation_id
         WHERE cm.user_id = $1 AND cm2.user_id <> $1`,
        [req.auth.id],
      );
      publish(peers.map((p) => p.user_id), { t: "keys.changed", user_id: req.auth.id, key_id: keyId } as any);
    }
    return { ok: true as const, key_id: keyId };
  });

  app.patch("/v1/me/e2e", async (req) => {
    const b = (req.body ?? {}) as any;
    const backup = validBackup(b.backup);
    const rows = await db.query(`UPDATE user_keys SET backup = $3, updated_at = now() WHERE user_id = $1 AND key_id = $2 RETURNING key_id`, [
      req.auth.id,
      String(b.key_id ?? ""),
      JSON.stringify(backup),
    ]);
    if (!rows.length) throw notFound("No encryption key with that id");
    return { ok: true as const };
  });
}
