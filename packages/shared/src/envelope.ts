/**
 * Message envelope — the ONLY shape messages travel in (DB, REST, WebSocket).
 *
 * PROTOTYPE: `ciphertext` holds plaintext JSON (see MessageBody) and `nonce` is null.
 * E2EE later replaces sealBody/openBody in this module only; nothing else may
 * read or write `ciphertext` directly.
 */
export interface MessageEnvelope {
  id: string;
  conversation_id: string;
  sender_id: string;
  device_id: string;
  ciphertext: string;
  nonce: string | null;
  created_at: string; // ISO 8601
  client_msg_id: string;
}

/** Decrypted message payload. */
export interface MessageBody {
  text?: string;
  reply_to?: string | null; // message id
  attachments?: Attachment[];
  kind?: "text" | "system" | "e2e";
  /** kind "e2e": end-to-end encrypted payload. Only members' devices can open it. */
  e2e?: E2EPayload;
  /** kind "e2e": user ids mentioned, so the server can notify without reading the text. */
  mentions?: string[];
}

/**
 * End-to-end encrypted body (v1). The real MessageBody (text, attachments) is AES-256-GCM
 * encrypted with a random message key. That key is wrapped once per member with a key derived
 * (ECDH P-256 + HKDF-SHA256) from the sender's and that member's identity keys.
 */
export interface E2EPayload {
  v: 1;
  /** Sender identity key id. */
  sk: string;
  iv: string;
  ct: string;
  /** user id -> { k: recipient key id, iv, w: wrapped message key } (base64url). */
  keys: Record<string, { k: string; iv: string; w: string }>;
}

export interface Attachment {
  id: string;
  url: string; // relative to API base, e.g. /v1/attachments/:id
  mime: string;
  width?: number;
  height?: number;
  size: number;
  name?: string;
}

export function sealBody(body: MessageBody): { ciphertext: string; nonce: string | null } {
  return { ciphertext: JSON.stringify(body), nonce: null };
}

export function openBody(env: Pick<MessageEnvelope, "ciphertext" | "nonce">): MessageBody {
  try {
    return JSON.parse(env.ciphertext) as MessageBody;
  } catch {
    return { text: env.ciphertext };
  }
}
