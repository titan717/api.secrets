import type { FastifyInstance } from "fastify";
import { db } from "../../db/index.js";
import { requireAuth } from "../auth/service.js";
import { assertId, badRequest, conflict, notFound } from "../../lib/http.js";
import { USER_COLS, userView } from "../../lib/views.js";
import { notify } from "../notifications/service.js";

/**
 * Friends are one-way follows that become mutual when both sides add each other.
 * GET returns the people you added, newest first, so the list matches what you did.
 */
export async function friendRoutes(app: FastifyInstance) {
  app.get("/v1/friends", { preHandler: requireAuth }, async (req) => {
    const rows = await db.query(
      `SELECT ${USER_COLS} FROM friends f JOIN users u ON u.id = f.friend_id
       WHERE f.user_id = $1 AND u.deleted_at IS NULL ORDER BY f.created_at DESC`,
      [req.auth.id],
    );
    return rows.map((r) => userView(r));
  });

  app.post("/v1/friends", { preHandler: requireAuth }, async (req, reply) => {
    const b = (req.body ?? {}) as any;
    const id = assertId(b.user_id, "User");
    if (id === req.auth.id) throw badRequest("You can't add yourself", "self");
    const u = await db.one<{ id: string; is_bot: boolean }>(`SELECT id, is_bot FROM users WHERE id = $1 AND deleted_at IS NULL`, [id]);
    if (!u) throw notFound("User not found");
    const added = await db.query(
      `INSERT INTO friends (user_id, friend_id) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING friend_id`,
      [req.auth.id, id],
    );
    if (!added.length) throw conflict("You're already friends", "already_friends");
    if (!u.is_bot) {
      await notify({
        userId: id,
        kind: "invite",
        title: `@${req.auth.username} added you`,
        body: "Add them back to see each other's moments.",
        actorId: req.auth.id,
      }).catch((e: unknown) => req.log.warn({ err: e }, "friend notify failed"));
    }
    reply.code(201);
    return { ok: true as const };
  });

  app.delete("/v1/friends/:id", { preHandler: requireAuth }, async (req) => {
    const id = assertId((req.params as any).id, "Friend");
    await db.query(`DELETE FROM friends WHERE user_id = $1 AND friend_id = $2`, [req.auth.id, id]);
    return { ok: true as const };
  });
}
