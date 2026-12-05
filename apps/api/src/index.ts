import { loadConfig, ConfigError } from "./config.js";
import { createServer } from "./app.js";

async function main() {
  let cfg;
  try {
    cfg = loadConfig(process.env);
  } catch (e) {
    if (e instanceof ConfigError) {
      process.stderr.write(`\nMercury API cannot start.\n${e.message}\n\nSee apps/api/.env.example for every variable.\n\n`);
      process.exit(78); // EX_CONFIG
    }
    throw e;
  }
  const app = await createServer(cfg);
  await app.listen({ port: cfg.port, host: cfg.host });

  let closing = false;
  const shutdown = async (sig: string) => {
    if (closing) return;
    closing = true;
    app.log.info(`${sig} received: draining connections`);
    const force = setTimeout(() => {
      app.log.error("shutdown took longer than 10s, exiting");
      process.exit(1);
    }, 10_000).unref();
    try {
      await app.close();
      clearTimeout(force);
      process.exit(0);
    } catch (err) {
      app.log.error({ err }, "shutdown failed");
      process.exit(1);
    }
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("unhandledRejection", (err) => app.log.error({ err }, "unhandled rejection"));
}

main().catch((err) => {
  process.stderr.write(`fatal: failed to start: ${(err as Error)?.stack ?? err}\n`);
  process.exit(1);
});
