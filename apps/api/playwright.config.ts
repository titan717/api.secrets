import { defineConfig } from "@playwright/test";

const PORT = Number(process.env.E2E_PORT ?? 8197);

export default defineConfig({
  testDir: "e2e",
  timeout: 30_000,
  workers: 1,
  reporter: [["list"]],
  use: { baseURL: `http://127.0.0.1:${PORT}`, extraHTTPHeaders: { origin: "http://localhost:5173" } },
  webServer: {
    command: "npx tsx src/index.ts",
    url: `http://127.0.0.1:${PORT}/health`,
    reuseExistingServer: false,
    timeout: 60_000,
    env: { NODE_ENV: "development", PORT: String(PORT), HOST: "127.0.0.1", PGLITE_DIR: "memory://", LOG_LEVEL: "warn", MAILER: "console" },
  },
});
