import type { FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import type { ClientFrame, ServerFrame } from "@secrets/shared";
import { verifyToken, requireAuth, type AuthUser } from "../auth/service.js";
import { db } from "../../db/index.js";
import { cloudRealtimeOn, sessionInfo, ONLINE_WINDOW_S } from "./cloud.js";
import { addConn, removeConn, publish, contactsOf, onlineAmong, markOnline, markOffline, heartbeat, conversationAudience, touchLastSeen, lastSeenOf, type Conn } from "./bus.js";
import { access } from "../conversations/service.js";
import { sendMessage, markRead, react, messagesSince } from "../messages/service.js";
import { HttpError } from "../../lib/http.js";

const sockets = new WeakMap<Conn, WebSocket>();
const PING_MS = 25_000;
const MAX_FRAME = 128 * 1024;

export function closeConn(c: Conn) {
  const ws = sockets.get(c);
  try {
    ws?.close(4001, "session revoked");
  } catch {
    /* ignore */
  }
}

/** presence frame + last_seen (ISO, additive field). */
const presenceFrame = (user_id: string, online: boolean, last_seen: string | null): ServerFrame =>
  ({ t: "presence", user_id, online, last_seen });

const typingSeen = new Map<string, number>();
const CALL_KINDS = new Set(["invite", "ringing", "accept", "decline", "busy", "offer", "answer", "ice", "hangup", "media"]);

/** One client frame, shared by the WebSocket and the HTTP transport (POST /v1/rt/frame). */
export async function handleClientFrame(user: AuthUser, f: ClientFrame, send: (f: ServerFrame) => void): Promise<void> {
  switch (f.t) {
    case "pong":
      return;
    case "sync":
      return send({ t: "sync.batch", messages: await messagesSince(user.id, f.since) });
    case "msg.send": {
      try {
        const { message } = await sendMessage(user.id, user.device_id, f.conversation_id, f);
        return send({ t: "msg.ack", client_msg_id: f.client_msg_id, message });
      } catch (e: any) {
        return send({ t: "error", message: e instanceof HttpError ? e.message : "Couldn't send message", client_msg_id: f.client_msg_id });
      }
    }
    case "typing": {
      const key = `${user.id}:${f.conversation_id}`;
      const now = Date.now();
      if ((typingSeen.get(key) ?? 0) > now - 2000) return;
      typingSeen.set(key, now);
      if (typingSeen.size > 10_000) typingSeen.clear();
      const a = await access(f.conversation_id, user.id, "write");
      const audience = (await conversationAudience(a.conv.id)).filter((u) => u !== user.id);
      return publish(audience, { t: "typing", conversation_id: a.conv.id, user_id: user.id });
    }
    case "read": {
      const a = await access(f.conversation_id, user.id, "read");
      return await markRead(a.conv.id, user.id, f.message_id, a.conv.kind);
    }
    case "react":
      await react(user.id, f.message_id, f.emoji, !!f.on);
      return;
    case "call.signal": {
      if (typeof f.call_id !== "string" || f.call_id.length > 64 || !CALL_KINDS.has(f.kind)) return send({ t: "error", message: "Bad call signal" });
      const a = await access(f.conversation_id, user.id, "write");
      const audience = (await conversationAudience(a.conv.id)).filter((u) => u !== user.id);
      const targets = f.to ? audience.filter((u) => u === f.to) : audience;
      if (!targets.length) return;
      // Echo to my other devices too, so they stop ringing when this one answers.
      const frame: ServerFrame = { t: "call.signal", conversation_id: a.conv.id, call_id: f.call_id, from: user.id, from_device: user.device_id, to: f.to, kind: f.kind, media: f.media, data: f.data };
      publish(targets, frame);
      if (f.kind === "accept" || f.kind === "decline" || f.kind === "hangup") publish([user.id], frame, user.device_id);
      return;
    }
    default:
      return send({ t: "error", message: `Unknown frame type` });
  }
}

export async function realtimeRoutes(app: FastifyInstance) {
  setInterval(() => void heartbeat(), PING_MS).unref();

  app.get("/v1/ws", { websocket: true }, (socket: WebSocket, req) => {
    const send = (f: ServerFrame) => {
      if (socket.readyState === 1) socket.send(JSON.stringify(f));
    };
    let user: AuthUser | null = null;
    let conn: Conn | null = null;
    let alive = true;
    const pending: string[] = [];

    const handle = async (raw: string) => {
      if (!user) return;
      let f: ClientFrame;
      try {
        f = JSON.parse(raw);
      } catch {
        return send({ t: "error", message: "Invalid JSON frame" });
      }
      if (f.t === "pong") {
        alive = true;
        return;
      }
      try {
        await handleClientFrame(user, f, send);
      } catch (e: any) {
        if (!(e instanceof HttpError)) req.log.error({ err: e }, "ws frame failed");
        send({ t: "error", message: e instanceof HttpError ? e.message : "Something went wrong" });
      }
    };

    // Attach listeners synchronously (before any await) so early frames aren't lost.
    socket.on("message", (data, isBinary) => {
      if (isBinary) return;
      const s = data.toString();
      if (s.length > MAX_FRAME) return send({ t: "error", message: "Frame too large" });
      if (!user) pending.push(s);
      else void handle(s);
    });

    const ping = setInterval(() => {
      if (!alive) return socket.terminate();
      alive = false;
      send({ t: "ping" });
    }, PING_MS);

    socket.on("close", async () => {
      clearInterval(ping);
      if (!conn || !user) return;
      const last = removeConn(conn);
      if (last) {
        await markOffline(user.id);
        const last_seen = await touchLastSeen(user.id).catch(() => new Date().toISOString());
        publish(await contactsOf(user.id).catch(() => []), presenceFrame(user.id, false, last_seen));
      }
    });

    const token = (req.query as any)?.token ?? (req.headers["sec-websocket-protocol"] as string | undefined);
    verifyToken(typeof token === "string" ? token : null)
      .then(async (u) => {
        user = u;
        conn = { userId: u.id, deviceId: u.device_id, send };
        sockets.set(conn, socket);
        if (socket.readyState !== 1) return;
        const first = addConn(conn);
        send({ t: "ready", user_id: u.id });
        const contacts = await contactsOf(u.id);
        const now = await touchLastSeen(u.id).catch(() => new Date().toISOString());
        if (first) {
          await markOnline(u.id);
          publish(contacts, presenceFrame(u.id, true, now));
        }
        // Snapshot of every contact: online ones and last_seen for offline ones.
        const online = new Set(await onlineAmong(contacts));
        const seen = await lastSeenOf(contacts);
        for (const id of contacts) send(presenceFrame(id, online.has(id), seen.get(id) ?? null));
        for (const s of pending.splice(0)) await handle(s);
      })
      .catch((e) => {
        send({ t: "error", message: e instanceof HttpError ? e.message : "Unauthorized" });
        socket.close(4001, "unauthorized");
      });
  });
}

/**
 * HTTP side of cloud realtime (see cloud.ts): session info, presence hello/bye and client frames.
 * Registered in every mode so clients can ask which transport to use.
 */
export async function cloudRealtimeRoutes(app: FastifyInstance) {
  app.post("/v1/rt/session", { preHandler: requireAuth }, async (req) => {
    const u = req.auth!;
    if (!cloudRealtimeOn()) return { mode: "ws" };
    return sessionInfo(u.id, u.device_id);
  });

  app.post("/v1/rt/hello", { preHandler: requireAuth, config: { rateLimit: false } as any }, async (req) => {
    const u = req.auth!;
    const prev = await db.one<{ fresh: boolean }>(
      `SELECT (last_seen_at > now() - make_interval(secs => $2)) AS fresh FROM users WHERE id = $1`,
      [u.id, ONLINE_WINDOW_S],
    );
    const now = await touchLastSeen(u.id);
    const contacts = await contactsOf(u.id);
    if (!prev?.fresh) publish(contacts, presenceFrame(u.id, true, now));
    const online = new Set(await onlineAmong(contacts));
    const seen = await lastSeenOf(contacts);
    const frames: ServerFrame[] = [{ t: "ready", user_id: u.id }];
    for (const id of contacts) frames.push(presenceFrame(id, online.has(id), seen.get(id) ?? null));
    return { frames };
  });

  app.post("/v1/rt/bye", { preHandler: requireAuth }, async (req) => {
    const u = req.auth!;
    const r = await db.one<{ last_seen_at: Date }>(
      `UPDATE users SET last_seen_at = now() - make_interval(secs => $2) WHERE id = $1 RETURNING now() AS last_seen_at`,
      [u.id, ONLINE_WINDOW_S + 1],
    );
    publish(await contactsOf(u.id), presenceFrame(u.id, false, new Date(r?.last_seen_at ?? Date.now()).toISOString()));
    return { ok: true };
  });

  app.post("/v1/rt/frame", { preHandler: requireAuth, bodyLimit: MAX_FRAME }, async (req) => {
    const u = req.auth!;
    const f = req.body as ClientFrame;
    if (!f || typeof f !== "object" || typeof (f as any).t !== "string") throw new HttpError(400, "bad_request", "Send a frame with a type");
    const frames: ServerFrame[] = [];
    await handleClientFrame(u, f, (x) => frames.push(x));
    return { frames };
  });
}
