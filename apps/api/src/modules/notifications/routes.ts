import type { FastifyInstance } from "fastify";
import { db } from "../../db/index.js";
import { badRequest, notFound, isUuid, assertId } from "../../lib/http.js";
import { requireAuth } from "../auth/service.js";
import { notificationView } from "./service.js";

const COLS = `n.id, n.kind, n.title, n.body, n.actor_id, n.conversation_id, n.dock_id, n.read_at, n.created_at`;

export async function notificationRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAuth);

  app.get("/v1/notifications", async (req) => {
    const q = (req.query ?? {}) as any;
    const limit = Math.min(Math.max(Number(q.limit) || 30, 1), 100);
    if (q.before !== undefined && q.before !== null && q.before !== "") {
      if (!isUuid(q.before)) throw badRequest("before must be a notification id");
      const cursor = await db.one<{ created_at: Date }>(`SELECT created_at FROM notifications WHERE id = $1 AND user_id = $2`, [q.before, req.auth.id]);
      if (!cursor) throw badRequest("before cursor not found");
      const rows = await db.query(
        `SELECT ${COLS} FROM notifications n WHERE n.user_id = $1 AND n.created_at < $3 ORDER BY n.created_at DESC, n.id DESC LIMIT $2`,
        [req.auth.id, limit, cursor.created_at],
      );
      return Promise.all(rows.map(notificationView));
    }
    const rows = await db.query(
      `SELECT ${COLS} FROM notifications n WHERE n.user_id = $1 ORDER BY n.created_at DESC, n.id DESC LIMIT $2`,
      [req.auth.id, limit],
    );
    return Promise.all(rows.map(notificationView));
  });

  app.get("/v1/notifications/unread-count", async (req) => {
    const row = await db.one<{ n: number }>(`SELECT COUNT(*)::int AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL`, [req.auth.id]);
    return { count: Number(row?.n ?? 0) };
  });

  app.post("/v1/notifications/read", async (req) => {
    const b = (req.body ?? {}) as any;
    if (b.ids !== undefined) {
      if (!Array.isArray(b.ids) || b.ids.some((id: unknown) => !isUuid(id))) throw badRequest("ids must be an array of notification ids");
      if (!b.ids.length) return { ok: true as const, updated: 0 };
      const rows = await db.query(
        `UPDATE notifications SET read_at = now() WHERE user_id = $1 AND id = ANY($2::uuid[]) AND read_at IS NULL RETURNING id`,
        [req.auth.id, b.ids],
      );
      return { ok: true as const, updated: rows.length };
    }
    const rows = await db.query(
      `UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL RETURNING id`,
      [req.auth.id],
    );
    return { ok: true as const, updated: rows.length };
  });

  app.delete("/v1/notifications/:id", async (req) => {
    const id = assertId((req.params as any).id, "Notification");
    const rows = await db.query(`DELETE FROM notifications WHERE id = $1 AND user_id = $2 RETURNING id`, [id, req.auth.id]);
    if (!rows.length) throw notFound("Notification not found");
    return { ok: true as const };
  });
}
