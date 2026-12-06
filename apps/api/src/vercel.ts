/**
 * Vercel entry. One Fastify app per function instance, booted on the first request:
 * database, migrations, seed and Supabase setup run once, then every request is handed to
 * Fastify's own server. Realtime runs through Supabase (modules/realtime/cloud.ts).
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { FastifyInstance } from "fastify";
import { config, productionProblems } from "./config.js";
import { initDb, db } from "./db/index.js";
import { lockTablesForSupabase, migrate } from "./db/migrations.js";
import { sbEnsureBucket, supabaseOn } from "./lib/supabase.js";
import { seed } from "./db/seed.js";
import { buildApp } from "./app.js";

let booting: Promise<FastifyInstance> | null = null;

async function boot(): Promise<FastifyInstance> {
  const problems = productionProblems();
  if (problems.length) throw new Error("Refusing to start in production:\n - " + problems.join("\n - "));
  const app = await buildApp();
  const log = app.log;
  await initDb();
  log.info(`database: ${db.kind}`);
  await migrate(db, (m) => log.info(m));
  await seed((m) => log.info(m));
  if (supabaseOn()) {
    await lockTablesForSupabase(db, (m) => log.info(m));
    await sbEnsureBucket((m) => log.info(m)).catch((e) => log.warn(`supabase: storage bucket check failed (${e?.message ?? e})`));
  }
  await app.ready();
  log.info(`ready on vercel (supabase ${supabaseOn() ? "on" : "off"}, ${config.corsOrigin.join(",")})`);
  return app;
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  let app: FastifyInstance;
  try {
    app = await (booting ??= boot());
  } catch (e: any) {
    booting = null; // try again on the next request
    console.error("boot failed", e);
    res.statusCode = 503;
    res.setHeader("content-type", "application/json");
    res.setHeader("access-control-allow-origin", "*");
    res.end(JSON.stringify({ error: "starting", message: "The server is starting up or misconfigured. Try again in a moment." }));
    return;
  }
  app.server.emit("request", req, res);
}
