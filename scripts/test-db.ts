/**
 * Disposable test PostgreSQL lifecycle (cross-platform, no bash required).
 *
 *   npx tsx scripts/test-db.ts up       start (or create) the disposable container
 *   npx tsx scripts/test-db.ts down     stop + remove the container (data lost)
 *   npx tsx scripts/test-db.ts reset    drop/recreate the test database
 *   npx tsx scripts/test-db.ts status   show container + connectivity status
 *
 * The container is ALWAYS a separate container (hms-postgres-test) on its own
 * host port with throwaway credentials. It never touches the dev container
 * (hms-postgres) nor any production database.
 *
 * Connection details come from TEST_DATABASE_URL in .env.test — the single
 * source of truth shared with tests, seeding and verification.
 */

import { execFileSync } from "node:child_process";
import path from "node:path";
import { config as loadEnv } from "dotenv";
import { assertTestDatabaseUrl } from "../tests/helpers/db-guard";

loadEnv({ path: path.resolve(__dirname, "..", ".env.test"), override: false });

const CONTAINER = "hms-postgres-test";
const IMAGE = "postgres:16-alpine";

type Cfg = { container: string; user: string; password: string; database: string; hostPort: string };

export function config(): Cfg {
  const url = assertTestDatabaseUrl(process.env.TEST_DATABASE_URL!, "TEST_DATABASE_URL").url;
  const u = new URL(url);
  return {
    container: CONTAINER,
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database: decodeURIComponent(u.pathname.replace(/^\//, "")),
    hostPort: u.port || "5432",
  };
}

function docker(args: string[], quiet = true): string {
  return execFileSync("docker", args, {
    encoding: "utf8",
    stdio: quiet ? ["ignore", "pipe", "pipe"] : "inherit",
  });
}

function isRunning(c: Cfg): boolean {
  return docker(["ps", "--format", "{{.Names}}"])
    .split("\n")
    .some((n) => n.trim() === c.container);
}

function exists(c: Cfg): boolean {
  return (
    docker(["exec", c.container, "psql", "-U", c.user, "-d", "postgres", "-tAc",
      `SELECT 1 FROM pg_database WHERE datname='${c.database}'`]).trim() === "1"
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function up(c = config()): Promise<void> {
  if (isRunning(c)) {
    console.log(`[test-db] container '${c.container}' already running`);
  } else {
    const known = docker(["ps", "-a", "--format", "{{.Names}}"])
      .split("\n")
      .some((n) => n.trim() === c.container);
    if (known) {
      console.log(`[test-db] starting existing container '${c.container}'`);
      docker(["start", c.container]);
    } else {
      console.log(`[test-db] creating container '${c.container}' (${IMAGE}, port ${c.hostPort})`);
      docker([
        "run", "-d", "--name", c.container,
        "-e", `POSTGRES_USER=${c.user}`,
        "-e", `POSTGRES_PASSWORD=${c.password}`,
        "-e", `POSTGRES_DB=${c.database}`,
        "-p", `${c.hostPort}:5432`,
        IMAGE,
      ]);
    }
  }

  for (let i = 0; i < 30; i++) {
    try {
      docker(["exec", c.container, "pg_isready", "-U", c.user, "-d", c.database]);
      console.log(`[test-db] ready: postgresql://${c.user}:***@localhost:${c.hostPort}/${c.database}`);
      return;
    } catch {
      await sleep(1000);
    }
  }
  throw new Error(`[test-db] container '${c.container}' not ready after 30s`);
}

export function down(c = config()): void {
  console.log(`[test-db] stopping and removing '${c.container}' (all test data will be lost)`);
  try {
    docker(["rm", "-f", c.container]);
  } catch {
    console.log("[test-db] container was not running");
  }
}

export async function reset(c = config()): Promise<void> {
  await up(c);
  console.log(`[test-db] recreating database '${c.database}' inside '${c.container}'`);
  if (exists(c)) {
    docker(["exec", c.container, "psql", "-U", c.user, "-d", "postgres", "-c",
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${c.database}'`]);
    docker(["exec", c.container, "psql", "-U", c.user, "-d", "postgres", "-c",
      `DROP DATABASE IF EXISTS ${c.database}`]);
  }
  docker(["exec", c.container, "psql", "-U", c.user, "-d", "postgres", "-c",
    `CREATE DATABASE ${c.database}`]);
  console.log(`[test-db] database '${c.database}' recreated (empty, schema not applied)`);
}

export function status(c = config()): void {
  if (!isRunning(c)) {
    console.log(`[test-db] NOT RUNNING (run 'npm run db:test:up')`);
    process.exitCode = 1;
    return;
  }
  const where = exists(c) ? `database '${c.database}' present` : `database '${c.database}' MISSING`;
  console.log(`[test-db] RUNNING, ${where} (localhost:${c.hostPort})`);
}

// Only act as a CLI when invoked directly; importing this module (from
// tests/global-setup.ts or another script) must not run a command.
const invokedDirectly =
  !!process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase().replace(/\.(ts|js|mjs|cjs)$/, "") ===
    __filename.toLowerCase().replace(/\.(ts|js|mjs|cjs)$/, "");

if (invokedDirectly) {
  const cmd = process.argv[2];
  const action = { up, down, reset, status }[cmd as "up" | "down" | "reset" | "status"];
  if (!action) {
    console.error("Usage: scripts/test-db.ts {up|down|reset|status}");
    process.exit(2);
  }
  // No top-level await: this file is transpiled to CJS by tsx.
  Promise.resolve(action()).catch((err) => {
    console.error("❌", err instanceof Error ? err.message : err);
    process.exit(1);
  });
}