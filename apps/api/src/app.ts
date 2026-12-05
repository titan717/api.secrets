import { randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import cors from "@fastify/cors";
import cookie from "@fastify/cookie";
import multipart from "@fastify/multipart";
import websocket from "@fastify/websocket";
import swagger from "@fastify/swagger";
import { z } from "zod";
import { serializerCompiler, validatorCompiler, jsonSchemaTransform, hasZodFastifySchemaValidationErrors } from "fastify-type-provider-zod";
import { config, setConfig, type Config } from "./config.js";
import { db, initDb, pingDb } from "./db/index.js";
import { migrate } from "./db/migrations.js";
import { seed } from "./db/seed.js";
import { HttpError } from "./lib/http.js";
import { initRedis, pingRedis, closeRedis } from "./lib/redis.js";
import { initBus, closeBus, redisStatus } from "./modules/realtime/bus.js";
import { initMailer, mailer } from "./modules/mail/mailer.js";
import { authRoutes } from "./modules/auth/routes.js";
import { devRoutes } from "./modules/dev/routes.js";
import { userRoutes } from "./modules/users/routes.js";
import { conversationRoutes } from "./modules/conversations/routes.js";
import { messageRoutes } from "./modules/messages/routes.js";
import { dockRoutes } from "./modules/docks/routes.js";
import { attachmentRoutes } from "./modules/attachments/routes.js";
import { realtimeRoutes, closeAllSockets } from "./modules/realtime/ws.js";
import { momentRoutes } from "./modules/moments/routes.js";
import { noteRoutes } from "./modules/notes/routes.js";
import { taskRoutes } from "./modules/tasks/routes.js";
import { vaultRoutes } from "./modules/vault/routes.js";
import { notificationRoutes } from "./modules/notifications/routes.js";

export const VERSION = "0.2.0";

/** Fields that never reach the logs, wherever they appear. */
export const REDACT_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  'req.headers["x-secrets-token"]',
  'res.headers["set-cookie"]',
  "headers.authorization",
  "headers.cookie",
  "*.password",
  "*.current_password",
  "*.new_password",
  "*.token",
  "*.access_token",
  "*.refresh_token",
  "body.password",
  "body.token",
];

/** Strip secrets that might ride in a query string (legacy ?token= on WS, vault downloads). */
export const scrubUrl = (url: string | undefined) => (url ?? "").replace(/([?&](?:token|access_token|sig)=)[^&]*/gi, "$1[redacted]");

export function loggerOptions(cfg: Config): FastifyServerOptions["logger"] {
  return {
    level: cfg.logLevel,
    redact: { paths: REDACT_PATHS, censor: "[redacted]" },
    serializers: {
      req: (req: { method: string; url: string; ip?: string; id?: string; headers?: Record<string, unknown> }) => ({
        id: req.id,
        method: req.method,
        url: scrubUrl(req.url),
        ip: req.ip,
        ua: typeof req.headers?.["user-agent"] === "string" ? (req.headers["user-agent"] as string).slice(0, 120) : undefined,
      }),
    },
  };
}

const FIELD_CODES: Record<string, string> = {
  username: "invalid_username",
  email: "invalid_email",
  password: "weak_password",
  new_password: "weak_password",
};

