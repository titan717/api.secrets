/**
 * WebSocket protocol. Connect to `${API_WS}/v1/ws` (no token in the URL), then send
 * `{ t: "auth", token: <access token> }` as the first frame within 5 seconds. The server
 * answers `ready` or closes with 4001 (unauthorized) / 4008 (auth timeout).
 * `?token=` is still accepted when the server is not in production (old clients).
 * Every client frame is schema-checked; a bad frame gets `{ t: "error", code: "bad_frame" }`.
 * Frames are JSON `{ t: <type>, ... }`. Server pings every 25s; client replies `{t:"pong"}`.
 *
 * Delivery: on connect the client sends `sync` with the newest message time it has;
 * the server replies with `sync.batch` of missed messages, then live `msg.new` frames.
 * Clients queue outgoing `msg.send` while offline (IndexedDB/localStorage) and flush on
 * reconnect; the server dedupes on (sender_id, client_msg_id) and always answers `msg.ack`.
 */
import type { MessageEnvelope } from "./envelope";
import type { FeatureServerFrame } from "./features";
import type { Conversation, MessageView, ID, Dock, User, NotificationItem } from "./types";

export type ClientFrame =
  | { t: "auth"; token: string }
  | { t: "pong" }
  | { t: "sync"; since: string | null }
  | { t: "msg.send"; conversation_id: ID; client_msg_id: string; device_id: string; ciphertext: string; nonce: string | null }
  | { t: "typing"; conversation_id: ID }
  | { t: "read"; conversation_id: ID; message_id: ID }
  | { t: "react"; message_id: ID; emoji: string; on: boolean };

export type ServerFrame =
  | { t: "ping" }
  | { t: "ready"; user_id: ID }
  | { t: "sync.batch"; messages: MessageView[] }
  | { t: "msg.ack"; client_msg_id: string; message: MessageView }
  | { t: "msg.new"; message: MessageView }
  | { t: "msg.update"; message: MessageView }
  | { t: "typing"; conversation_id: ID; user_id: ID }
  | { t: "read"; conversation_id: ID; user_id: ID; message_id: ID }
  | { t: "conversation.upsert"; conversation: Conversation }
  | { t: "conversation.remove"; conversation_id: ID }
  | { t: "dock.upsert"; dock: Dock }
  | { t: "presence"; user_id: ID; online: boolean; last_seen?: string | null }
  | { t: "user.update"; user: User }
  /** A new in-app notification (mention, message, call, invite...). Clients dedupe on id. */
  | { t: "notification"; notification: NotificationItem }
  | { t: "error"; message: string; code?: WsErrorCode; client_msg_id?: string }
  | FeatureServerFrame;

export type { MessageEnvelope };

/** Stable codes on `error` frames. */
export type WsErrorCode = "bad_frame" | "unauthorized" | "rate_limited" | "not_found" | "forbidden" | "send_failed" | "internal";

/** Close codes used by the server. */
export const WS_CLOSE = {
  /** Token missing, invalid or expired, or the session was revoked. */
  unauthorized: 4001,
  /** No auth frame within 5 seconds. */
  authTimeout: 4008,
  /** Server is shutting down; reconnect with backoff. */
  goingAway: 1001,
} as const;
