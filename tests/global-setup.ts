/**
 * Vitest globalSetup — runs ONCE before the whole test suite.
 *
 * Guarantees every run starts from an identical database: schema freshly
 * applied and fixtures freshly seeded. Without this, results depend on a
 * previous run's leftovers (accumulated ledgers, stale journals, ...), which
 * silently breaks invariants like SystemAccountManager.validateSystemAccounts.
 *
 * Everything here targets the DISPOSABLE test database only; the URL is
 * validated by tests/helpers/db-guard before any destructive step.
 */

import { execFileSync } from "node:child_process";
import path from "node:path";
import { config as loadEnv } from "dotenv";
import { assertSafeForDestructiveOps } from "./helpers/db-guard";
import { reset } from "../scripts/test-db";

const ROOT = path.resolve(__dirname, "..");

export async function setup(): Promise<void> {
  loadEnv({ path: path.resolve(ROOT, ".env.test"), override: false });

  // Fail closed before touching anything.
  const url = assertSafeForDestructiveOps(process.env.TEST_DATABASE_URL!).url;

  console.log("[global-setup] recreating disposable test database...");
  await reset();

  console.log("[global-setup] applying Prisma migrations...");
  // shell:true so "npx" resolves on Windows (npx.cmd) as well as Linux CI.
  execFileSync("npx", ["prisma", "migrate", "deploy"], {
    cwd: ROOT,
    stdio: "inherit",
    shell: true,
    env: { ...process.env, DATABASE_URL: url },
  });

  console.log("[global-setup] seeding deterministic fixtures...");
  // Seed in a CHILD process on purpose: the seeder imports src/lib/system-accounts,
  // which builds a winston DailyRotateFile transport. In this process that would
  // keep file handles (and therefore Vitest's main process) alive forever.
  // shell:true so "npx" resolves on Windows (npx.cmd) as well as Linux CI.
  execFileSync("npx", ["tsx", "scripts/seed-test.ts"], {
    cwd: ROOT,
    stdio: "inherit",
    shell: true,
    env: { ...process.env, DATABASE_URL: url },
  });

  console.log("[global-setup] test database ready\n");
}