/**
 * Optional shared Redis connection (rate limits, readiness). Pub/sub fan-out keeps its
 * own pair of connections in modules/realtime/bus.ts.
 */
import type { Redis as RedisClient } from "ioredis";

let client: RedisClient | null = null;

export async function initRedis(url: string | null, warn: (m: string) => void): Promise<RedisClient | null> {
  if (!url) return null;
  const { Redis } = await import("ioredis");
  const c = new Redis(url, {
    lazyConnect: true,
    maxRetriesPerRequest: 2,
    enableOfflineQueue: false,
    tls: url.startsWith("rediss://") ? {} : undefined,
  });
  c.on("error", (e: Error) => warn(`[redis] ${e.message}`));
  try {
    await c.connect();
    client = c;
  } catch (e) {
    warn(`[redis] unavailable, using in-memory rate limits: ${(e as Error).message}`);
    c.disconnect();
    client = null;
  }
  return client;
}

export const redis = () => client;

export async function pingRedis(): Promise<boolean> {
  if (!client) return false;
  try {
    return (await client.ping()) === "PONG";
  } catch {
    return false;
  }
}

export async function closeRedis() {
  const c = client;
  client = null;
  if (c) await c.quit().catch(() => c.disconnect());
}
