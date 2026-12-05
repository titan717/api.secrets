/**
 * Versioned SQL migrations. Files live in apps/api/migrations as NNN_name.sql and run
 * once each, in filename order, inside one transaction at boot. Applied migrations are
 * recorded with a sha256 checksum; editing an applied file stops the boot with a clear
 * error (add a new file instead). Forward-only by design.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "./index.js";

export interface Migration {
  id: string;
  sql: string;
  checksum: string;
}

const sha256 = (s: string) => createHash("sha256").update(s.replace(/\r\n/g, "\n")).digest("hex");

/** Find the migrations folder from src (tsx, vitest) or dist (bundled build). */
export function migrationsDir(): string {
  if (process.env.MIGRATIONS_DIR) return path.resolve(process.env.MIGRATIONS_DIR);
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [path.resolve(here, "../../migrations"), path.resolve(here, "../migrations"), path.resolve(process.cwd(), "migrations")];
  const found = candidates.find((p) => fs.existsSync(path.join(p, "001_init.sql")));
  if (!found) throw new Error(`migrations folder not found (looked in ${candidates.join(", ")}). Set MIGRATIONS_DIR.`);
  return found;
}

export function loadMigrations(dir = migrationsDir()): Migration[] {
  return fs
    .readdirSync(dir)
    .filter((f) => /^\d{3,}_[a-z0-9_]+\.sql$/.test(f))
    .sort()
    .map((f) => {
      const sql = fs.readFileSync(path.join(dir, f), "utf8");
      return { id: f.replace(/\.sql$/, ""), sql, checksum: sha256(sql) };
    });
}

export class MigrationError extends Error {}

export async function migrate(db: Db, log: (m: string) => void, migrations = loadMigrations()): Promise<string[]> {
  await db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  await db.exec(`ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum text`);
  const applied: string[] = [];
  await db.tx(async (q) => {
    // Serialise concurrent boots on shared Postgres (lock released at COMMIT).
    if (db.kind === "postgres") await q.query("SELECT pg_advisory_xact_lock(717001)");
    const rows = await q.query<{ id: string; checksum: string | null }>("SELECT id, checksum FROM schema_migrations");
    const done = new Map(rows.map((r) => [r.id, r.checksum]));
    for (const m of migrations) {
      if (done.has(m.id)) {
        const sum = done.get(m.id);
        if (sum === null) await q.query("UPDATE schema_migrations SET checksum = $1 WHERE id = $2", [m.checksum, m.id]);
        else if (sum !== m.checksum)
          throw new MigrationError(`migration ${m.id} was edited after it was applied (checksum mismatch). Revert the file and add a new migration.`);
        continue;
      }
      await q.exec(m.sql);
      await q.query("INSERT INTO schema_migrations (id, checksum) VALUES ($1, $2)", [m.id, m.checksum]);
      applied.push(m.id);
      log(`migration applied: ${m.id}`);
    }
  });
  return applied;
}
