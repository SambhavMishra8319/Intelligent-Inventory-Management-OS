import { defineConfig } from "@playwright/test";
import { loadEnvConfig } from "@next/env";

loadEnvConfig(process.cwd());

/** The app-update test starts, stops and rebuilds the server itself, so it has no webServer. Run alone. */
export default defineConfig({
  testDir: "tests/e2e-update",
  workers: 1,
  timeout: 900_000,
  expect: { timeout: 20_000 },
  reporter: [["list"]],
  use: { baseURL: `http://localhost:${process.env.E2E_PORT ?? 3000}`, actionTimeout: 20_000, navigationTimeout: 30_000 },
});
