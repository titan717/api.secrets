/** zod schemas for every client → server WebSocket frame (see packages/shared/src/ws.ts). */
import { z } from "zod";

const Id = z.uuid();

export const ClientFrameSchema = z.discriminatedUnion("t", [
  z.object({ t: z.literal("auth"), token: z.string().min(1).max(4096) }),
  z.object({ t: z.literal("pong") }),
  z.object({ t: z.literal("sync"), since: z.string().max(64).nullable() }),
  z.object({
    t: z.literal("msg.send"),
    conversation_id: Id,
    client_msg_id: z.string().min(1).max(128),
    device_id: z.string().max(128).optional(),
    ciphertext: z.string().min(1).max(64 * 1024),
    nonce: z.string().max(256).nullable(),
  }),
  z.object({ t: z.literal("typing"), conversation_id: Id }),
  z.object({ t: z.literal("read"), conversation_id: Id, message_id: Id }),
  z.object({ t: z.literal("react"), message_id: Id, emoji: z.string().min(1).max(32), on: z.boolean() }),
]);

export type ParsedClientFrame = z.infer<typeof ClientFrameSchema>;

export type FrameParse = { ok: true; frame: ParsedClientFrame } | { ok: false; message: string; client_msg_id?: string };

export function parseFrame(raw: string): FrameParse {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, message: "Frames must be JSON." };
  }
  const r = ClientFrameSchema.safeParse(json);
  if (r.success) return { ok: true, frame: r.data };
  const cmid = (json as { client_msg_id?: unknown })?.client_msg_id;
  const issue = r.error.issues[0];
  const where = issue?.path.length ? ` (${issue.path.join(".")})` : "";
  return {
    ok: false,
    message: `Bad frame${where}: ${issue?.message ?? "invalid"}`,
    ...(typeof cmid === "string" && cmid.length <= 128 ? { client_msg_id: cmid } : {}),
  };
}
