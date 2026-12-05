/**
 * Writes the OpenAPI document to apps/api/openapi.json (or the path given as argv[2])
 * without opening a port. Uses an in-memory database.
 */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadConfig, setConfig } from "../src/config.js";
import { createServer } from "../src/app.js";

const out = resolve(process.argv[2] ?? "openapi.json");
const cfg = setConfig(loadConfig({ NODE_ENV: "test", PGLITE_DIR: "memory://", LOG_LEVEL: "silent" }));
const app = await createServer(cfg);
await app.ready();
const res = await app.inject({ url: "/docs/openapi.json" });
writeFileSync(out, JSON.stringify(res.json(), null, 2) + "\n");
await app.close();
process.stdout.write(`Wrote ${out}\n`);
