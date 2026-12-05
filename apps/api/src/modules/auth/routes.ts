/** Auth contract v2 routes. See packages/shared/src/auth.ts for the contract. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { REFRESH_COOKIE, RESET_TOKEN_TTL_S, VERIFY_TOKEN_TTL_S, isReservedUsername, USERNAME_PATTERN, normalizeUsername } from "@secrets/shared";
import { config } from "../../config.js";
import { db } from "../../db/index.js";
import { HttpError, badRequest, conflict, notFound, unauthorized, uuid } from "../../lib/http.js";
import { audit } from "../../lib/audit.js";
import { hit, check, record, reset, rules } from "../../lib/rate.js";
import { sendLater } from "../mail/mailer.js";
import * as mail from "../mail/templates.js";
import { joinDefaultDocks } from "../docks/service.js";
import { welcomeDm } from "../../db/seed.js";
import { hashPassword, verifyPassword, isLegacyHash } from "./passwords.js";
import { signService } from "./jwt.js";
import { issueToken, consumeToken, retireTokens } from "./tokens.js";
import {
  assertOrigin,
  authResult,
  bearer,
  clearRefreshCookie,
  createSession,
  listSessions,
  requireUser,
  revokeSessions,
  rotateRefresh,
  sessionOfRefresh,
  setRefreshCookie,
  verifyToken,
} from "./service.js";
import * as S from "./schemas.js";

const WRONG_CREDENTIALS = "Wrong username, email or password.";
const USERNAME_RE = new RegExp(USERNAME_PATTERN);

const link = (path: string, token?: string) => `${config.appUrl}${path}${token ? `?token=${encodeURIComponent(token)}` : ""}`;

/** Postgres unique violation, with the constraint name when the driver gives one. */
function uniqueViolation(e: unknown): string | null {
  const err = e as { code?: string; constraint?: string; message?: string };
  if (err?.code === "23505" || /unique|duplicate/i.test(err?.message ?? "")) return `${err.constraint ?? ""} ${err.message ?? ""}`;
  return null;
}

async function sendVerify(req: FastifyRequest, userId: string, email: string, username: string) {
  const t = await issueToken(userId, "verify", VERIFY_TOKEN_TTL_S);
  sendLater(mail.verifyEmail(email, username, link("/verify", t)), req.log);
}

