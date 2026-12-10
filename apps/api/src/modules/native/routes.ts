/**
 * Small, backward-compatible additions for the native apps: Google sign-in exchange, push
 * tokens, app version, per-chat notification prefs, blocks, reports and bug reports.
 */
import type { FastifyInstance } from "fastify";
import { db } from "../../db/index.js";
import { config } from "../../config.js";
import { badRequest, HttpError, isUuid, notFound, str, unauthorized, uuid, iso } from "../../lib/http.js";
import { limiter } from "../../lib/rate.js";
import { userView, USER_COLS } from "../../lib/views.js";
import { requireAuth, signSession, normalizeUsername, USERNAME_RE } from "../auth/service.js";
import { joinDefaultDocks } from "../docks/service.js";
import { welcomeDm } from "../../db/seed.js";
import { appVersion, CHAT_MODES, type ChatMode } from "./service.js";

const PLATFORMS = ["android", "ios", "windows", "macos"] as const;
const reportLimit = limiter(10, 60 * 60_000);
const bugLimit = limiter(5, 60 * 60_000);
const googleLimit = limiter(20, 60_000);

type Fetch = typeof fetch;
let fetchImpl: Fetch = (...a) => fetch(...a);
/** Tests swap the network for a fake. */
export function setGoogleFetch(f: Fetch | null) {
  fetchImpl = f ?? ((...a) => fetch(...a));
}

/** Supabase project settings the native app needs for the Google PKCE flow (all public). */
export function googleConfig() {
  const url = config.supabase.url;
  const anon = config.supabase.anonKey;
  if (!url || !anon || process.env.GOOGLE_SIGNIN === "off") return null;
  return { enabled: true, provider: "supabase", supabase_url: url, anon_key: anon };
}

async function supabaseUser(accessToken: string): Promise<{ id: string; email: string; verified: boolean; name: string | null; avatar: string | null }> {
  const g = googleConfig();
  if (!g) throw new HttpError(503, "google_unavailable", "Google sign-in isn't set up on this server.");
  let res: Response;
  try {
    res = await fetchImpl(`${g.supabase_url}/auth/v1/user`, { headers: { apikey: g.anon_key, authorization: `Bearer ${accessToken}` } });
  } catch {
    throw new HttpError(503, "auth_unavailable", "Sign-in is unavailable for a moment. Try again shortly.");
  }
  if (!res.ok) throw unauthorized("Google sign-in failed. Try again.");
  const u: any = await res.json();
  const ids: any[] = Array.isArray(u?.identities) ? u.identities : [];
  const google = ids.find((i) => i?.provider === "google");
  const providers: string[] = u?.app_metadata?.providers ?? (u?.app_metadata?.provider ? [u.app_metadata.provider] : []);
  if (!google && !providers.includes("google")) throw unauthorized("That account didn't come from Google.");
  const email = String(u?.email ?? google?.identity_data?.email ?? "").toLowerCase();
  const verified = !!(u?.email_confirmed_at || google?.identity_data?.email_verified);
  if (!u?.id || !email) throw unauthorized("Google didn't share an email address.");
  const meta = u?.user_metadata ?? {};
  return { id: u.id, email, verified, name: meta.full_name || meta.name || null, avatar: meta.avatar_url || meta.picture || null };
}

async function freeUsername(email: string): Promise<string> {
  let base = normalizeUsername(email.split("@")[0]).replace(/[^a-z0-9_.]/g, "").slice(0, 24);
  if (base.length < 3) base = `user${base}`;
  for (let i = 0; i < 20; i++) {
    const cand = i === 0 ? base : `${base}${Math.floor(1000 + Math.random() * 9000)}`;
    if (!USERNAME_RE.test(cand)) continue;
    if (!(await db.one(`SELECT 1 FROM users WHERE username = $1`, [cand]))) return cand;
  }
  return `user${Date.now().toString(36)}`;
}

