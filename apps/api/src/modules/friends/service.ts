import { db, type Queryable } from "../../db/index.js";
import { forbidden } from "../../lib/http.js";

/**
 * Friendship is a request that the other person accepts.
 * A row (a -> b) means "a wants to be friends with b". Both rows = friends.
 * One row = a pending request. Only friends can start a DM, message in a DM or be added to a group.
 * Official and bot accounts (is_bot) can talk to anyone.
 */
export type FriendStatus = "none" | "friends" | "outgoing" | "incoming" | "self";

export async function friendStatus(me: string, other: string, q: Queryable = db): Promise<FriendStatus> {
  if (me === other) return "self";
  const rows = await q.query<{ user_id: string }>(
    `SELECT user_id FROM friends WHERE (user_id = $1 AND friend_id = $2) OR (user_id = $2 AND friend_id = $1)`,
    [me, other],
  );
  const mine = rows.some((r) => r.user_id === me);
  const theirs = rows.some((r) => r.user_id === other);
  return mine && theirs ? "friends" : mine ? "outgoing" : theirs ? "incoming" : "none";
}

/** Ids from `others` that are NOT mutual friends of `me` (bots always pass). */
export async function notFriends(me: string, others: string[], q: Queryable = db): Promise<string[]> {
  const list = others.filter((o) => o !== me);
  if (!list.length) return [];
  const ok = await q.query<{ id: string }>(
    `SELECT u.id FROM users u
     WHERE u.id = ANY($2::uuid[]) AND (
       u.is_bot OR (
         EXISTS (SELECT 1 FROM friends f WHERE f.user_id = $1 AND f.friend_id = u.id) AND
         EXISTS (SELECT 1 FROM friends f WHERE f.user_id = u.id AND f.friend_id = $1)
       )
     )`,
    [me, list],
  );
  const good = new Set(ok.map((r) => r.id));
  return list.filter((id) => !good.has(id));
}

export async function isBot(id: string, q: Queryable = db): Promise<boolean> {
  return !!(await q.query(`SELECT 1 FROM users WHERE id = $1 AND is_bot`, [id]))[0];
}

/** Throws 403 friends_only unless `me` may message everyone in `others`. */
export async function assertFriends(me: string, others: string[], q: Queryable = db) {
  if (await isBot(me, q)) return;
  const missing = await notFriends(me, others, q);
  if (missing.length)
    throw forbidden(
      missing.length === 1 && others.length === 1
        ? "You can message each other once they accept your friend request."
        : "Everyone you add needs to be your friend first.",
      "friends_only",
    );
}

/** DM send check, cached for 30 s per pair so the hot send path stays one query lighter. */
const dmOk = new Map<string, number>();
export function forgetDmCache() {
  dmOk.clear();
}
export async function assertCanDm(convId: string, me: string, q: Queryable = db) {
  const k = `${convId}:${me}`;
  const t = dmOk.get(k);
  if (t && Date.now() - t < 30_000) return;
  const others = (await q.query<{ user_id: string }>(`SELECT user_id FROM conversation_members WHERE conversation_id = $1 AND user_id <> $2`, [convId, me])).map((r) => r.user_id);
  await assertFriends(me, others, q);
  if (dmOk.size > 5000) dmOk.clear();
  dmOk.set(k, Date.now());
}