export async function authRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  const tags = ["auth"];

  // ---- signup ---------------------------------------------------------------
  app.post(
    "/v1/auth/signup",
    {
      schema: {
        tags,
        summary: "Create an account. Enumeration-safe: 202 whether or not the email is already registered.",
        body: S.SignupBody,
        response: { 202: S.SignupAccepted, ...S.errors(400, 409, 429) },
      },
    },
    async (req, reply) => {
      const { username, email, password } = req.body;
      await hit(rules.signupIp, req.ip);
      await hit(rules.signupEmail, email);
      if (isReservedUsername(username)) throw badRequest("That username is reserved. Try another.", "username_reserved");
      if (await db.one(`SELECT 1 FROM users WHERE username = $1`, [username])) throw conflict("That username is taken. Try another.", "username_taken");

      const existing = await db.one<{ id: string; username: string }>(
        `SELECT id, username FROM users WHERE lower(email) = $1 AND deleted_at IS NULL`,
        [email],
      );
      // Hash in both branches so timing doesn't reveal which one ran.
      const hash = await hashPassword(password);
      if (existing) {
        sendLater(mail.signupAttemptExisting(email, existing.username, link("/login"), link("/forgot")), req.log);
        await audit("signup_existing_email", req, { userId: existing.id });
        return reply.code(202).send({ ok: true, next: "verify_email" });
      }

      const id = uuid();
      try {
        await db.query(`INSERT INTO users (id, username, password_hash, display_name, email) VALUES ($1, $2, $3, $4, $5)`, [id, username, hash, username, email]);
      } catch (e) {
        const u = uniqueViolation(e);
        if (!u) throw e;
        if (/email/i.test(u)) return reply.code(202).send({ ok: true, next: "verify_email" });
        throw conflict("That username is taken. Try another.", "username_taken");
      }
      await joinDefaultDocks(id).catch((err) => req.log.warn({ err }, "auto-join failed"));
      await welcomeDm(id, username).catch((err) => req.log.warn({ err }, "welcome dm failed"));
      await sendVerify(req, id, email, username);
      await audit("signup", req, { userId: id });
      return reply.code(202).send({ ok: true, next: "verify_email" });
    },
  );

  // ---- login ------------------------------------------------------------------
  app.post(
    "/v1/auth/login",
    {
      schema: {
        tags,
        summary: "Sign in with username or email. Sets the refresh cookie.",
        body: S.LoginBody,
        response: { 200: S.AuthResultSchema, ...S.errors(400, 401, 429) },
      },
    },
    async (req, reply) => {
      const { identifier, password } = req.body;
      await hit(rules.loginIp, req.ip);
      // "@ava" is a handle, "ava@x.io" is an email.
      const byEmail = /^[^@]+@/.test(identifier);
      const u = await db.one<{ id: string; password_hash: string; is_bot: boolean; deleted_at: Date | null }>(
        byEmail
          ? `SELECT id, password_hash, is_bot, deleted_at FROM users WHERE lower(email) = $1 AND deleted_at IS NULL`
          : `SELECT id, password_hash, is_bot, deleted_at FROM users WHERE username = $1`,
        [byEmail ? identifier : normalizeUsername(identifier)],
      );
      const account = u && !u.is_bot && !u.deleted_at ? u : null;
      // One counter per real account (shared by its username and email), else per identifier.
      const acctKey = account ? account.id : `x:${identifier}`;
      await check(rules.loginAccount, acctKey);

      const ok = await verifyPassword(password, account?.password_hash ?? null);
      if (!account || !ok) {
        await record(rules.loginAccount, acctKey);
        await audit("login_fail", req, { userId: account?.id ?? null, meta: { by: byEmail ? "email" : "username" } });
        throw unauthorized(WRONG_CREDENTIALS, "invalid_credentials");
      }
      await reset(rules.loginAccount, acctKey);
      if (isLegacyHash(account.password_hash)) {
        await db.query(`UPDATE users SET password_hash = $1 WHERE id = $2`, [await hashPassword(password), account.id]);
      }
      const s = await createSession(account.id, req);
      setRefreshCookie(reply, s.refresh);
      await audit("login_ok", req, { userId: account.id, sessionId: s.sessionId });
      return authResult(account.id, s.sessionId);
    },
  );

  // ---- refresh ----------------------------------------------------------------
  app.post(
    "/v1/auth/refresh",
    {
      schema: {
        tags,
        summary: "Rotate the refresh cookie and get a new access token. Replaying a rotated token revokes the session.",
        response: { 200: S.AuthResultSchema, ...S.errors(401, 403, 429) },
      },
    },
    async (req, reply) => {
      assertOrigin(req);
      await hit(rules.refreshIp, req.ip);
      const raw = req.cookies[REFRESH_COOKIE];
      if (!raw) throw unauthorized("You're signed out. Sign in to continue.", "refresh_missing");
      const r = await rotateRefresh(raw, req);
      if (r.kind === "invalid") {
        clearRefreshCookie(reply);
        throw unauthorized("Your session ended. Sign in again.", "refresh_invalid");
      }
      if (r.kind === "reused") {
        clearRefreshCookie(reply);
        await audit("refresh_reuse", req, { userId: r.userId, sessionId: r.sessionId });
        throw unauthorized("This session was signed out for safety because an old sign-in token was used again. Sign in again.", "refresh_reused");
      }
      if (r.kind === "rotated") setRefreshCookie(reply, r.refresh);
      return authResult(r.userId, r.sessionId);
    },
  );

  // ---- logout -----------------------------------------------------------------
  app.post(
    "/v1/auth/logout",
    { schema: { tags, summary: "Sign out this device: revokes the session and clears the cookie.", response: { 204: S.NoContent, ...S.errors(403) } } },
    async (req, reply) => {
      assertOrigin(req);
      const raw = req.cookies[REFRESH_COOKIE];
      let target: { sessionId: string; userId: string } | null = raw ? await sessionOfRefresh(raw) : null;
      if (!target) {
        const t = bearer(req);
        if (t) {
          const u = await verifyToken(t).catch(() => null);
          if (u && !u.svc) target = { sessionId: u.device_id, userId: u.id };
        }
      }
      if (target) {
        await revokeSessions(target.userId, { only: target.sessionId, reason: "logout" });
        await audit("logout", req, { userId: target.userId, sessionId: target.sessionId });
      }
      clearRefreshCookie(reply);
      return reply.code(204).send(null);
    },
  );

  // ---- device sessions ----------------------------------------------------------
  app.get(
    "/v1/auth/sessions",
    {
      preHandler: requireUser,
      schema: { tags, summary: "Signed-in devices. The current one is flagged.", response: { 200: z.object({ sessions: z.array(S.DeviceSessionSchema) }), ...S.errors(401) } },
    },
    async (req) => ({ sessions: await listSessions(req.auth.id, req.auth.device_id) }),
  );

  app.delete(
    "/v1/auth/sessions/:id",
    {
      preHandler: requireUser,
      schema: { tags, summary: "Sign out one device.", params: S.SessionParams, response: { 204: S.NoContent, ...S.errors(401, 404) } },
    },
    async (req, reply) => {
      const revoked = await revokeSessions(req.auth.id, { only: req.params.id, reason: "revoked_by_user" });
      if (!revoked.length) throw notFound("That device is not signed in.");
      await audit("session_revoke", req, { userId: req.auth.id, sessionId: req.params.id, meta: { by: req.auth.device_id } });
      if (req.params.id === req.auth.device_id) clearRefreshCookie(reply);
      return reply.code(204).send(null);
    },
  );

  app.post(
    "/v1/auth/sessions/revoke-others",
    {
      preHandler: requireUser,
      schema: { tags, summary: "Sign out every other device.", response: { 200: z.object({ revoked: z.number().int() }), ...S.errors(401) } },
    },
    async (req) => {
      const revoked = await revokeSessions(req.auth.id, { except: req.auth.device_id, reason: "revoked_others" });
      await audit("sessions_revoke_others", req, { userId: req.auth.id, sessionId: req.auth.device_id, meta: { count: revoked.length } });
      return { revoked: revoked.length };
    },
  );

  // ---- username check -------------------------------------------------------------
  app.get(
    "/v1/auth/username/:name",
    { schema: { tags, summary: "Live username availability.", params: S.UsernameParams, response: { 200: S.UsernameCheck, ...S.errors(429) } } },
    async (req) => {
      await hit(rules.usernameIp, req.ip);
      const u = normalizeUsername(req.params.name);
      if (!USERNAME_RE.test(u)) return { available: false, reason: "invalid" as const };
      if (isReservedUsername(u)) return { available: false, reason: "reserved" as const };
      const row = await db.one(`SELECT 1 FROM users WHERE username = $1`, [u]);
      return row ? { available: false, reason: "taken" as const } : { available: true };
    },
  );

  // ---- email verification -----------------------------------------------------------
  app.post(
    "/v1/auth/verify",
    {
      schema: {
        tags,
        summary: "Confirm an email with the token from the link. Signs the person in on this device.",
        body: S.VerifyBody,
        response: { 200: S.VerifyResultSchema, ...S.errors(400, 429) },
      },
    },
    async (req, reply) => {
      await hit(rules.verifyIp, req.ip);
      const userId = await consumeToken(req.body.token, "verify");
      const u = await db.one<{ deleted_at: Date | null }>(`SELECT deleted_at FROM users WHERE id = $1`, [userId]);
      if (!u || u.deleted_at) throw new HttpError(400, "invalid_token", "This confirmation link has expired or was already used. Ask for a new one.");
      await db.query(`UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1`, [userId]);
      const s = await createSession(userId, req);
      setRefreshCookie(reply, s.refresh);
      await audit("email_verified", req, { userId, sessionId: s.sessionId });
      return { ok: true as const, ...(await authResult(userId, s.sessionId)) };
    },
  );

  app.post(
    "/v1/auth/verify/resend",
    {
      schema: {
        tags,
        summary: "Send the confirmation email again. Uses the Bearer session, or { email } when signed out. Always 202.",
        body: S.ResendBody,
        response: { 202: S.Ok, ...S.errors(400, 429) },
      },
    },
    async (req, reply) => {
      await hit(rules.resendIp, req.ip);
      let userId: string | null = null;
      const t = bearer(req);
      if (t) {
        const a = await verifyToken(t).catch(() => null);
        if (a && !a.svc) userId = a.id;
      }
      const email = req.body?.email ?? null;
      await hit(rules.resendSubject, userId ?? email ?? `ip:${req.ip}`);
      const row = userId
        ? await db.one<{ id: string; email: string | null; username: string; email_verified_at: Date | null }>(
            `SELECT id, email, username, email_verified_at FROM users WHERE id = $1 AND deleted_at IS NULL`,
            [userId],
          )
        : email
          ? await db.one<{ id: string; email: string | null; username: string; email_verified_at: Date | null }>(
              `SELECT id, email, username, email_verified_at FROM users WHERE lower(email) = $1 AND deleted_at IS NULL AND is_bot = false`,
              [email],
            )
          : null;
      if (row?.email && !row.email_verified_at) await sendVerify(req, row.id, row.email, row.username);
      return reply.code(202).send({ ok: true });
    },
  );

  // ---- passwords ------------------------------------------------------------------
  app.post(
    "/v1/auth/password/forgot",
    {
      schema: {
        tags,
        summary: "Email a reset link if the address has an account. Always 202.",
        body: S.ForgotBody,
        response: { 202: S.Ok, ...S.errors(400, 429) },
      },
    },
    async (req, reply) => {
      const { email } = req.body;
      await hit(rules.forgotIp, req.ip);
      await hit(rules.forgotEmail, email);
      const u = await db.one<{ id: string; username: string }>(
        `SELECT id, username FROM users WHERE lower(email) = $1 AND deleted_at IS NULL AND is_bot = false`,
        [email],
      );
      if (u) {
        const t = await issueToken(u.id, "reset", RESET_TOKEN_TTL_S);
        sendLater(mail.resetPassword(email, u.username, link("/reset", t)), req.log);
        await audit("password_reset_requested", req, { userId: u.id });
      }
      return reply.code(202).send({ ok: true });
    },
  );

  app.post(
    "/v1/auth/password/reset",
    {
      schema: {
        tags,
        summary: "Set a new password with the token from the reset link. Signs out every device.",
        body: S.ResetBody,
        response: { 200: S.Ok, ...S.errors(400, 429) },
      },
    },
    async (req, reply) => {
      await hit(rules.resetIp, req.ip);
      const userId = await consumeToken(req.body.token, "reset");
      const hash = await hashPassword(req.body.password);
      const u = await db.one<{ email: string | null; username: string }>(
        `UPDATE users SET password_hash = $1, password_changed_at = now(), email_verified_at = COALESCE(email_verified_at, now())
         WHERE id = $2 AND deleted_at IS NULL RETURNING email, username`,
        [hash, userId],
      );
      if (!u) throw new HttpError(400, "invalid_token", "This reset link has expired or was already used. Ask for a new one.");
      await retireTokens(userId, "reset");
      const revoked = await revokeSessions(userId, { reason: "password_reset" });
      await reset(rules.loginAccount, userId);
      await audit("password_reset", req, { userId, meta: { revoked: revoked.length } });
      if (u.email) sendLater(mail.passwordChanged(u.email, u.username, "reset", link("/forgot")), req.log);
      clearRefreshCookie(reply);
      return { ok: true as const };
    },
  );

  app.post(
    "/v1/auth/password/change",
    {
      preHandler: requireUser,
      schema: {
        tags,
        summary: "Change password while signed in. Signs out your other devices.",
        body: S.ChangePasswordBody,
        response: { 200: S.Ok, ...S.errors(400, 401, 429) },
      },
    },
    async (req) => {
      await hit(rules.passwordChange, req.auth.id);
      const cur = await db.one<{ password_hash: string; email: string | null; username: string }>(
        `SELECT password_hash, email, username FROM users WHERE id = $1`,
        [req.auth.id],
      );
      // 400, not 401: a wrong current password must not look like an expired session to the client.
      if (!cur || !(await verifyPassword(req.body.current_password, cur.password_hash)))
        throw badRequest("Your current password is not right.", "wrong_password");
      if (req.body.current_password === req.body.new_password) throw badRequest("Choose a password you haven't used here.", "same_password");
      await db.query(`UPDATE users SET password_hash = $1, password_changed_at = now() WHERE id = $2`, [await hashPassword(req.body.new_password), req.auth.id]);
      const revoked = await revokeSessions(req.auth.id, { except: req.auth.device_id, reason: "password_change" });
      await audit("password_change", req, { userId: req.auth.id, sessionId: req.auth.device_id, meta: { revoked: revoked.length } });
      if (cur.email) sendLater(mail.passwordChanged(cur.email, cur.username, "change", link("/forgot")), req.log);
      return { ok: true as const };
    },
  );

  // ---- service token (ai.secrets) -----------------------------------------------------
  app.post(
    "/v1/auth/service-token",
    {
      preHandler: requireUser,
      schema: {
        tags,
        summary: "Short-lived token for the local AI bridge (sent as x-secrets-token).",
        response: { 200: z.object({ token: z.string(), expires_in: z.number().int() }), ...S.errors(401, 403) },
      },
    },
    async (req) => ({ token: signService({ sub: req.auth.id, username: req.auth.username, did: req.auth.device_id }), expires_in: 600 }),
  );
}
