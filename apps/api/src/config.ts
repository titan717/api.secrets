import path from "node:path";

const env = process.env;

export const DEV_JWT_SECRET = "secrets-dev-secret-change-me";
export const isProd = env.NODE_ENV === "production";

/**
 * Postgres URL. DATABASE_URL wins; on Vercel with the Supabase integration, POSTGRES_URL is the
 * pooled (transaction mode) URL. `sslmode` is dropped from the string: node-postgres would read
 * "require" as full certificate verification, and the pool sets TLS itself (db/index.ts).
 */
function dbUrl(): string | null {
  const raw = (env.DATABASE_URL || env.POSTGRES_URL || "").trim();
  if (!raw) return null;
  try {
    const u = new URL(raw);
    const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname) || u.searchParams.get("sslmode") === "disable";
    for (const k of ["sslmode", "supa", "pgbouncer"]) u.searchParams.delete(k);
    if (local) u.searchParams.set("sslmode", "disable");
    return u.toString();
  } catch {
    return raw;
  }
}

export const config = {
  port: Number(env.PORT ?? 8080),
  host: env.HOST ?? "0.0.0.0",
  databaseUrl: dbUrl(),
  redisUrl: env.REDIS_URL?.trim() || null,
  jwtSecret: env.JWT_SECRET?.trim() || DEV_JWT_SECRET,
  /** Session lifetime in seconds (default 90 days). */
  jwtTtl: Number(env.JWT_TTL ?? 60 * 60 * 24 * 90),
  corsOrigin: (env.CORS_ORIGIN ?? "*")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  pgliteDir: env.PGLITE_DIR ?? path.resolve(process.cwd(), "data/pglite"),
  maxUploadBytes: 8 * 1024 * 1024,
  webDist: env.WEB_DIST ?? null,
  serveWeb: env.SERVE_WEB,
  logLevel: env.LOG_LEVEL ?? "info",
  /** Public URL of the web app, used in email links (e.g. https://mercury.example.com/#). */
  appUrl: (env.APP_URL ?? "http://localhost:5173/#").replace(/\/+$/, ""),
  /** Outgoing mail. RESEND_API_KEY wins; otherwise mail is logged (dev) or dropped. */
  mail: {
    resendKey: env.RESEND_API_KEY?.trim() || null,
    from: env.MAIL_FROM?.trim() || "Mercury <hello@mercury.local>",
  },
  /** Expose one-time tokens in responses for local testing. Never on in production. */
  exposeDevTokens: !isProd && env.EXPOSE_DEV_TOKENS !== "0",
  /** Lock an account for 15 minutes after this many wrong passwords in a row. */
  maxFailedLogins: Number(env.MAX_FAILED_LOGINS ?? 10),
  /** Supabase project. URL + service role key turn on Supabase Auth and Storage (see lib/supabase.ts). */
  supabase: {
    url: env.SUPABASE_URL?.trim().replace(/\/+$/, "") || null,
    serviceKey: env.SUPABASE_SERVICE_ROLE_KEY?.trim() || null,
    /** Public anon key, used for password checks. Falls back to the service key. */
    anonKey: env.SUPABASE_ANON_KEY?.trim() || null,
    /** Project JWT secret: lets supabase-js access tokens call the API directly. */
    jwtSecret: env.SUPABASE_JWT_SECRET?.trim() || null,
    bucket: env.SUPABASE_BUCKET?.trim() || "attachments",
  },
  ai: {
    /** Optional server-side keys. Users can always bring their own per request. */
    openrouterKey: env.OPENROUTER_API_KEY?.trim() || null,
    geminiKey: env.GEMINI_API_KEY?.trim() || null,
    openrouterBase: env.OPENROUTER_BASE_URL?.trim() || "https://openrouter.ai/api/v1",
    geminiBase: env.GEMINI_BASE_URL?.trim() || "https://generativelanguage.googleapis.com/v1beta/openai",
  },
};

/** Refuse to boot with unsafe production settings. Returns the list of problems. */
export function productionProblems(): string[] {
  if (!isProd) return [];
  const p: string[] = [];
  if (config.jwtSecret === DEV_JWT_SECRET || config.jwtSecret.length < 32) p.push("JWT_SECRET must be set to a random string of at least 32 characters");
  if (env.VERCEL && !config.databaseUrl) p.push("Set DATABASE_URL (or connect the Supabase integration) on Vercel; the embedded database can't persist there");
  if (!!env.SUPABASE_URL !== !!env.SUPABASE_SERVICE_ROLE_KEY) p.push("Set both SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY, or neither");
  return p;
}