let shuttingDown = false;
export const markShuttingDown = () => void (shuttingDown = true);

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: loggerOptions(config),
    bodyLimit: 1024 * 1024,
    // Hop counts work at runtime (proxy-addr); the type omits number.
    trustProxy: config.trustProxy as boolean | string,
    genReqId: (req) => {
      const h = req.headers["x-request-id"];
      return typeof h === "string" && /^[\w.-]{8,64}$/.test(h) ? h : randomUUID();
    },
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  await app.register(swagger, {
    openapi: {
      openapi: "3.1.0",
      info: {
        title: "Mercury API",
        version: VERSION,
        description:
          "Backend for Mercury: direct messages, team docks and coding agents. Auth contract v2 (packages/shared/src/auth.ts). Messages are stored server-side and are not end-to-end encrypted.",
      },
      components: { securitySchemes: { bearer: { type: "http", scheme: "bearer", bearerFormat: "JWT" } } },
    },
    transform: jsonSchemaTransform,
  });

  await app.register(cookie);
  await app.register(cors, {
    origin: (origin, cb) => {
      if (!origin) return cb(null, true); // same-origin, curl, server-to-server
      const ok = config.corsOrigins.includes("*") || config.corsOrigins.includes(origin);
      cb(null, ok);
    },
    credentials: true,
    methods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["content-type", "authorization", "x-secrets-token", "x-request-id"],
    exposedHeaders: ["retry-after", "x-request-id"],
    maxAge: 600,
  });
  await app.register(multipart, { limits: { fileSize: config.maxUploadBytes, files: 1 } });
  await app.register(websocket, { options: { maxPayload: 256 * 1024 } });

  app.addHook("onSend", async (req, reply, payload) => {
    reply.header("x-request-id", req.id);
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "no-referrer");
    reply.header("x-frame-options", "DENY");
    if (req.url.startsWith("/v1/auth")) reply.header("cache-control", "no-store");
    return payload;
  });

  app.setErrorHandler((err: Error & { statusCode?: number; code?: string; validation?: unknown }, req, reply) => {
    if (err instanceof HttpError) {
      if (err.retryAfter) reply.header("retry-after", String(err.retryAfter));
      return reply.code(err.status).send({ error: err.error, message: err.message });
    }
    if (hasZodFastifySchemaValidationErrors(err)) {
      const first = err.validation[0];
      const field = (first?.instancePath ?? "").split("/").filter(Boolean)[0] ?? "";
      const code = FIELD_CODES[field] ?? "invalid_request";
      return reply.code(400).send({ error: code, message: first?.message ?? "Check the request and try again." });
    }
    if (err.code === "FST_ERR_CTP_BODY_TOO_LARGE" || err.statusCode === 413) return reply.code(413).send({ error: "too_large", message: "That request is too large." });
    if (err.code === "FST_ERR_CTP_INVALID_MEDIA_TYPE") return reply.code(415).send({ error: "unsupported_media_type", message: "Send JSON with content-type: application/json." });
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: "bad_request", message: err.message });
    req.log.error({ err }, "unhandled error");
    return reply.code(500).send({ error: "internal", message: "Something went wrong on our side. Try again in a moment." });
  });

  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: "not_found", message: "Route not found" }));

  // ---- probes ----------------------------------------------------------------
  app.get("/health", { schema: { hide: true } }, async () => ({ ok: true as const, db: db.kind, redis: redisStatus(), version: VERSION }));

  // Public UX flags for the client boot. Not an authorization source.
  const Flag = z.boolean();
  app.get(
    "/v1/config",
    {
      schema: {
        tags: ["meta"],
        summary: "Feature flags for the client. Public; for UX only.",
        response: {
          200: z.object({
            features: z.object({ calls: Flag, ai: Flag, docks: Flag, attachments: Flag, emailVerification: Flag, experimental: Flag }),
          }),
        },
      },
    },
    async (_req, reply) => {
      reply.header("cache-control", "public, max-age=60");
      return { features: config.features };
    },
  );

  app.get("/ready", { schema: { hide: true } }, async (_req, reply) => {
    const dbOk = await pingDb();
    const redisCheck = config.redisUrl ? { ok: await pingRedis() } : { ok: true, detail: "not configured (in-process fan-out)" };
    const mail = await mailer().ready();
    const ok = !shuttingDown && dbOk && redisCheck.ok && mail.ok;
    return reply.code(ok ? 200 : 503).send({
      ok,
      ...(shuttingDown ? { detail: "shutting down" } : {}),
      checks: { db: { ok: dbOk, detail: db.kind }, redis: redisCheck, mailer: mail },
    });
  });

  app.get("/docs/openapi.json", { schema: { hide: true } }, async () => app.swagger());

  await app.register(authRoutes);
  await app.register(devRoutes);
  await app.register(userRoutes);
  await app.register(conversationRoutes);
  await app.register(messageRoutes);
  await app.register(dockRoutes);
  await app.register(attachmentRoutes);
  await app.register(realtimeRoutes);
  await app.register(momentRoutes);
  await app.register(noteRoutes);
  await app.register(taskRoutes);
  await app.register(vaultRoutes);
  await app.register(notificationRoutes);

  return app;
}

/**
 * Boot everything in order: config, database + migrations, seed, Redis, fan-out bus,
 * mailer, HTTP app. Closing the app drains sockets and closes every connection.
 */
export async function createServer(cfg: Config): Promise<FastifyInstance> {
  setConfig(cfg);
  shuttingDown = false;
  await initDb(cfg);
  const app = await buildApp();
  const log = app.log;
  if (cfg.usingDevSecret) log.warn("JWT_SECRET is not set: using the development secret. Never do this in production.");
  log.info(`database: ${db.kind}${db.kind === "pglite" ? ` (${cfg.pgliteDir})` : ""}`);
  await migrate(db, (m) => log.info(m));
  await seed((m) => log.info(m));
  await initRedis(cfg.redisUrl, (m) => log.warn(m));
  await initBus({ info: (m) => log.info(m), warn: (m) => log.warn(m) });
  await initMailer(cfg, { info: (o, m) => log.info(o, m), warn: (o, m) => log.warn(o, m) });
  log.info(`mailer: ${cfg.mailer.kind}; cors: ${cfg.corsOrigins.join(", ") || "(none)"}`);

  app.addHook("preClose", async () => {
    markShuttingDown();
    closeAllSockets();
  });
  app.addHook("onClose", async () => {
    await closeBus();
    await closeRedis();
    await mailer()
      .close()
      .catch(() => {});
    await db.close().catch(() => {});
  });
  return app;
}
