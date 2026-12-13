import { defineConfig } from "vitest/config";
import { loadEnv } from "vite";
import path from "node:path";

export default defineConfig({
  resolve: { alias: { "@": path.resolve(__dirname, "src") } },
  test: {
    projects: [
      {
        extends: true,
        test: { name: "unit", include: ["tests/unit/**/*.test.ts"], environment: "node", setupFiles: ["tests/unit/setup.ts"] },
      },
      {
        extends: true,
        test: {
          name: "db", include: ["tests/db/**/*.test.ts"], environment: "node",
          testTimeout: 60000, hookTimeout: 120000, fileParallelism: false,
          env: loadEnv("test", process.cwd(), ""),
        },
      },
    ],
  },
});
