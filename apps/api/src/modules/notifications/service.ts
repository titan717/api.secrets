import type { NotificationItem, NotificationKind } from "@secrets/shared";
import { db } from "../../db/index.js";
import { uuid, iso } from "../../lib/http.js";
import { USER_COLS, userView } from "../../lib/views.js";
import { publish } from "../realtime/bus.js";

const COLS = `n.id, n.kind, n.title, n.body, n.actor_id, n.conversation_id, n.dock_id, n.read_at, n.created_at`;

export async function notificationView(r: any): Promise<NotificationItem> {
  let actor = null;
  if (r.actor_id) {
    const u = await db.one(`SELECT ${USER_COLS} FROM users u WHERE u.id = $1`, [r.actor_id]);
    actor = u ? userView(u) : null;
  }
  return {
    id: r.id,
    kind: r.kind,
    title: r.title,
    body: r.body ?? "",
    actor,
    conversation_id: r.conversation_id ?? null,
    dock_id: r.dock_id ?? null,
    read_at: r.read_at ? iso(r.read_at) : null,
    created_at: iso(r.created_at),
  };
}

export async function notify(n: {
  userId: string;
  kind: NotificationKind;
  title: string;
  body?: string;
  actorId?: string | null;
  conversationId?: string | null;
  dockId?: string | null;
}) {
  if (n.actorId && n.actorId === n.userId) return null; // never notify yourself
  const id = uuid();
  await db.query(
    `INSERT INTO notifications (id, user_id, kind, title, body, actor_id, conversation_id, dock_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [id, n.userId, n.kind, n.title, n.body ?? "", n.actorId ?? null, n.conversationId ?? null, n.dockId ?? null],
  );
  const row = await db.one(`SELECT ${COLS} FROM notifications n WHERE n.id = $1`, [id]);
  const item = await notificationView(row);
  publish([n.userId], { t: "notification", notification: item });
  return item;
}
