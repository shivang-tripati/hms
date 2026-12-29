import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
    },
  },
  test: {
    environment: "node",
    globals: true,
    setupFiles: ["tests/setup.ts"],
    // Guarantees every run starts from the same schema + fixtures, so results
    // never depend on a previous run's leftovers. See tests/global-setup.ts.
    globalSetup: ["tests/global-setup.ts"],
    // DB-touching tests share one database: run files sequentially for isolation
    fileParallelism: false,
    include: ["tests/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 180_000,
    server: {
      deps: {
        // next-auth ships ESM that imports "next/server", which only resolves
        // under Next's own bundler. Inlining makes Vitest process it instead
        // of letting Node resolve it.
        inline: ["next-auth"],
      },
    },
  },
});