/**
 * Environment, validated once at boot. `loadConfig` throws ConfigError with every
 * problem listed so a misconfigured deploy fails fast with a readable message.
 */
import path from "node:path";
import { z } from "zod";
import { flagsFromEnv, type FeatureFlags } from "@secrets/shared";

export const DEV_JWT_SECRET = "mercury-dev-secret-change-me";
/** Secrets that must never be used in production (old and new dev defaults, the .env.example value). */
const KNOWN_WEAK_SECRETS = new Set([DEV_JWT_SECRET, "secrets-dev-secret-change-me", "change-me", "changeme", "secret"]);

const DEV_ORIGINS = ["http://localhost:5173", "http://127.0.0.1:5173", "http://localhost:4173", "http://127.0.0.1:4173"];

const bool = z
  .enum(["1", "0", "true", "false", "yes", "no", ""])
  .optional()
  .transform((v) => v === "1" || v === "true" || v === "yes");

const intIn = (min: number, max: number, def: number) =>
  z
    .string()
    .optional()
    .transform((v, ctx) => {
      if (v === undefined || v.trim() === "") return def;
      const n = Number(v);
      if (!Number.isInteger(n) || n < min || n > max) {
        ctx.addIssue({ code: "custom", message: `must be an integer from ${min} to ${max}` });
        return z.NEVER;
      }
      return n;
    });

const optionalStr = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() ? v.trim() : null));

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).optional().default("development"),
  PORT: intIn(1, 65535, 8080),
  HOST: z.string().optional().default("0.0.0.0"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).optional(),
  DATABASE_URL: optionalStr,
  PGLITE_DIR: optionalStr,
  PG_POOL_MAX: intIn(1, 100, 10),
  REDIS_URL: optionalStr,
  JWT_SECRET: optionalStr,
  CORS_ORIGIN: optionalStr,
  APP_URL: optionalStr,
  TRUST_PROXY: z.string().optional(),
  MAILER: z.enum(["resend", "smtp", "console", ""]).optional(),
  RESEND_API_KEY: optionalStr,
  SMTP_URL: optionalStr,
  MAIL_FROM: optionalStr,
  MAX_UPLOAD_BYTES: intIn(1024, 100 * 1024 * 1024, 8 * 1024 * 1024),
  REFRESH_REUSE_GRACE_S: intIn(0, 60, 10),
  DEV_OUTBOX: bool,
});

export type Env = z.input<typeof EnvSchema>;

export interface Config {
  env: "development" | "test" | "production";
  isProd: boolean;
  port: number;
  host: string;
  logLevel: string;
  databaseUrl: string | null;
  /** PGlite data dir, or "memory://" for an in-memory database. */
  pgliteDir: string;
  pgPoolMax: number;
  redisUrl: string | null;
  jwtSecret: string;
  usingDevSecret: boolean;
  /** Allowed browser origins. ["*"] only outside production. */
  corsOrigins: string[];
  /** Public URL of the Mercury app; links in emails point here. */
  appUrl: string;
  trustProxy: boolean | number | string;
  mailer: { kind: "resend" | "smtp" | "console"; resendKey: string | null; smtpUrl: string | null; from: string };
  maxUploadBytes: number;
  refreshReuseGraceS: number;
  /** Expose GET /v1/dev/outbox (console mailer outbox). Never in production. */
  devOutbox: boolean;
  /** UX feature flags from FEATURE_* variables, served at GET /v1/config. Never used for authorization. */
  features: FeatureFlags;
}

