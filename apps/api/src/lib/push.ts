/**
 * Firebase Cloud Messaging (HTTP v1) for the native apps.
 *
 * Off unless FCM_SERVICE_ACCOUNT holds a service-account JSON (raw or base64). When off, every
 * call is a silent no-op. Payloads never carry end-to-end encrypted content: E2EE chats always
 * say "New message".
 */
import jwt from "jsonwebtoken";
import { db } from "../db/index.js";

interface ServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
}

let cached: ServiceAccount | null | undefined;
let access: { token: string; exp: number } | null = null;

type Fetch = typeof fetch;
let fetchImpl: Fetch = (...a) => fetch(...a);
/** Tests swap the network for a fake. */
export function setPushFetch(f: Fetch | null) {
  fetchImpl = f ?? ((...a) => fetch(...a));
}
/** Tests reset the parsed service account after changing env. */
export function resetPushConfig() {
  cached = undefined;
  access = null;
}

export function serviceAccount(): ServiceAccount | null {
  if (cached !== undefined) return cached;
  const raw = process.env.FCM_SERVICE_ACCOUNT?.trim();
  cached = null;
  if (!raw) return null;
  try {
    const text = raw.startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8");
    const sa = JSON.parse(text);
    if (sa?.project_id && sa?.client_email && sa?.private_key) cached = sa;
  } catch {
    cached = null;
  }
  return cached ?? null;
}

export const pushOn = () => !!serviceAccount();

async function accessToken(sa: ServiceAccount): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  if (access && access.exp - 60 > now) return access.token;
  const assertion = jwt.sign(
    { iss: sa.client_email, scope: "https://www.googleapis.com/auth/firebase.messaging", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 },
    sa.private_key,
    { algorithm: "RS256" },
  );
  const res = await fetchImpl("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
  });
  if (!res.ok) throw new Error(`fcm oauth ${res.status}`);
  const j: any = await res.json();
  access = { token: j.access_token, exp: now + (Number(j.expires_in) || 3600) };
  return access.token;
}

export interface PushMessage {
  title: string;
  body: string;
  conversationId: string;
  kind: "message" | "mention";
}

/** Sends to every registered device of the given users. Never throws. */
export async function pushToUsers(userIds: string[], msg: PushMessage): Promise<number> {
  const sa = serviceAccount();
  if (!sa || !userIds.length) return 0;
  let sent = 0;
  try {
    const rows = await db.query<{ token: string; platform: string }>(`SELECT token, platform FROM push_tokens WHERE user_id = ANY($1::uuid[])`, [userIds]);
    if (!rows.length) return 0;
    const bearer = await accessToken(sa);
    const url = `https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`;
    await Promise.all(
      rows.map(async (r) => {
        const res = await fetchImpl(url, {
          method: "POST",
          headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
          body: JSON.stringify({
            message: {
              token: r.token,
              notification: { title: msg.title, body: msg.body },
              data: { conversation_id: msg.conversationId, kind: msg.kind },
              android: { priority: "HIGH", notification: { tag: msg.conversationId, channel_id: "messages" } },
              apns: { headers: { "apns-collapse-id": msg.conversationId.slice(0, 64) }, payload: { aps: { sound: "default", "thread-id": msg.conversationId } } },
            },
          }),
        }).catch(() => null);
        if (!res) return;
        if (res.ok) sent++;
        else if (res.status === 404 || res.status === 400) {
          // Unregistered or invalid token: forget it.
          await db.query(`DELETE FROM push_tokens WHERE token = $1`, [r.token]).catch(() => {});
        }
      }),
    );
  } catch {
    /* push is best effort */
  }
  return sent;
}
