import type { FastifyInstance } from "fastify";
import { db } from "../../db/index.js";
import { requireAuth } from "../auth/service.js";
import { assertId, badRequest, notFound } from "../../lib/http.js";
import { USER_COLS, userView } from "../../lib/views.js";
import { notify } from "../notifications/service.js";
import { publish } from "../realtime/bus.js";
import { forgetDmCache, friendStatus } from "./service.js";

/**
 * Friend requests. Sending a request writes (me -> them). Accepting writes the reverse row,
 * which makes it mutual. Only mutual friends can DM each other or be put in a group together.
 *
 *   GET    /v1/friends                 mutual friends
 *   GET    /v1/friends/requests        { incoming: User[], outgoing: User[] }
 *   GET    /v1/friends/status/:id      { status }
 *   POST   /v1/friends {user_id}       send a request, or accept theirs -> { status }
 *   POST   /v1/friends/:id/decline     drop their request to me
 *   DELETE /v1/friends/:id             unfriend or cancel my request (both directions)
 */
export async function friendRoutes(app: FastifyInstance) {
  app.get("/v1/friends", { preHandler: requireAuth }, async (req) => {
    const rows = await db.query(
      `SELECT ${USER_COLS} FROM friends f JOIN users u ON u.id = f.friend_id
       WHERE f.user_id = $1 AND u.deleted_at IS NULL
         AND EXISTS (SELECT 1 FROM friends b WHERE b.user_id = f.friend_id AND b.friend_id = $1)
       ORDER BY u.display_name ASC`,
      [req.auth.id],
    );
    return rows.map((r) => userView(r));
  });

  app.get("/v1/friends/requests", { preHandler: requireAuth }, async (req) => {
    const [incoming, outgoing] = await Promise.all([
      db.query(
        `SELECT ${USER_COLS}, f.created_at AS requested_at FROM friends f JOIN users u ON u.id = f.user_id
         WHERE f.friend_id = $1 AND u.deleted_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM friends b WHERE b.user_id = $1 AND b.friend_id = f.user_id)
         ORDER BY f.created_at DESC LIMIT 200`,
        [req.auth.id],
      ),
      db.query(
        `SELECT ${USER_COLS}, f.created_at AS requested_at FROM friends f JOIN users u ON u.id = f.friend_id
         WHERE f.user_id = $1 AND u.deleted_at IS NULL AND NOT u.is_bot
           AND NOT EXISTS (SELECT 1 FROM friends b WHERE b.user_id = f.friend_id AND b.friend_id = $1)
         ORDER BY f.created_at DESC LIMIT 200`,
        [req.auth.id],
      ),
    ]);
    const view = (r: any) => ({ ...userView(r), requested_at: new Date(r.requested_at).toISOString() });
    return { incoming: incoming.map(view), outgoing: outgoing.map(view) };
  });

  app.get("/v1/friends/status/:id", { preHandler: requireAuth }, async (req) => {
    const id = assertId((req.params as any).id, "User");
    return { status: await friendStatus(req.auth.id, id) };
  });

  app.post("/v1/friends", { preHandler: requireAuth }, async (req, reply) => {
    const b = (req.body ?? {}) as any;
    const id = assertId(b.user_id, "User");
    if (id === req.auth.id) throw badRequest("You can't add yourself", "self");
    const u = await db.one<{ id: string; is_bot: boolean }>(`SELECT id, is_bot FROM users WHERE id = $1 AND deleted_at IS NULL`, [id]);
    if (!u) throw notFound("User not found");
    const before = await friendStatus(req.auth.id, id);
    if (before === "friends" || before === "outgoing") return { status: before };
    await db.query(`INSERT INTO friends (user_id, friend_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [req.auth.id, id]);
    // Official accounts accept right away.
    if (u.is_bot) await db.query(`INSERT INTO friends (user_id, friend_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [id, req.auth.id]);
    const status = u.is_bot || before === "incoming" ? "friends" : "outgoing";
    if (!u.is_bot) {
      await notify({
        userId: id,
        kind: "invite",
        title: status === "friends" ? `@${req.auth.username} accepted your request` : `@${req.auth.username} sent you a friend request`,
        body: status === "friends" ? "You can message each other now." : "Accept to start talking.",
        actorId: req.auth.id,
      }).catch((e: unknown) => req.log.warn({ err: e }, "friend notify failed"));
      publish([id], { t: "friends.changed", user_id: req.auth.id, status: status === "friends" ? "friends" : "incoming" } as any);
    }
    publish([req.auth.id], { t: "friends.changed", user_id: id, status } as any);
    reply.code(status === "friends" ? 200 : 201);
    return { status };
  });

  app.post("/v1/friends/:id/decline", { preHandler: requireAuth }, async (req) => {
    const id = assertId((req.params as any).id, "User");
    await db.query(`DELETE FROM friends WHERE user_id = $1 AND friend_id = $2`, [id, req.auth.id]);
    publish([req.auth.id], { t: "friends.changed", user_id: id, status: "none" } as any);
    return { status: await friendStatus(req.auth.id, id) };
  });

  app.delete("/v1/friends/:id", { preHandler: requireAuth }, async (req) => {
    const id = assertId((req.params as any).id, "Friend");
    await db.query(`DELETE FROM friends WHERE (user_id = $1 AND friend_id = $2) OR (user_id = $2 AND friend_id = $1)`, [req.auth.id, id]);
    forgetDmCache();
    publish([id], { t: "friends.changed", user_id: req.auth.id, status: "none" } as any);
    publish([req.auth.id], { t: "friends.changed", user_id: id, status: "none" } as any);
    return { ok: true as const, status: "none" as const };
  });
}
