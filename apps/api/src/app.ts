import fs from "node:fs";
import { supabaseOn } from "./lib/supabase.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cookieOnly } from "./modules/auth/service.js";
import { integrationRoutes, callRoutes } from "./modules/integrations/routes.js";
import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import websocket from "@fastify/websocket";
import { config, isProd } from "./config.js";
import { db } from "./db/index.js";
import { HttpError } from "./lib/http.js";
import { redisStatus } from "./modules/realtime/bus.js";
import { authRoutes } from "./modules/auth/routes.js";
import { userRoutes } from "./modules/users/routes.js";
import { conversationRoutes } from "./modules/conversations/routes.js";
import { messageRoutes } from "./modules/messages/routes.js";
import { dockRoutes } from "./modules/docks/routes.js";
import { attachmentRoutes } from "./modules/attachments/routes.js";
import { gifRoutes } from "./modules/gifs/routes.js";
import { realtimeRoutes, cloudRealtimeRoutes } from "./modules/realtime/ws.js";
import { flushBroadcasts, cloudRealtimeOn } from "./modules/realtime/cloud.js";
import { momentRoutes } from "./modules/moments/routes.js";
import { noteRoutes } from "./modules/notes/routes.js";
import { taskRoutes } from "./modules/tasks/routes.js";
import { vaultRoutes } from "./modules/vault/routes.js";
import { notificationRoutes } from "./modules/notifications/routes.js";
import { friendRoutes } from "./modules/friends/routes.js";
import { e2eRoutes } from "./modules/e2e/routes.js";
import { connectionRoutes } from "./modules/connections/routes.js";
import { metaRoutes } from "./modules/meta/routes.js";
import { aiRoutes } from "./modules/ai/routes.js";
import { nativeRoutes } from "./modules/native/routes.js";

function findWebDist(): string | null {
  if (process.env.VERCEL) return null;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    config.webDist,
    path.resolve(process.cwd(), "apps/web/dist"),
    path.resolve(process.cwd(), "../web/dist"),
    path.resolve(here, "../../web/dist"),
    path.resolve(here, "../../../apps/web/dist"),
  ].filter(Boolean) as string[];
  return candidates.find((p) => fs.existsSync(path.join(p, "index.html"))) ?? null;
}

const cookieOrigins = () =>
  new Set(
    [...(process.env.COOKIE_ORIGINS ?? "https://secretsgg.vercel.app").split(","), ...config.corsOrigin]
      .map((s) => s.trim().replace(/\/+$/, ""))
      .filter((s) => s && s !== "*"),
  );

