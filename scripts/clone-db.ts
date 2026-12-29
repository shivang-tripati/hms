/**
 * Restore an operator-provided PostgreSQL dump into a DISPOSABLE clone
 * database inside the disposable test container (hms-postgres-test).
 *
 * Usage:
 *   npm run db:clone -- --dump path/to/backup.sql
 *   npm run db:clone -- --dump path/to/backup.dump --db hms_clone2
 *
 * Safety properties:
 *   - The clone DB lives ONLY in the disposable test container on localhost:5433.
 *   - The dump file is opened READ-ONLY; it is never modified or deleted.
 *   - Production is never contacted: the workflow accepts a file, not a connection.
 *   - Dumps in git (hms_backup.sql / hms_backup_clean.sql / hms_backup.dump) are
 *     supported formats (plain-SQL COPY dumps and pg custom-format dumps).
 */

import { execSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { config as loadEnv } from "dotenv";
import { assertSafeForDestructiveOps } from "../tests/helpers/db-guard";
import { up } from "./test-db";

loadEnv({ path: path.resolve(__dirname, "..", ".env.test"), override: false });

const CONTAINER = "hms-postgres-test";
const PG_USER = "hms_test";
const PG_PASSWORD = "hms_test";
const HOST_PORT = "5433";

function arg(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const dumpPath = arg("--dump");
  if (!dumpPath) {
    console.error("Usage: npm run db:clone -- --dump <file.sql|file.dump> [--db hms_clone]");
    process.exit(2);
  }
  const absDump = path.resolve(dumpPath);
  if (!fs.existsSync(absDump)) {
    throw new Error(`Dump file not found: ${absDump}`);
  }
  const stat = fs.statSync(absDump);
  console.log(`[clone] dump: ${absDump} (${(stat.size / 1024 / 1024).toFixed(1)} MB, read-only)`);

  const dbName = arg("--db") || "hms_clone";
  const host = `localhost:${HOST_PORT}`;
  const cloneUrl = `postgresql://${PG_USER}:${PG_PASSWORD}@${host}/${dbName}`;

  // Fail closed unless the target is provably disposable.
  assertSafeForDestructiveOps(cloneUrl);

  // 1. Ensure the disposable container is running.
  await up();

  // 2. Recreate the clone database from scratch.
  const drop = `DROP DATABASE IF EXISTS ${dbName}`;
  execSync(
    `docker exec ${CONTAINER} psql -U ${PG_USER} -d postgres -c "${drop}"`,
    { stdio: "ignore" },
  );
  execSync(
    `docker exec ${CONTAINER} psql -U ${PG_USER} -d postgres -c "CREATE DATABASE ${dbName}"`,
    { stdio: "ignore" },
  );
  console.log(`[clone] database "${dbName}" recreated`);

  // 3. Restore. Format is detected from the file extension:
  //    .sql  -> plain SQL (psql)          [hms_backup.sql, hms_backup_clean.sql]
  //    .dump -> custom format (pg_restore) [hms_backup.dump]
  const isCustom = absDump.endsWith(".dump");
  const restoreCmd = isCustom
    ? ["pg_restore", "-U", PG_USER, "-d", dbName, "--no-owner", "--exit-on-error"]
    : ["psql", "-U", PG_USER, "-d", dbName, "-v", "ON_ERROR_STOP=1"];

  console.log(`[clone] restoring via ${isCustom ? "pg_restore" : "psql"} (this can take a while)...`);
  const code = await new Promise<number>((resolve) => {
    const child = spawn("docker", ["exec", "-i", CONTAINER, ...restoreCmd], {
      stdio: ["pipe", "inherit", "inherit"],
      env: { ...process.env, PGPASSWORD: PG_PASSWORD },
    });
    fs.createReadStream(absDump).pipe(child.stdin);
    child.on("exit", (c) => resolve(c ?? 1));
    child.on("error", () => resolve(1));
  });

  if (code !== 0) {
    throw new Error(
      `Restore FAILED (exit ${code}). The clone database "${dbName}" is incomplete — ` +
        `do NOT use it for baselines. The dump file was not modified.`,
    );
  }

  // 4. Sanity check: restore actually produced tables.
  const tables = execSync(
    `docker exec ${CONTAINER} psql -U ${PG_USER} -d ${dbName} -tAc ` +
      `"SELECT count(*) FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'"`,
    { encoding: "utf8" },
  ).trim();
  if (Number(tables) === 0) {
    throw new Error(`Restore produced 0 tables — dump is empty or wrong format. Clone unusable.`);
  }

  console.log(`\n✅ Clone ready: postgresql://${PG_USER}:***@${host}/${dbName} (${tables} tables)`);
  console.log(`Next:  DATABASE_URL="${cloneUrl}" npx tsx scripts/db-verify.ts baseline`);
}

main().catch((err) => {
  console.error("❌", err instanceof Error ? err.message : err);
  process.exit(1);
});
