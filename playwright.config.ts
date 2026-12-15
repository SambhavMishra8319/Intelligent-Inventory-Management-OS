import { defineConfig } from "@playwright/test";
import { loadEnvConfig } from "@next/env";

loadEnvConfig(process.cwd());

/**
 * End-to-end tests run against the production build (npm run build first) and the local Supabase stack.
 * E2E_PORT picks the port (default 3000). A server already listening there is reused only with E2E_REUSE_SERVER=1,
 * so the suite never runs silently against `next dev` (no service worker, different code paths).
 */
const PORT = Number(process.env.E2E_PORT ?? 3000);
const BASE = `http://localhost:${PORT}`;

export default defineConfig({
  testDir: "tests/e2e",
  workers: 1,
  fullyParallel: false,
  timeout: 300_000,
  expect: { timeout: 20_000 },
  retries: 0,
  reporter: [["list"]],
  use: { baseURL: BASE, trace: "retain-on-failure", actionTimeout: 20_000, navigationTimeout: 30_000 },
  webServer: { command: `npx next start -p ${PORT}`, url: BASE, reuseExistingServer: process.env.E2E_REUSE_SERVER === "1", timeout: 120_000 },
});
