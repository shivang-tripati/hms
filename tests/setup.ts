/**
 * Global Vitest setup.
 *
 * Runs BEFORE any test module is imported, so environment variables are in
 * place before anything constructs a Prisma client.
 *
 * - Loads .env.test (test-only config; never .env production values).
 * - Exports TEST_DATABASE_URL as DATABASE_URL so modules that import the
 *   application singleton (src/lib/db.ts) connect to the disposable test DB.
 */

import { config as loadEnv } from "dotenv";
import path from "node:path";
import { afterAll } from "vitest";
import { assertTestDatabaseUrl } from "./helpers/db-guard";

loadEnv({ path: path.resolve(__dirname, "..", ".env.test"), override: false });

if (!process.env.TEST_DATABASE_URL) {
  throw new Error(
    "FATAL: TEST_DATABASE_URL is not set. Add it to .env.test. " +
      "Tests must never fall back to the application DATABASE_URL.",
  );
}

// Fail closed before anything else runs.
const parsed = assertTestDatabaseUrl(process.env.TEST_DATABASE_URL, "TEST_DATABASE_URL");

// Modules importing the app singleton (src/lib/db.ts) must hit the test DB.
// Set AFTER validation; do not override if a test already pinned it.
process.env.DATABASE_URL = parsed.url;

console.log(
  `[setup] Tests target disposable DB "${parsed.database}" @ ${parsed.host}:${parsed.port}`,
);

// src/lib/db.ts builds its pool with allowExitOnIdle:false, which keeps the
// process (and therefore CI) alive forever. Close it when the file finishes.
// Test-side only: production code is untouched.
afterAll(async () => {
  try {
    const { prisma } = await import("@/lib/db");
    await prisma.$disconnect();
  } catch {
    // App singleton never loaded in this file — nothing to close.
  }
});