function sameHost(origin: string, req: { headers: Record<string, unknown> }): boolean {
  try {
    const host = String(req.headers["x-forwarded-host"] ?? req.headers.host ?? "");
    return new URL(origin).host === host.split(",")[0].trim();
  } catch {
    return false;
  }
}

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: { level: config.logLevel },
    bodyLimit: 1024 * 1024,
    trustProxy: true,
  });

  await app.register(cors, {
    origin: config.corsOrigin.includes("*") ? true : config.corsOrigin,
    credentials: true,
    methods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["content-type", "authorization", "x-secrets-token", "x-provider-key", "x-github-token", "x-mx-csrf", "x-mx-session", "x-device-id"],
    exposedHeaders: ["x-run-id", "retry-after"],
  });
  await app.register(multipart, { limits: { fileSize: config.maxUploadBytes, files: 1 } });
  await app.register(websocket, { options: { maxPayload: 256 * 1024 } });

  // CSRF: a request authenticated only by the session cookie must prove it came from our own
  // scripts. Browsers won't let another site add a custom header without a CORS preflight, and
  // the Origin, when present, has to be one we serve.
  app.addHook("onRequest", async (req, reply) => {
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return;
    if (!cookieOnly(req)) return;
    const origin = req.headers.origin;
    const okOrigin = !origin || cookieOrigins().has(origin) || sameHost(origin, req);
    if (!okOrigin || req.headers["x-mx-csrf"] !== "1") {
      return reply.code(403).send({ error: "csrf", message: "This request didn't come from Mercury" });
    }
  });

  app.addHook("onSend", async (_req, reply, payload) => {
    // Serverless: frames published while handling this request must leave before the function freezes.
    await flushBroadcasts();
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "strict-origin-when-cross-origin");
    reply.header("x-frame-options", "DENY");
    reply.header("cross-origin-opener-policy", "same-origin");
    reply.header("permissions-policy", "camera=(), geolocation=(), microphone=(self)");
    if (isProd) reply.header("strict-transport-security", "max-age=31536000; includeSubDomains");
    return payload;
  });

  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof HttpError && (err as any).retryAfter) reply.header("retry-after", String((err as any).retryAfter));
    if (err instanceof HttpError) return reply.code(err.status).send({ error: err.error, message: err.message });
    if (err?.validation || err?.statusCode === 400) return reply.code(400).send({ error: "bad_request", message: err.message });
    if (err?.code === "FST_ERR_CTP_BODY_TOO_LARGE" || err?.statusCode === 413)
      return reply.code(413).send({ error: "too_large", message: "Request body is too large" });
    if (err?.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: err.code ?? "error", message: err.message });
    req.log.error({ err }, "unhandled error");
    return reply.code(500).send({ error: "internal", message: "Something went wrong" });
  });

  app.get("/health", async () => ({ ok: true as const, db: db.kind, redis: redisStatus(), auth: supabaseOn() ? "supabase" : "local", realtime: cloudRealtimeOn() ? "supabase" : "ws", host: process.env.VERCEL ? "vercel" : "server" }));

  // Web Vitals beacons from the app (LCP, INP, CLS, FCP, TTFB). Logged as one JSON line each so
  // Vercel log drains can chart them; nothing is stored and no user id is attached.
  app.post("/v1/vitals", { bodyLimit: 4096 }, async (req, reply) => {
    let body: any = req.body;
    if (typeof body === "string") {
      try { body = JSON.parse(body); } catch { body = null; }
    }
    const list = Array.isArray(body?.m) ? body.m.slice(0, 10) : [];
    for (const m of list) {
      if (typeof m?.n !== "string" || typeof m?.v !== "number") continue;
      console.info(JSON.stringify({ vital: m.n.slice(0, 8), value: Math.round(m.v * 1000) / 1000, rating: String(m.r ?? "").slice(0, 20), path: String(body.p ?? "").slice(0, 80) }));
    }
    return reply.code(204).send();
  });
  await app.register(authRoutes);
  await app.register(nativeRoutes);
  await app.register(userRoutes);
  await app.register(conversationRoutes);
  await app.register(messageRoutes);
  await app.register(dockRoutes);
  await app.register(attachmentRoutes);
  await app.register(gifRoutes);
  await app.register(realtimeRoutes);
  await app.register(cloudRealtimeRoutes);
  await app.register(momentRoutes);
  await app.register(noteRoutes);
  await app.register(taskRoutes);
  await app.register(vaultRoutes);
  await app.register(notificationRoutes);
  await app.register(friendRoutes);
  await app.register(e2eRoutes);
  await app.register(connectionRoutes);
  await app.register(metaRoutes);
  await app.register(aiRoutes);
  await app.register(integrationRoutes);
  await app.register(callRoutes);

  const webDist = findWebDist();
  if (webDist && config.serveWeb !== "0") {
    app.log.info(`serving web client from ${webDist}`);
    // Loaded lazily: serverless hosts never serve the web build and the plugin pulls ESM-only deps.
    const { default: fastifyStatic } = await import("@fastify/static");
    await app.register(fastifyStatic, { root: webDist, prefix: "/", wildcard: false, index: ["index.html"] });
    app.setNotFoundHandler((req, reply) => {
      const url = req.raw.url ?? "/";
      if (req.method !== "GET" || url.startsWith("/v1/") || url.startsWith("/ai/") || url === "/v1" || url.startsWith("/health"))
        return reply.code(404).send({ error: "not_found", message: "Route not found" });
      // Hashed assets: real 404 for missing files with an extension.
      if (/\.[a-z0-9]{1,8}(\?|$)/i.test(url) && !url.endsWith(".html")) return reply.code(404).send({ error: "not_found", message: "File not found" });
      return reply.header("cache-control", "no-cache").sendFile("index.html");
    });
  } else {
    app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: "not_found", message: "Route not found" }));
  }

  return app;
}