export async function nativeRoutes(app: FastifyInstance) {
  /* ---------- Google sign-in (Supabase OAuth, PKCE in the system browser) ---------- */
  app.post("/v1/auth/google", async (req, reply) => {
    googleLimit(`google:${req.ip}`);
    const b = (req.body ?? {}) as any;
    if (typeof b.access_token !== "string" || b.access_token.length < 20) throw badRequest("access_token is required");
    const g = await supabaseUser(b.access_token);
    if (!g.verified) throw new HttpError(403, "email_unverified", "Verify your Google email first.");
    let row = await db.one<{ id: string; username: string; deleted_at: Date | null; is_bot: boolean }>(
      `SELECT id, username, deleted_at, is_bot FROM users WHERE supabase_id = $1`,
      [g.id],
    );
    let created = false;
    if (!row) {
      const byEmail = await db.one<{ id: string; username: string; deleted_at: Date | null; is_bot: boolean; supabase_id: string | null }>(
        `SELECT id, username, deleted_at, is_bot, supabase_id FROM users WHERE lower(email) = $1`,
        [g.email],
      );
      if (byEmail) {
        // Google proved ownership of the address, so it can sign in to the matching account.
        if (!byEmail.supabase_id) await db.query(`UPDATE users SET supabase_id = $2 WHERE id = $1`, [byEmail.id, g.id]);
        await db.query(`UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1`, [byEmail.id]);
        row = byEmail;
      } else {
        const id = uuid();
        const username = await freeUsername(g.email);
        const display = (g.name || username).slice(0, 48);
        await db.query(
          `INSERT INTO users (id, username, password_hash, supabase_id, display_name, email, email_verified_at, avatar_url, tos_accepted_at, tos_version)
           VALUES ($1, $2, '!', $3, $4, $5, now(), $6, now(), '2026-12')`,
          [id, username, g.id, display, g.email, g.avatar],
        );
        await joinDefaultDocks(id).catch((e) => req.log.warn({ err: e }, "auto-join failed"));
        await welcomeDm(id, display).catch((e) => req.log.warn({ err: e }, "welcome dm failed"));
        row = { id, username, deleted_at: null, is_bot: false };
        created = true;
      }
    }
    if (row.deleted_at || row.is_bot) throw unauthorized("This account is not available.");
    const device_id = uuid();
    await db.query(`INSERT INTO sessions (device_id, user_id, user_agent) VALUES ($1, $2, $3)`, [device_id, row.id, req.headers["user-agent"]?.slice(0, 300) ?? null]);
    const u = await db.one(`SELECT ${USER_COLS} FROM users u WHERE u.id = $1`, [row.id]);
    if (created) reply.code(201);
    return { token: signSession({ sub: row.id, username: row.username, did: device_id }), user: userView(u, true), device_id, session: "bearer" as const, created };
  });

  /* ---------- App version ---------- */
  app.get("/v1/app/version", async (req) => {
    const p = String((req.query as any)?.platform ?? "").toLowerCase();
    if (!(PLATFORMS as readonly string[]).includes(p)) throw badRequest(`platform must be one of ${PLATFORMS.join(", ")}`, "invalid_platform");
    return appVersion(p);
  });

  /* ---------- Push tokens ---------- */
  app.post("/v1/devices/push", { preHandler: requireAuth }, async (req) => {
    const b = (req.body ?? {}) as any;
    const token = str(b.token, "token", { min: 10, max: 4096 })!;
    const platform = String(b.platform ?? "").toLowerCase();
    if (!(PLATFORMS as readonly string[]).includes(platform)) throw badRequest("platform must be android, ios, windows or macos", "invalid_platform");
    await db.query(
      `INSERT INTO push_tokens (token, user_id, device_id, platform) VALUES ($1, $2, $3, $4)
       ON CONFLICT (token) DO UPDATE SET user_id = EXCLUDED.user_id, device_id = EXCLUDED.device_id, platform = EXCLUDED.platform, updated_at = now()`,
      [token, req.auth.id, req.auth.device_id ?? null, platform],
    );
    return { ok: true as const };
  });

  app.delete("/v1/devices/push", { preHandler: requireAuth }, async (req) => {
    const b = (req.body ?? {}) as any;
    const q = (req.query ?? {}) as any;
    const token = typeof b.token === "string" ? b.token : typeof q.token === "string" ? q.token : null;
    if (token) await db.query(`DELETE FROM push_tokens WHERE token = $1 AND user_id = $2`, [token, req.auth.id]);
    else await db.query(`DELETE FROM push_tokens WHERE user_id = $1 AND device_id = $2`, [req.auth.id, req.auth.device_id]);
    return { ok: true as const };
  });

  /* ---------- Per-chat notification prefs ---------- */
  app.get("/v1/me/chat-prefs", { preHandler: requireAuth }, async (req) => {
    const rows = await db.query<{ conversation_id: string; mode: ChatMode; updated_at: Date }>(
      `SELECT conversation_id, mode, updated_at FROM chat_prefs WHERE user_id = $1`,
      [req.auth.id],
    );
    return { prefs: rows.map((r) => ({ conversation_id: r.conversation_id, mode: r.mode, updated_at: iso(r.updated_at) })) };
  });

  app.put("/v1/me/chat-prefs", { preHandler: requireAuth }, async (req) => {
    const b = (req.body ?? {}) as any;
    if (!isUuid(b.conversation_id)) throw badRequest("conversation_id is required");
    if (!CHAT_MODES.includes(b.mode)) throw badRequest("mode must be all, mentions or mute", "invalid_mode");
    const member = await db.one(`SELECT 1 FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, [b.conversation_id, req.auth.id]);
    if (!member) throw notFound("Conversation not found");
    if (b.mode === "all") await db.query(`DELETE FROM chat_prefs WHERE user_id = $1 AND conversation_id = $2`, [req.auth.id, b.conversation_id]);
    else
      await db.query(
        `INSERT INTO chat_prefs (user_id, conversation_id, mode) VALUES ($1, $2, $3)
         ON CONFLICT (user_id, conversation_id) DO UPDATE SET mode = EXCLUDED.mode, updated_at = now()`,
        [req.auth.id, b.conversation_id, b.mode],
      );
    return { conversation_id: b.conversation_id, mode: b.mode as ChatMode };
  });

  /* ---------- Blocks ---------- */
  app.get("/v1/blocks", { preHandler: requireAuth }, async (req) => {
    const rows = await db.query(
      `SELECT ${USER_COLS}, b.created_at AS blocked_at FROM user_blocks b JOIN users u ON u.id = b.blocked_id WHERE b.blocker_id = $1 ORDER BY b.created_at DESC`,
      [req.auth.id],
    );
    return { blocks: rows.map((r: any) => ({ user: userView(r), blocked_at: iso(r.blocked_at) })) };
  });

  app.post("/v1/blocks", { preHandler: requireAuth }, async (req) => {
    const b = (req.body ?? {}) as any;
    if (!isUuid(b.user_id)) throw badRequest("user_id is required");
    if (b.user_id === req.auth.id) throw badRequest("You can't block yourself", "self");
    if (!(await db.one(`SELECT 1 FROM users WHERE id = $1`, [b.user_id]))) throw notFound("User not found");
    await db.query(`INSERT INTO user_blocks (blocker_id, blocked_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [req.auth.id, b.user_id]);
    return { ok: true as const, user_id: b.user_id as string, blocked: true };
  });

  app.delete("/v1/blocks/:userId", { preHandler: requireAuth }, async (req) => {
    const { userId } = req.params as { userId: string };
    if (!isUuid(userId)) throw badRequest("user id is required");
    await db.query(`DELETE FROM user_blocks WHERE blocker_id = $1 AND blocked_id = $2`, [req.auth.id, userId]);
    return { ok: true as const, user_id: userId, blocked: false };
  });

  /* ---------- Reports ---------- */
  app.post("/v1/reports", { preHandler: requireAuth }, async (req, reply) => {
    reportLimit(`report:${req.auth.id}`);
    const b = (req.body ?? {}) as any;
    const kind = String(b.target_kind ?? "");
    if (!["user", "message", "dock", "conversation"].includes(kind)) throw badRequest("target_kind must be user, message, dock or conversation", "invalid_target");
    const target = str(b.target_id, "target_id", { min: 1, max: 100 })!;
    const reason = str(b.reason, "reason", { min: 1, max: 60 })!;
    const details = str(b.details, "details", { optional: true, max: 2000 }) ?? "";
    const id = uuid();
    await db.query(`INSERT INTO reports (id, reporter_id, target_kind, target_id, reason, details) VALUES ($1, $2, $3, $4, $5, $6)`, [id, req.auth.id, kind, target, reason, details]);
    reply.code(201);
    return { id, ok: true as const };
  });

  /* ---------- Bug reports (no message content: the client sends only app info and its error log) ---------- */
  app.post("/v1/bug-reports", { preHandler: requireAuth }, async (req, reply) => {
    bugLimit(`bug:${req.auth.id}`);
    const b = (req.body ?? {}) as any;
    const description = str(b.description, "description", { min: 3, max: 4000 })!;
    const s = (v: unknown, n: string, max: number) => str(v, n, { optional: true, max }) ?? null;
    const shot = b.screenshot_id == null ? null : isUuid(b.screenshot_id) ? b.screenshot_id : null;
    if (shot && !(await db.one(`SELECT 1 FROM attachments WHERE id = $1 AND owner_id = $2`, [shot, req.auth.id]))) throw badRequest("screenshot not found", "invalid_screenshot");
    const log = Array.isArray(b.log) ? b.log.filter((x: unknown) => typeof x === "string").slice(-200).join("\n") : typeof b.log === "string" ? b.log : "";
    const id = uuid();
    await db.query(
      `INSERT INTO bug_reports (id, user_id, description, app_version, platform, os_version, device, log, screenshot_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [id, req.auth.id, description, s(b.app_version, "app_version", 40), s(b.platform, "platform", 20), s(b.os_version, "os_version", 120), s(b.device, "device", 120), log.slice(0, 20_000), shot],
    );
    reply.code(201);
    return { id, ok: true as const };
  });
}
