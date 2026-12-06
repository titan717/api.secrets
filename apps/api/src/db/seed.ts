import { randomBytes } from "node:crypto";
import { sealBody } from "@secrets/shared";
import { db } from "./index.js";
import { uuid, token } from "../lib/http.js";
import { hashPassword } from "../modules/auth/service.js";
import { createChannel, DEFAULT_DOCK_HANDLE } from "../modules/docks/service.js";

export const BOT_USERNAME = "mercury";
export let botId = "";

const WELCOME_GENERAL = `Welcome to Mercury HQ.

This is the public dock everyone joins on sign-up. Say hi, ask questions and share what you're making.
• Send a friend request from someone's profile, then message them once they accept
• Start a group with your friends from Messages
• Make your own dock, public or private, for your crew`;

const WELCOME_ANNOUNCEMENTS = `News and updates from the Mercury team land here every week. Only dock admins can post in #announcements.`;

/** First-boot seed: the official @mercury account and the public "Mercury HQ" dock. Idempotent. */
export async function seed(log: (m: string) => void) {
  const findBot = () =>
    db.one<{ id: string }>(`SELECT id FROM users WHERE is_bot AND username IN ($1, 'secrets') ORDER BY (username = $1) DESC LIMIT 1`, [BOT_USERNAME]);
  let bot = await findBot();
  if (!bot) {
    const id = uuid();
    const hash = await hashPassword(randomBytes(24).toString("hex"));
    await db.query(
      `INSERT INTO users (id, username, password_hash, display_name, about, is_bot, accent) VALUES ($1, $2, $3, 'Mercury', $4, true, '#6c4cf5')
       ON CONFLICT (username) DO NOTHING`,
      [id, BOT_USERNAME, hash, "The official Mercury account. News, tips and help."],
    );
    bot = await findBot();
    log("seeded official account @mercury");
  }
  botId = bot!.id;
  // Older databases: refresh the seeded welcome posts so they speak as Mercury.
  for (const [cid, text] of [["seed-general", WELCOME_GENERAL], ["seed-announcements", WELCOME_ANNOUNCEMENTS]] as const) {
    const { ciphertext } = sealBody({ text });
    await db.query(`UPDATE messages SET ciphertext = $3 WHERE sender_id = $1 AND client_msg_id = $2 AND ciphertext NOT LIKE '%Mercury%'`, [botId, cid, ciphertext]).catch(() => {});
  }

  const dock = await db.one(`SELECT id FROM docks WHERE handle = $1`, [DEFAULT_DOCK_HANDLE]);
  if (dock) return;
  const dockId = uuid();
  const channels = await db.tx(async (q) => {
    // Serverless cold starts can boot side by side: one seeds, the others see the dock and stop.
    if (db.kind === "postgres") await q.query("SELECT pg_advisory_xact_lock(717002)");
    const again = await q.query(`SELECT id FROM docks WHERE handle = $1`, [DEFAULT_DOCK_HANDLE]);
    if (again.length) return null;
    await q.query(
      `INSERT INTO docks (id, name, handle, description, visibility, owner_id, invite_code) VALUES ($1, 'Mercury HQ', $2, $3, 'public', $4, $5)`,
      [dockId, DEFAULT_DOCK_HANDLE, "The official home of Mercury. Meet people, share feedback, hear what is new.", botId, token(6)],
    );
    await q.query(`INSERT INTO dock_members (dock_id, user_id, role) VALUES ($1, $2, 'owner')`, [dockId, botId]);
    const general = await createChannel(q, dockId, "general", "Say hi", botId, 0);
    const ann = await createChannel(q, dockId, "announcements", "News from the Mercury team", botId, 1);
    return { general, ann };
  });
  if (!channels) return;
  for (const [ch, text] of [
    [channels.general, WELCOME_GENERAL],
    [channels.ann, WELCOME_ANNOUNCEMENTS],
  ] as const) {
    const id = uuid();
    const { ciphertext, nonce } = sealBody({ text });
    await db.query(
      `INSERT INTO messages (id, conversation_id, sender_id, device_id, ciphertext, nonce, client_msg_id) VALUES ($1,$2,$3,'server',$4,$5,$6)`,
      [id, ch.id, botId, ciphertext, nonce, `seed-${ch.name}`],
    );
    await db.query(`UPDATE conversations SET last_message_at = now() WHERE id = $1`, [ch.id]);
  }
  // Existing users (e.g. seeded on an older DB) join too.
  await db.query(`INSERT INTO dock_members (dock_id, user_id) SELECT $1, id FROM users WHERE is_bot = false ON CONFLICT DO NOTHING`, [dockId]);
  log("seeded dock Mercury HQ (#general, #announcements)");
}

/** The official @mercury account opens a DM with every new user and is their first friend. */
export async function welcomeDm(userId: string, name: string) {
  if (!botId) return;
  const key = [botId, userId].sort().join(":");
  const id = uuid();
  await db.tx(async (q) => {
    await q.query(`INSERT INTO conversations (id, kind, dm_key, created_by) VALUES ($1, 'dm', $2, $3) ON CONFLICT (dm_key) DO NOTHING`, [id, key, botId]);
    await q.query(`INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1, $2), ($1, $3) ON CONFLICT DO NOTHING`, [id, botId, userId]);
  });
  const conv = await db.one<{ id: string }>(`SELECT id FROM conversations WHERE dm_key = $1`, [key]);
  await db.query(`INSERT INTO friends (user_id, friend_id) VALUES ($1, $2), ($2, $1) ON CONFLICT DO NOTHING`, [botId, userId]);
  const text = `Hi ${name}, welcome to Mercury.\n\nFind people with search and send them a friend request. Once they accept you can message, call and start groups together. Your DMs and groups are end-to-end encrypted, so only the people in them can read them.\n\nMercury HQ is where everyone meets. Questions? Reply here any time.`;
  const { ciphertext, nonce } = sealBody({ text });
  const r = await db.query(
    `INSERT INTO messages (id, conversation_id, sender_id, device_id, ciphertext, nonce, client_msg_id) VALUES ($1,$2,$3,'server',$4,$5,$6)
     ON CONFLICT DO NOTHING RETURNING created_at`,
    [uuid(), conv!.id, botId, ciphertext, nonce, `welcome-${userId}`],
  );
  if (r.length) await db.query(`UPDATE conversations SET last_message_at = $2 WHERE id = $1`, [conv!.id, r[0].created_at]);
}
