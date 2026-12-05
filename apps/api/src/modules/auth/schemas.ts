/** zod schemas for auth v2 (request validation + OpenAPI + response serialisation). */
import { z } from "zod";
import { EMAIL_MAX, PASSWORD_MAX, PASSWORD_MIN, USERNAME_PATTERN, normalizeUsername } from "@secrets/shared";

const USERNAME_RE = new RegExp(USERNAME_PATTERN);

export const Username = z
  .string({ error: "Choose a username." })
  .max(64, { error: "Usernames are 3 to 24 characters." })
  .transform((s) => normalizeUsername(s))
  .refine((s) => USERNAME_RE.test(s), {
    error: "Usernames are 3 to 24 characters: lowercase letters, numbers, dots or underscores, starting and ending with a letter or number.",
  });

export const Email = z
  .string({ error: "Enter your email address." })
  .trim()
  .toLowerCase()
  .max(EMAIL_MAX, { error: "That email address is too long." })
  .pipe(z.email({ error: "That email address doesn't look right." }));

export const NewPassword = z
  .string({ error: "Choose a password." })
  .min(PASSWORD_MIN, { error: `Use at least ${PASSWORD_MIN} characters for your password.` })
  .max(PASSWORD_MAX, { error: `Passwords can be at most ${PASSWORD_MAX} characters.` });

/** Any password string for sign-in checks (no strength rules; length capped to bound hashing cost). */
const AnyPassword = z.string({ error: "Enter your password." }).min(1, { error: "Enter your password." }).max(1024);
const Token = z.string({ error: "The link is missing its token." }).min(16).max(256);

export const SignupBody = z.object({ username: Username, email: Email, password: NewPassword });

export const LoginBody = z
  .object({
    identifier: z.string().trim().min(1).max(254).optional(),
    /** v1 clients sent `username`; accepted as an alias for identifier. */
    username: z.string().trim().min(1).max(254).optional(),
    password: AnyPassword,
  })
  .refine((b) => !!(b.identifier ?? b.username), { error: "Enter your username or email.", path: ["identifier"] })
  .transform((b) => ({ identifier: (b.identifier ?? b.username)!.toLowerCase(), password: b.password }));

export const VerifyBody = z.object({ token: Token });
export const ResendBody = z.object({ email: Email.optional() }).default({});
export const ForgotBody = z.object({ email: Email });
export const ResetBody = z.object({ token: Token, password: NewPassword });
export const ChangePasswordBody = z.object({ current_password: AnyPassword, new_password: NewPassword });
export const SessionParams = z.object({ id: z.string().min(1).max(64) });
export const UsernameParams = z.object({ name: z.string().max(64) });

export const ErrorBody = z.object({ error: z.string(), message: z.string() }).meta({ id: "Error" });

export const OnboardingSchema = z
  .object({
    step: z.string(),
    done: z.array(z.string()),
    skipped: z.array(z.string()),
    completed_at: z.string().nullable(),
    hints_seen: z.array(z.string()),
  })
  .meta({ id: "Onboarding" });

export const UserSchema = z
  .object({
    id: z.string(),
    username: z.string(),
    display_name: z.string(),
    about: z.string(),
    avatar_url: z.string().nullable(),
    accent: z.string().nullable(),
    status: z.string().nullable().optional(),
    profile_visibility: z.enum(["public", "contacts", "private"]).optional(),
    email: z.string().nullable().optional(),
    email_verified: z.boolean().optional(),
    onboarding: OnboardingSchema.optional(),
    created_at: z.string(),
  })
  .meta({ id: "User" });

export const AuthResultSchema = z
  .object({
    access_token: z.string(),
    token_type: z.literal("Bearer"),
    expires_in: z.number().int(),
    user: UserSchema,
    session_id: z.string(),
  })
  .meta({ id: "AuthResult" });

export const VerifyResultSchema = AuthResultSchema.extend({ ok: z.literal(true) }).meta({ id: "VerifyResult" });

export const DeviceSessionSchema = z
  .object({
    id: z.string(),
    label: z.string(),
    user_agent: z.string().nullable(),
    ip: z.string().nullable(),
    created_at: z.string(),
    last_seen_at: z.string(),
    current: z.boolean(),
  })
  .meta({ id: "DeviceSession" });

export const Ok = z.object({ ok: z.literal(true) });
export const SignupAccepted = z.object({ ok: z.literal(true), next: z.literal("verify_email") });
export const UsernameCheck = z.object({ available: z.boolean(), reason: z.enum(["taken", "reserved", "invalid"]).optional() });
export const NoContent = z.null().describe("No content");

/** Standard error responses for docs. */
export const errors = (...codes: (400 | 401 | 403 | 404 | 409 | 429)[]) => Object.fromEntries(codes.map((c) => [c, ErrorBody]));
