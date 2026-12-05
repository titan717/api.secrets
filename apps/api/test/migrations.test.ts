import { describe, expect, it } from "vitest";
import { initDb } from "../src/db/index.js";
import { loadMigrations, migrate, MigrationError } from "../src/db/migrations.js";

describe("migrations", () => {
  it("apply in order once, record checksums, and refuse edited files", async () => {
    const db = await initDb({ databaseUrl: null, pgliteDir: "memory://", pgPoolMax: 1 });
    const all = loadMigrations();
    expect(all.map((m) => m.id)).toEqual([...all.map((m) => m.id)].sort());
    expect(all[0].id).toBe("001_init");
    const applied = await migrate(db, () => {});
    expect(applied.length).toBe(all.length);
    expect(await migrate(db, () => {})).toEqual([]);
    const rows = await db.query(`SELECT id, checksum FROM schema_migrations ORDER BY id`);
    expect(rows.every((r: any) => /^[0-9a-f]{64}$/.test(r.checksum))).toBe(true);
    const edited = all.map((m, i) => (i === 0 ? { ...m, checksum: "0".repeat(64) } : m));
    await expect(migrate(db, () => {}, edited)).rejects.toBeInstanceOf(MigrationError);
    // Tables the auth module depends on exist.
    for (const t of ["refresh_tokens", "audit_log", "auth_tokens", "sessions"]) {
      expect((await db.query(`SELECT to_regclass($1) AS r`, [t]))[0].r).toBe(t);
    }
    await db.close();
  });
});
