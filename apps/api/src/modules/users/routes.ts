import type { FastifyInstance } from "fastify";
import { db } from "../../db/index.js";
import { badRequest, notFound, unauthorized, iso, forbidden } from "../../lib/http.js";
import { userView, USER_COLS } from "../../lib/views.js";
import { requireAuth, normalizeUsername, verifyPassword } from "../auth/service.js";
import { onlineAmong, lastSeenOf, publish, profileAudience, dropDevice } from "../realtime/bus.js";
import { closeConn } from "../realtime/ws.js";

function optUrl(v: unknown, field: string): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === "") return null;
  if (typeof v !== "string" || v.length > 1000) throw badRequest(`${field} must be a URL string`);
  if (!/^(https?:\/\/|\/v1\/attachments\/)/.test(v)) throw badRequest(`${field} must be an http(s) URL or /v1/attachments/:id`);
  return v;
}

export async function userRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAuth);

  app.get("/v1/me", async (req) => {
    const row = await db.one(`SELECT ${USER_COLS} FROM users u WHERE u.id = $1`, [req.auth.id]);
    if (!row) throw notFound("User not found");
    return userView(row, true);
  });

  app.patch("/v1/me", async (req) => {
    const b = (req.body ?? {}) as any;
    const sets: string[] = [];
    const vals: unknown[] = [];
    const set = (col: string, v: unknown) => {
      vals.push(v);
      sets.push(`${col} = $${vals.length}`);
    };
    if (b.display_name !== undefined) {
      if (typeof b.display_name !== "string" || !b.display_name.trim() || b.display_name.trim().length > 48)
        throw badRequest("display_name must be 1-48 characters");
      set("display_name", b.display_name.trim());
    }
    if (b.about !== undefined) {
      if (typeof b.about !== "string" || b.about.length > 160) throw badRequest("about must be at most 160 characters");
      set("about", b.about);
    }
    const avatar = optUrl(b.avatar_url, "avatar_url");
    if (avatar !== undefined) set("avatar_url", avatar);
    if (b.accent !== undefined) {
      if (b.accent !== null && (typeof b.accent !== "string" || b.accent.length > 32)) throw badRequest("accent must be a short string or null");
      set("accent", b.accent || null);
    }
    if (b.status !== undefined) {
      if (b.status !== null && (typeof b.status !== "string" || b.status.length > 80)) throw badRequest("status must be at most 80 characters");
      set("status", typeof b.status === "string" && b.status.trim() ? b.status.trim() : null);
    }
    if (b.profile_visibility !== undefined) {
      if (!["public", "contacts", "private"].includes(b.profile_visibility)) throw badRequest("profile_visibility must be public, contacts or private");
      set("profile_visibility", b.profile_visibility);
    }
    if (b.onboarding !== undefined) {
      const o = b.onboarding;
      if (!o || typeof o !== "object" || Array.isArray(o)) throw badRequest("onboarding must be an object", "invalid_request");
      const ids = (v: unknown, field: string) => {
        if (!Array.isArray(v) || v.length > 64 || !v.every((x) => typeof x === "string" && x.length > 0 && x.length <= 64))
          throw badRequest(`onboarding.${field} must be a list of up to 64 short ids`, "invalid_request");
        return [...new Set(v as string[])];
      };
      const patch: Record<string, unknown> = {};
      if (o.step !== undefined) {
        if (typeof o.step !== "string" || o.step.length > 64) throw badRequest("onboarding.step must be a short id", "invalid_request");
        patch.step = o.step;
      }
      for (const f of ["done", "skipped", "hints_seen"] as const) if (o[f] !== undefined) patch[f] = ids(o[f], f);
      if (o.completed_at !== undefined) {
        if (o.completed_at !== null && (typeof o.completed_at !== "string" || isNaN(Date.parse(o.completed_at))))
          throw badRequest("onboarding.completed_at must be an ISO time or null", "invalid_request");
        patch.completed_at = o.completed_at === null ? null : new Date(o.completed_at).toISOString();
      }
      // Merge into what is stored; unknown keys are dropped.
      vals.push(JSON.stringify(patch));
      sets.push(`onboarding = COALESCE(onboarding, '{}'::jsonb) || $${vals.length}::jsonb`);
    }
    if (sets.length) {
      vals.push(req.auth.id);
      await db.query(`UPDATE users SET ${sets.join(", ")} WHERE id = $${vals.length}`, vals);
    }
    const row = await db.one(`SELECT ${USER_COLS} FROM users u WHERE u.id = $1`, [req.auth.id]);
    const user = userView(row, true);
    if (sets.length) {
      const id = req.auth.id;
      profileAudience(id)
        .then((aud) => publish(aud, { t: "user.update", user }))
        .catch((err) => req.log.warn({ err }, "user.update fan-out failed"));
    }
    return user;
  });

  app.delete("/v1/me", async (req) => {
    if (req.auth.svc) throw forbidden("Service tokens cannot delete an account");
    const b = (req.body ?? {}) as any;
    if (typeof b.password !== "string") throw badRequest("password is required");
    const row = await db.one<{ password_hash: string }>(`SELECT password_hash FROM users WHERE id = $1`, [req.auth.id]);
    // 400, not 401: a wrong password must not look like an expired session to the client.
    if (!row || !(await verifyPassword(b.password, row.password_hash))) throw badRequest("That password is not right.", "wrong_password");
    await db.query(
      `UPDATE users SET display_name = 'Deleted user', username = 'deleted_' || substr(id::text,1,8), password_hash = '!',
         email = NULL, email_verified_at = NULL, avatar_url = NULL, about = '', status = NULL, deleted_at = now() WHERE id = $1`,
      [req.auth.id],
    );
    const revoked = await db.query<{ device_id: string }>(
      `UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL RETURNING device_id`,
      [req.auth.id],
    );
    for (const r of revoked) dropDevice(r.device_id, closeConn);
    return { ok: true as const };
  });

  app.post("/v1/me/export", async (req, reply) => {
    if (req.auth.svc) throw forbidden("Service tokens cannot export data");
    const userRow = await db.one(`SELECT ${USER_COLS} FROM users u WHERE u.id = $1`, [req.auth.id]);
    const [conversations, messagesSent, docks, notes, tasks] = await Promise.all([
      db.query(
        `SELECT c.id, c.kind, c.title FROM conversations c JOIN conversation_members cm ON cm.conversation_id = c.id WHERE cm.user_id = $1 ORDER BY c.created_at ASC`,
        [req.auth.id],
      ),
      db.query(
        `SELECT id, conversation_id, ciphertext, created_at FROM messages WHERE sender_id = $1 ORDER BY created_at DESC LIMIT 5000`,
        [req.auth.id],
      ),
      db.query(
        `SELECT d.id, d.name, d.handle, dm.role FROM docks d JOIN dock_members dm ON dm.dock_id = d.id WHERE dm.user_id = $1 ORDER BY d.created_at ASC`,
        [req.auth.id],
      ),
      db.query(`SELECT * FROM notes WHERE user_id = $1 ORDER BY created_at ASC`, [req.auth.id]),
      db.query(`SELECT * FROM tasks WHERE user_id = $1 ORDER BY created_at ASC`, [req.auth.id]),
    ]);
    reply.header("content-disposition", 'attachment; filename="secrets-export.json"');
    return {
      exported_at: new Date().toISOString(),
      user: userView(userRow, true),
      conversations: conversations.map((c: any) => ({ id: c.id, kind: c.kind, title: c.title ?? null })),
      messages_sent: messagesSent.map((m: any) => ({ id: m.id, conversation_id: m.conversation_id, ciphertext: m.ciphertext, created_at: iso(m.created_at) })),
      docks: docks.map((d: any) => ({ id: d.id, name: d.name, handle: d.handle, role: d.role })),
      notes,
      tasks,
    };
  });

  app.get("/v1/users/search", async (req) => {
    const q = String((req.query as any)?.q ?? "").trim().toLowerCase().replace(/^@/, "");
    if (!q) return [];
    const like = `%${q.replace(/[\\%_]/g, (c) => "\\" + c)}%`;
    const rows = await db.query(
      `SELECT ${USER_COLS} FROM users u
       WHERE u.id <> $1 AND u.is_bot = false AND (u.username LIKE $2 OR lower(u.display_name) LIKE $2)
       ORDER BY (u.username = $3) DESC, (u.username LIKE $4) DESC, u.username ASC LIMIT 20`,
      [req.auth.id, like, q, `${q.replace(/[\\%_]/g, (c) => "\\" + c)}%`],
    );
    return rows.map((r) => userView(r));
  });

  // Extra: presence snapshot for a set of users. ?ids=a,b,c
  app.get("/v1/presence", async (req) => {
    const ids = String((req.query as any)?.ids ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 200);
    const valid = ids.filter((id) => /^[0-9a-f-]{36}$/i.test(id));
    const online = new Set(await onlineAmong(valid));
    const seen = await lastSeenOf(valid);
    return valid.map((id) => ({ user_id: id, online: online.has(id), last_seen: seen.get(id) ?? null }));
  });

  app.get("/v1/users/:username", async (req) => {
    const username = normalizeUsername((req.params as any).username);
    const row = await db.one(`SELECT ${USER_COLS} FROM users u WHERE u.username = $1`, [username]);
    if (!row) throw notFound("User not found");
    return userView(row);
  });
}
