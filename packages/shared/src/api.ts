/**
 * REST contract for the core API (mocked in src/api/mock). Base path /v1. Auth: `Authorization: Bearer <token>`.
 * All bodies JSON unless noted. Errors: { error, message } with 4xx/5xx.
 */
import type { Conversation, Dock, DockMember, DockRole, DockVisibility, MessageView, User, Channel, Onboarding } from "./types";
import type { MessageEnvelope, Attachment } from "./envelope";
import type { FeatureFlags } from "./flags";

/** Auth routes live in ./auth (AuthRoutes, contract v2). */
export interface Routes {
  "GET /v1/me": { res: User };
  "PATCH /v1/me": {
    body: Partial<Pick<User, "display_name" | "about" | "avatar_url" | "accent" | "status" | "profile_visibility">> & { onboarding?: Partial<Onboarding> };
    res: User;
  };
  "DELETE /v1/me": { body: { password: string }; res: { ok: true } };
  "POST /v1/me/export": { body: Record<string, never>; res: unknown };
  "GET /v1/users/search": { query: { q: string }; res: User[] };
  "GET /v1/users/:username": { res: User };

  "GET /v1/conversations": { res: Conversation[] };
  "POST /v1/conversations/dm": { body: { user_id: string }; res: Conversation };
  "POST /v1/conversations/group": { body: { title: string; member_ids: string[] }; res: Conversation };
  "GET /v1/conversations/:id": { res: Conversation };
  "PATCH /v1/conversations/:id": { body: { title?: string; avatar_url?: string | null }; res: Conversation };
  "POST /v1/conversations/:id/members": { body: { user_ids: string[] }; res: Conversation };
  "DELETE /v1/conversations/:id/members/:userId": { res: { ok: true } };
  "POST /v1/conversations/:id/read": { body: { message_id: string }; res: { ok: true } };

  /** Paginated newest-first. `before` = message id cursor. */
  "GET /v1/conversations/:id/messages": { query: { before?: string; limit?: number }; res: MessageView[] };
  /** REST fallback for sending (WS preferred). Idempotent on client_msg_id. */
  "POST /v1/conversations/:id/messages": {
    body: Pick<MessageEnvelope, "ciphertext" | "nonce" | "client_msg_id" | "device_id">;
    res: MessageView;
  };
  "POST /v1/messages/:id/reactions": { body: { emoji: string }; res: MessageView };
  "DELETE /v1/messages/:id/reactions/:emoji": { res: MessageView };

  /** multipart/form-data field "file" (images, <= 8 MB). */
  "POST /v1/attachments": { body: FormData; res: Attachment };
  "GET /v1/attachments/:id": { res: Blob };

  "GET /v1/docks": { query: { mine?: "1" }; res: Dock[] };
  "GET /v1/docks/discover": { query: { q?: string }; res: Dock[] };
  "POST /v1/docks": { body: { name: string; handle: string; description?: string; visibility: DockVisibility }; res: Dock };
  "GET /v1/docks/:id": { res: Dock };
  "PATCH /v1/docks/:id": { body: Partial<Pick<Dock, "name" | "description" | "icon_url" | "visibility">>; res: Dock };
  "DELETE /v1/docks/:id": { res: { ok: true } };
  "POST /v1/docks/:id/join": { body: { invite_code?: string }; res: Dock };
  "POST /v1/docks/:id/leave": { body: Record<string, never>; res: { ok: true } };
  "POST /v1/docks/:id/invite": { body: Record<string, never>; res: { invite_code: string } };
  "GET /v1/docks/:id/members": { res: DockMember[] };
  "PATCH /v1/docks/:id/members/:userId": { body: { role: DockRole }; res: DockMember };
  "DELETE /v1/docks/:id/members/:userId": { res: { ok: true } };
  "POST /v1/docks/:id/channels": { body: { name: string; topic?: string }; res: Channel };
  "PATCH /v1/docks/:id/channels/:channelId": { body: { name?: string; topic?: string; position?: number }; res: Channel };
  "DELETE /v1/docks/:id/channels/:channelId": { res: { ok: true } };

  "GET /health": { res: { ok: true; db: string; redis: string } };
  "GET /v1/config": { res: { features: FeatureFlags } };
  "GET /ready": { res: { ok: boolean; checks: Record<string, { ok: boolean; detail?: string }> } };
}
