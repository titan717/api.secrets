/**
 * Realtime without a long-lived server: Supabase Realtime carries server frames to clients.
 *
 * Serverless hosts (Vercel) can't keep WebSockets open, so when Supabase is configured:
 * - Server → client: every frame is broadcast through Supabase Realtime's REST endpoint to a
 *   per-user topic. The topic name is an HMAC of the user id, so only someone who got it from
 *   an authenticated `POST /v1/rt/session` can listen. Frames are tagged with the device to skip.
 * - Client → server: the same ClientFrames go to `POST /v1/rt/frame`; any reply frames come back
 *   in the response body.
 * - Presence: clients call `POST /v1/rt/hello` every 30s. A user counts as online while their
 *   last hello is younger than 70s, which works across any number of function instances.
 *
 * Broadcasts are awaited before the HTTP response is sent (see `flushBroadcasts`), so a frozen
 * function never drops one.
 */
import { createHmac } from "node:crypto";
import type { ServerFrame } from "@secrets/shared";
import { config } from "../../config.js";

export const ONLINE_WINDOW_S = 70;

export const cloudRealtimeOn = () =>
  process.env.REALTIME_MODE !== "ws" && !!(config.supabase.url && config.supabase.serviceKey && config.supabase.anonKey);

/** Secret key for topic names. Never sent to clients. */
const topicKey = () => config.supabase.jwtSecret || config.supabase.serviceKey || config.jwtSecret;

export function userTopic(userId: string): string {
  return `mx:${createHmac("sha256", topicKey()).update(`user:${userId}`).digest("base64url").slice(0, 32)}`;
}

type Fetch = typeof fetch;
let fetchImpl: Fetch = (...a) => fetch(...a);
export function setRealtimeFetch(f: Fetch | null) {
  fetchImpl = f ?? ((...a) => fetch(...a));
}

const pending = new Set<Promise<unknown>>();

/** Supabase accepts up to 100 messages per broadcast call; stay well under. */
const BATCH = 50;

export function broadcast(userIds: string[], frame: ServerFrame, exceptDevice?: string) {
  const payload = exceptDevice ? { f: frame, x: exceptDevice } : { f: frame };
  for (let i = 0; i < userIds.length; i += BATCH) {
    const messages = userIds.slice(i, i + BATCH).map((u) => ({ topic: userTopic(u), event: "frame", payload, private: false }));
    const p = send(messages).finally(() => pending.delete(p));
    pending.add(p);
    keepAlive(p);
  }
}

async function send(messages: unknown[]) {
  const { url, serviceKey } = config.supabase;
  try {
    const res = await fetchImpl(`${url}/realtime/v1/api/broadcast`, {
      method: "POST",
      headers: { apikey: serviceKey!, authorization: `Bearer ${serviceKey}`, "content-type": "application/json" },
      body: JSON.stringify({ messages }),
    });
    if (!res.ok) console.warn(`[realtime] broadcast failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
  } catch (e: any) {
    console.warn(`[realtime] broadcast failed: ${e?.message ?? e}`);
  }
}

/** Wait for broadcasts started during this request. Called from an onSend hook. */
export async function flushBroadcasts() {
  if (!pending.size) return;
  await Promise.allSettled([...pending]);
}

/** On Vercel, keep the function alive for broadcasts that finish after the response. */
function keepAlive(p: Promise<unknown>) {
  try {
    const ctx = (globalThis as any)[Symbol.for("@vercel/request-context")]?.get?.();
    if (ctx?.waitUntil) ctx.waitUntil(p);
  } catch {
    /* not on Vercel */
  }
}

/** What a client needs to subscribe. The anon key is public by design. */
export function sessionInfo(userId: string, deviceId: string) {
  return {
    mode: "supabase" as const,
    url: config.supabase.url,
    key: config.supabase.anonKey || null,
    topic: userTopic(userId),
    device_id: deviceId,
    hello_every_s: 30,
  };
}
