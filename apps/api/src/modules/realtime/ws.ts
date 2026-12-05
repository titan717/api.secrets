/**
 * WebSocket endpoint GET /v1/ws.
 *
 * Auth (D06): the first frame must be `{ t: "auth", token }` within 5 s. Tokens never go
 * in the URL, except `?token=` which is still accepted outside production for old clients.
 * Every frame is schema-checked; bad frames get `{ t: "error", code: "bad_frame" }` and the
 * socket stays open. Server pings every 25 s; a socket that misses a pong is terminated.
 */
import type { FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import { WS_CLOSE, type ServerFrame, type WsErrorCode } from "@secrets/shared";
import { config } from "../../config.js";
import { verifyToken, onSessionRevoked, type AuthUser } from "../auth/service.js";
import {
  addConn,
  removeConn,
  publish,
  contactsOf,
  onlineAmong,
  markOnline,
  markOffline,
  heartbeat,
  conversationAudience,
  touchLastSeen,
  lastSeenOf,
  dropDevice,
  allConns,
  type Conn,
} from "./bus.js";
import { parseFrame, type ParsedClientFrame } from "./frames.js";
import { access } from "../conversations/service.js";
import { sendMessage, markRead, react, messagesSince } from "../messages/service.js";
import { HttpError } from "../../lib/http.js";
import { hit, rules } from "../../lib/rate.js";

const sockets = new WeakMap<Conn, WebSocket>();
const unauthed = new Set<WebSocket>();
export const PING_MS = 25_000;
export const AUTH_TIMEOUT_MS = 5_000;
const MAX_FRAME = 128 * 1024;
const MAX_PENDING = 20;

export function closeConn(c: Conn) {
  try {
    sockets.get(c)?.close(WS_CLOSE.unauthorized, "session revoked");
  } catch {
    /* already closed */
  }
}

/** Shutdown: tell every client to reconnect elsewhere, then close. */
export function closeAllSockets() {
  for (const c of allConns()) {
    try {
      sockets.get(c)?.close(WS_CLOSE.goingAway, "server restarting");
    } catch {
      /* ignore */
    }
  }
  for (const ws of unauthed) ws.close(WS_CLOSE.goingAway, "server restarting");
  unauthed.clear();
}

const presenceFrame = (user_id: string, online: boolean, last_seen: string | null): ServerFrame => ({ t: "presence", user_id, online, last_seen });

const typingSeen = new Map<string, number>();

const codeOf = (e: unknown): WsErrorCode =>
  e instanceof HttpError ? (e.status === 404 ? "not_found" : e.status === 403 ? "forbidden" : e.status === 429 ? "rate_limited" : e.status === 401 ? "unauthorized" : "bad_frame") : "internal";

export async function realtimeRoutes(app: FastifyInstance) {
  onSessionRevoked((deviceId) => dropDevice(deviceId, closeConn));
  const beat = setInterval(() => void heartbeat(), PING_MS);
  beat.unref();
  app.addHook("onClose", async () => clearInterval(beat));

  app.get("/v1/ws", { websocket: true, schema: { hide: true } }, (socket: WebSocket, req) => {
    const send = (f: ServerFrame) => {
      if (socket.readyState === 1) socket.send(JSON.stringify(f));
    };
    const fail = (message: string, code: WsErrorCode, client_msg_id?: string) =>
      send({ t: "error", code, message, ...(client_msg_id ? { client_msg_id } : {}) });

    // Read the client IP now: after the upgrade the raw request socket may be gone.
    let ip = "unknown";
    try {
      ip = req.ip ?? "unknown";
    } catch {
      /* injected sockets have no address */
    }
    let user: AuthUser | null = null;
    let conn: Conn | null = null;
    let authing = false;
    let alive = true;
    const pending: ParsedClientFrame[] = [];
    unauthed.add(socket);

    const handle = async (f: ParsedClientFrame) => {
      if (!user) return;
      try {
        switch (f.t) {
          case "auth":
            return; // already authenticated; ignore repeats
          case "pong":
            alive = true;
            return;
          case "sync":
            return send({ t: "sync.batch", messages: await messagesSince(user.id, f.since) });
          case "msg.send": {
            try {
              const { message } = await sendMessage(user.id, user.device_id, f.conversation_id, f);
              return send({ t: "msg.ack", client_msg_id: f.client_msg_id, message });
            } catch (e) {
              if (!(e instanceof HttpError)) req.log.error({ err: e }, "ws send failed");
              return fail(e instanceof HttpError ? e.message : "Couldn't send that message. Try again.", e instanceof HttpError ? codeOf(e) : "send_failed", f.client_msg_id);
            }
          }
          case "typing": {
            const key = `${user.id}:${f.conversation_id}`;
            const now = Date.now();
            if ((typingSeen.get(key) ?? 0) > now - 2000) return;
            typingSeen.set(key, now);
            if (typingSeen.size > 10_000) typingSeen.clear();
            const a = await access(f.conversation_id, user.id, "write");
            const me = user.id;
            const audience = (await conversationAudience(a.conv.id)).filter((u) => u !== me);
            return publish(audience, { t: "typing", conversation_id: a.conv.id, user_id: me });
          }
          case "read": {
            const a = await access(f.conversation_id, user.id, "read");
            return await markRead(a.conv.id, user.id, f.message_id, a.conv.kind);
          }
          case "react":
            await react(user.id, f.message_id, f.emoji, f.on);
            return;
        }
      } catch (e) {
        if (!(e instanceof HttpError)) req.log.error({ err: e }, "ws frame failed");
        fail(e instanceof HttpError ? e.message : "Something went wrong.", codeOf(e));
      }
    };

    const authenticate = async (token: string | null) => {
      authing = true;
      try {
        await hit(rules.wsAuthIp, ip);
        const u = await verifyToken(token);
        if (socket.readyState !== 1) return;
        user = u;
        unauthed.delete(socket);
        clearTimeout(authTimer);
        conn = { userId: u.id, deviceId: u.device_id, send };
        sockets.set(conn, socket);
        const first = addConn(conn);
        send({ t: "ready", user_id: u.id });
        const contacts = await contactsOf(u.id);
        const now = await touchLastSeen(u.id).catch(() => new Date().toISOString());
        if (first) {
          await markOnline(u.id);
          publish(contacts, presenceFrame(u.id, true, now));
        }
        const online = new Set(await onlineAmong(contacts));
        const seen = await lastSeenOf(contacts);
        for (const id of contacts) send(presenceFrame(id, online.has(id), seen.get(id) ?? null));
        for (const f of pending.splice(0)) await handle(f);
      } catch (e) {
        if (!(e instanceof HttpError)) req.log.warn({ err: e }, "ws auth failed");
        fail(e instanceof HttpError ? e.message : "Sign in to continue.", e instanceof HttpError && e.status === 429 ? "rate_limited" : "unauthorized");
        socket.close(WS_CLOSE.unauthorized, "unauthorized");
      } finally {
        authing = false;
      }
    };

    // Listeners attach synchronously so early frames are not lost.
    socket.on("message", (data, isBinary) => {
      if (isBinary) return fail("Binary frames are not supported.", "bad_frame");
      const s = data.toString();
      if (s.length > MAX_FRAME) return fail("Frame too large.", "bad_frame");
      const p = parseFrame(s);
      if (!p.ok) return fail(p.message, "bad_frame", p.client_msg_id);
      const f = p.frame;
      if (user) return void handle(f);
      if (f.t === "auth") {
        if (!authing) void authenticate(f.token);
        return;
      }
      if (!authing) {
        fail("Send { t: \"auth\", token } first.", "unauthorized");
        return socket.close(WS_CLOSE.unauthorized, "unauthorized");
      }
      if (pending.length < MAX_PENDING) pending.push(f);
    });

    const authTimer = setTimeout(() => {
      if (!user) {
        fail("No auth frame within 5 seconds.", "unauthorized");
        socket.close(WS_CLOSE.authTimeout, "auth timeout");
      }
    }, AUTH_TIMEOUT_MS);

    const ping = setInterval(() => {
      if (!alive) return socket.terminate();
      alive = false;
      send({ t: "ping" });
    }, PING_MS);

    socket.on("close", async () => {
      clearInterval(ping);
      clearTimeout(authTimer);
      unauthed.delete(socket);
      if (!conn || !user) return;
      const last = removeConn(conn);
      if (last) {
        const id = user.id;
        await markOffline(id);
        const last_seen = await touchLastSeen(id).catch(() => new Date().toISOString());
        publish(await contactsOf(id).catch(() => []), presenceFrame(id, false, last_seen));
      }
    });

    // Legacy: ?token= outside production only (D06).
    const legacy = (req.query as { token?: unknown })?.token;
    if (!config.isProd && typeof legacy === "string" && legacy) void authenticate(legacy);
  });
}
