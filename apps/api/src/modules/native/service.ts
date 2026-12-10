import { db } from "../../db/index.js";
import { forbidden } from "../../lib/http.js";
import { pushOn, pushToUsers } from "../../lib/push.js";

export type ChatMode = "all" | "mentions" | "mute";
export const CHAT_MODES: ChatMode[] = ["all", "mentions", "mute"];

/** 403 `blocked` when either side of a DM has blocked the other. */
export async function assertNotBlocked(convId: string, me: string) {
  const row = await db.one(
    `SELECT 1 FROM conversation_members m
       JOIN user_blocks b ON (b.blocker_id = m.user_id AND b.blocked_id = $2) OR (b.blocker_id = $2 AND b.blocked_id = m.user_id)
      WHERE m.conversation_id = $1 AND m.user_id <> $2 LIMIT 1`,
    [convId, me],
  );
  if (row) throw forbidden("You can't message this person.", "blocked");
}

/**
 * Push for a new message. Respects per-chat mute / mention-only and blocks.
 * E2EE messages never carry content; plaintext chats get a short preview.
 */
export async function pushNewMessage(a: {
  conversationId: string;
  senderId: string;
  recipients: string[];
  encrypted: boolean;
  text: string;
  mentions: string[];
}) {
  if (!pushOn() || !a.recipients.length) return;
  const [prefs, blocked, sender, conv] = await Promise.all([
    db.query<{ user_id: string; mode: ChatMode }>(`SELECT user_id, mode FROM chat_prefs WHERE conversation_id = $1 AND user_id = ANY($2::uuid[])`, [a.conversationId, a.recipients]),
    db.query<{ blocker_id: string }>(`SELECT blocker_id FROM user_blocks WHERE blocked_id = $1 AND blocker_id = ANY($2::uuid[])`, [a.senderId, a.recipients]),
    db.one<{ display_name: string; username: string }>(`SELECT display_name, username FROM users WHERE id = $1`, [a.senderId]),
    db.one<{ kind: string; title: string | null }>(`SELECT kind, title FROM conversations WHERE id = $1`, [a.conversationId]),
  ]);
  const mode = new Map(prefs.map((p) => [p.user_id, p.mode]));
  const blockers = new Set(blocked.map((b) => b.blocker_id));
  const mentioned = new Set(a.mentions);
  const name = sender?.display_name || sender?.username || "Someone";
  const title = conv && conv.kind !== "dm" && conv.title ? `${name} in ${conv.title}` : name;
  const preview = a.encrypted ? "New message" : a.text.trim().replace(/\s+/g, " ").slice(0, 120) || "New message";
  const all: string[] = [];
  const mentions: string[] = [];
  for (const uid of a.recipients) {
    if (blockers.has(uid)) continue;
    const m = mode.get(uid) ?? "all";
    if (m === "mute") continue;
    if (mentioned.has(uid)) mentions.push(uid);
    else if (m === "all") all.push(uid);
  }
  await Promise.all([
    pushToUsers(all, { title, body: preview, conversationId: a.conversationId, kind: "message" }),
    pushToUsers(mentions, { title, body: a.encrypted ? "Mentioned you" : preview, conversationId: a.conversationId, kind: "mention" }),
  ]);
}

/** Latest native release info. Env-driven so a release doesn't need a deploy of code. */
export function appVersion(platform: string) {
  const P = platform.toUpperCase();
  const env = process.env;
  const latest = env[`APP_LATEST_VERSION_${P}`] || env.APP_LATEST_VERSION || "0.6.0";
  const minimum = env[`APP_MIN_VERSION_${P}`] || env.APP_MIN_VERSION || "0.6.0";
  const repo = env.APP_RELEASES_REPO || "titan717/mercury";
  const download = env[`APP_DOWNLOAD_URL_${P}`] || env.APP_DOWNLOAD_URL || `${(env.APP_URL || "https://secretsgg.vercel.app").replace(/\/+$/, "")}/download`;
  return {
    platform,
    latest_version: latest,
    minimum_version: minimum,
    download_url: download,
    release_notes_url: `https://github.com/${repo}/releases`,
  };
}