export class ConfigError extends Error {
  constructor(public problems: string[]) {
    super(`Invalid configuration:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "ConfigError";
  }
}

function parseTrustProxy(v: string | undefined): boolean | number | string {
  if (v === undefined || v === "") return true; // Render, Railway and Fly all sit behind one proxy hop
  if (v === "true") return true;
  if (v === "false") return false;
  if (/^\d+$/.test(v)) return Number(v);
  return v; // comma-separated list of trusted addresses / CIDRs
}

export function loadConfig(source: Record<string, string | undefined> = process.env): Config {
  const parsed = EnvSchema.safeParse(source);
  const problems: string[] = [];
  if (!parsed.success) {
    for (const i of parsed.error.issues) problems.push(`${i.path.join(".") || "env"}: ${i.message}`);
    throw new ConfigError(problems);
  }
  const e = parsed.data;
  const isProd = e.NODE_ENV === "production";

  const jwtSecret = e.JWT_SECRET ?? DEV_JWT_SECRET;
  if (isProd) {
    if (!e.JWT_SECRET) problems.push("JWT_SECRET is required in production (32+ random characters, shared with voice.secretsapi).");
    else if (KNOWN_WEAK_SECRETS.has(e.JWT_SECRET)) problems.push("JWT_SECRET is a development placeholder. Generate one: openssl rand -base64 48");
    else if (e.JWT_SECRET.length < 32) problems.push("JWT_SECRET must be at least 32 characters in production.");
  }

  let corsOrigins: string[];
  if (e.CORS_ORIGIN) {
    corsOrigins = e.CORS_ORIGIN.split(",").map((s) => s.trim().replace(/\/$/, "")).filter(Boolean);
  } else {
    corsOrigins = isProd ? [] : e.NODE_ENV === "test" ? ["http://app.test"] : DEV_ORIGINS;
  }
  if (isProd) {
    if (!corsOrigins.length) problems.push("CORS_ORIGIN is required in production: a comma-separated list of app origins, e.g. https://mercury.example.");
    if (corsOrigins.includes("*")) problems.push('CORS_ORIGIN="*" is refused in production. List the app origins instead.');
  }
  for (const o of corsOrigins) {
    if (o === "*") continue;
    try {
      const u = new URL(o);
      if (u.origin !== o) problems.push(`CORS_ORIGIN entry "${o}" must be a bare origin like https://app.example (no path).`);
    } catch {
      problems.push(`CORS_ORIGIN entry "${o}" is not a valid origin.`);
    }
  }

  let appUrl = e.APP_URL ?? (corsOrigins.find((o) => o !== "*") || "http://localhost:5173");
  appUrl = appUrl.replace(/\/$/, "");
  if (isProd && !e.APP_URL) problems.push("APP_URL is required in production (links in emails point to it).");
  if (e.APP_URL) {
    try {
      new URL(e.APP_URL);
    } catch {
      problems.push("APP_URL is not a valid URL.");
    }
  }

  let mailerKind: Config["mailer"]["kind"] = e.MAILER ? (e.MAILER as Config["mailer"]["kind"]) : e.RESEND_API_KEY ? "resend" : e.SMTP_URL ? "smtp" : "console";
  if (!e.MAILER && !e.RESEND_API_KEY && !e.SMTP_URL) mailerKind = "console";
  if (mailerKind === "resend" && !e.RESEND_API_KEY) problems.push("MAILER=resend needs RESEND_API_KEY.");
  if (mailerKind === "smtp" && !e.SMTP_URL) problems.push("MAILER=smtp needs SMTP_URL (smtp://user:pass@host:587).");
  if (isProd && mailerKind === "console") problems.push("Production needs a real mailer: set RESEND_API_KEY or SMTP_URL (verify and reset emails would be lost).");
  if (isProd && mailerKind !== "console" && !e.MAIL_FROM) problems.push('MAIL_FROM is required in production, e.g. "Mercury <hello@your-domain>".');

  if (isProd && e.DEV_OUTBOX) problems.push("DEV_OUTBOX cannot be enabled in production.");

  if (problems.length) throw new ConfigError(problems);

  return {
    env: e.NODE_ENV,
    isProd,
    port: e.PORT,
    host: e.HOST,
    logLevel: e.LOG_LEVEL ?? (e.NODE_ENV === "test" ? "silent" : "info"),
    databaseUrl: e.DATABASE_URL,
    pgliteDir: e.PGLITE_DIR ?? (e.NODE_ENV === "test" ? "memory://" : path.resolve(process.cwd(), "data/pglite")),
    pgPoolMax: e.PG_POOL_MAX,
    redisUrl: e.REDIS_URL,
    jwtSecret,
    usingDevSecret: jwtSecret === DEV_JWT_SECRET,
    corsOrigins,
    appUrl,
    trustProxy: parseTrustProxy(e.TRUST_PROXY),
    mailer: {
      kind: mailerKind,
      resendKey: e.RESEND_API_KEY,
      smtpUrl: e.SMTP_URL,
      from: e.MAIL_FROM ?? "Mercury <onboarding@resend.dev>",
    },
    maxUploadBytes: e.MAX_UPLOAD_BYTES,
    refreshReuseGraceS: e.REFRESH_REUSE_GRACE_S,
    devOutbox: !isProd && (e.DEV_OUTBOX || mailerKind === "console"),
    features: flagsFromEnv({ ...source, NODE_ENV: e.NODE_ENV }),
  };
}

/** Live config. Set by `setConfig` at boot (index.ts) or in tests. */
export let config: Config;

export function setConfig(c: Config): Config {
  config = c;
  return c;
}
