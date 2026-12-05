/**
 * Append-only security audit log. Events: signup, signup_existing_email, login_ok,
 * login_fail, refresh_reuse, logout, email_verified, password_change, password_reset,
 * password_reset_requested, session_revoke, sessions_revoke_others.
 * Never store passwords, tokens or full identifiers of unknown accounts.
 */
import type { FastifyRequest } from "fastify";
import { db } from "../db/index.js";

export type AuditEvent =
  | "signup"
  | "signup_existing_email"
  | "login_ok"
  | "login_fail"
  | "refresh_reuse"
  | "logout"
  | "email_verified"
  | "password_change"
  | "password_reset"
  | "password_reset_requested"
  | "session_revoke"
  | "sessions_revoke_others";

export async function audit(
  event: AuditEvent,
  req: Pick<FastifyRequest, "ip" | "headers" | "log">,
  data: { userId?: string | null; sessionId?: string | null; meta?: Record<string, unknown> } = {},
): Promise<void> {
  try {
    await db.query(`INSERT INTO audit_log (event, user_id, session_id, ip, user_agent, meta) VALUES ($1, $2, $3, $4, $5, $6::jsonb)`, [
      event,
      data.userId ?? null,
      data.sessionId ?? null,
      req.ip ?? null,
      (req.headers["user-agent"] ?? "").slice(0, 300) || null,
      JSON.stringify(data.meta ?? {}),
    ]);
  } catch (err) {
    // Auditing must never break sign-in; log loudly instead.
    req.log.error({ err, event }, "audit write failed");
  }
}
