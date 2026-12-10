import { googleConfig } from "../native/routes.js";
import { pushOn } from "../../lib/push.js";
import type { FastifyInstance } from "fastify";
import { flagsFromEnv } from "@secrets/shared";
import { db } from "../../db/index.js";
import { requireAuth, verifyToken, bearer } from "../auth/service.js";
import { badRequest } from "../../lib/http.js";
import { mailEnabled } from "../../lib/mail.js";
import { config } from "../../config.js";
import { CHANGELOG, isUnseen } from "./changelog.js";

export async function metaRoutes(app: FastifyInstance) {
  /** Public: server features for UX gating. Authorization always happens per route. */
  app.get("/v1/config", async () => {
    const features = flagsFromEnv(process.env);
    // Email confirmation only makes sense when mail can actually be delivered.
    if (!mailEnabled() && process.env.FEATURE_EMAIL_VERIFICATION === undefined) features.emailVerification = false;
    // Moments, Notes, Tasks and Vault ship with this server.
    if (process.env.FEATURE_EXPERIMENTAL === undefined) features.experimental = true;
    return {
      features,
      auth: { email_login: true, password_reset: true, mail: mailEnabled(), google: googleConfig() },
      push: { fcm: pushOn() },
      ai: { server_keys: { openrouter: !!config.ai.openrouterKey, gemini: !!config.ai.geminiKey } },
      changelog: { latest: CHANGELOG[0]?.id ?? null },
    };
  });

  /** Public list; with a session it also says which entries are new to you. */
  app.get("/v1/changelog", async (req) => {
    let seen: string | null = null;
    const tok = bearer(req);
    if (tok) {
      try {
        const a = await verifyToken(tok);
        seen = (await db.one<{ changelog_seen: string | null }>(`SELECT changelog_seen FROM users WHERE id = $1`, [a.id]))?.changelog_seen ?? null;
      } catch {
        /* signed-out view */
      }
    }
    const entries = CHANGELOG.map((e, i) => ({ ...e, unseen: tok ? isUnseen(i, e.id, seen) : false }));
    return { entries, latest: CHANGELOG[0]?.id ?? null, seen, unseen: entries.filter((e) => e.unseen).length };
  });

  app.post("/v1/changelog/seen", { preHandler: requireAuth }, async (req) => {
    const id = (req.body as any)?.id ?? CHANGELOG[0]?.id;
    if (typeof id !== "string" || !CHANGELOG.some((e) => e.id === id)) throw badRequest("Unknown changelog entry", "unknown_entry");
    await db.query(`UPDATE users SET changelog_seen = GREATEST(COALESCE(changelog_seen, ''), $2) WHERE id = $1`, [req.auth.id, id]);
    return { ok: true as const, seen: id };
  });
}
