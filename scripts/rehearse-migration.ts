/**
 * MIGRATION REHEARSAL
 * ===================
 *
 * Proves, end to end, that a schema migration can be rehearsed against a
 * disposable clone of real production data and that unexpected data loss or
 * corruption is detected automatically.
 *
 *   npm run rehearse -- [--dump hms_backup.dump] [--db hms_rehearsal] [--keep]
 *
 * Flow:
 *   1. restore an operator-provided dump into a DISPOSABLE clone database
 *   2. `prisma migrate deploy`  -> bring the clone to the CURRENT schema
 *   3. BASELINE   -> record counts + fingerprints + relationship checks
 *   4. VERIFY     -> must PASS unchanged (proves the harness is not noisy)
 *   5. apply a HARMLESS ADDITIVE schema change (new nullable column)
 *   6. VERIFY     -> must still PASS (schema changed, business data must not)
 *   7. inject an INTENTIONAL data mutation -> VERIFY must FAIL (detection)
 *   8. inject an INTENTIONAL row deletion -> VERIFY must FAIL (detection)
 *
 * IMPORTANT SAFETY PROPERTIES
 *   - The dump file is opened read-only and never modified.
 *   - Everything happens in a disposable local database whose name must pass
 *     the db-guard; production is never contacted.
 *   - The synthetic migration is raw SQL applied to the clone only. The real
 *     prisma/migrations directory is NEVER touched.
 */

import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { config as loadEnv } from "dotenv";
import { assertSafeForDestructiveOps } from "../tests/helpers/db-guard";
import { config as dbConfig, up } from "./test-db";
import { buildSnapshot, compareSnapshots, printReport, type Snapshot } from "./db-verify";

const ROOT = path.resolve(__dirname, "..");
const ARTIFACTS = path.join(ROOT, ".migration-safety");

// Must happen before dbConfig() reads TEST_DATABASE_URL below.
loadEnv({ path: path.join(ROOT, ".env.test"), override: false });

function hasFlag(flagName: string): boolean {
  return process.argv.includes(flagName);
}

function arg(flagName: string): string | undefined {
  const i = process.argv.indexOf(flagName);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const TEST_CFG = (() => {
  const c = dbConfig();
  return { container: c.container, user: c.user, password: c.password, hostPort: c.hostPort };
})();

const DB_NAME = arg("--db") || "hms_rehearsal";
const CLONE_URL = `postgresql://${TEST_CFG.user}:${TEST_CFG.password}@localhost:${TEST_CFG.hostPort}/${DB_NAME}`;

let step = 0;
const heading = (text: string) => {
  console.log(`\n${"=".repeat(72)}\n[${++step}] ${text}\n${"=".repeat(72)}`);
};

/** Run SQL inside the disposable container's `postgres` maintenance DB. */
function adminSql(sql: string): void {
  execFileSync(
    "docker",
    ["exec", TEST_CFG.container, "psql", "-U", TEST_CFG.user, "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-c", sql],
    { stdio: "ignore" },
  );
}

function compare(label: string, baseline: Snapshot, current: Snapshot, expect = {}) {
  const failures = compareSnapshots(baseline, current, expect);
  if (failures.length === 0) {
    console.log(`\n>>> ${label}: PASS — no unexpected data changes`);
    return true;
  }
  console.log(`\n>>> ${label}: FAIL (${failures.length})`);
  for (const f of failures) console.log(`      ✗ ${f}`);
  return false;
}

async function main() {
  const dumpArg = arg("--dump") || "hms_backup.dump";
  const dump = path.resolve(ROOT, dumpArg);
  if (!fs.existsSync(dump)) throw new Error(`Dump file not found: ${dump}`);

  // Re-validate with the CLONE url (name must look disposable).
  assertSafeForDestructiveOps(CLONE_URL);

  // ── 1. Restore the dump into the disposable clone ──────────────────────────
  heading(`Restoring ${path.basename(dump)} into disposable DB "${DB_NAME}"`);
  await up();
  adminSql(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${DB_NAME}'`);
  adminSql(`DROP DATABASE IF EXISTS ${DB_NAME}`);
  adminSql(`CREATE DATABASE ${DB_NAME}`);

  const isCustom = dump.endsWith(".dump");
  const restoreArgs = isCustom
    ? ["pg_restore", "-U", TEST_CFG.user, "-d", DB_NAME, "--no-owner", "--exit-on-error"]
    : ["psql", "-U", TEST_CFG.user, "-d", DB_NAME, "-v", "ON_ERROR_STOP=1"];

  const restoreCode = await new Promise<number>((resolve) => {
    const child = spawn("docker", ["exec", "-i", TEST_CFG.container, ...restoreArgs], {
      stdio: ["pipe", "ignore", "ignore"],
      env: { ...process.env, PGPASSWORD: TEST_CFG.password },
    });
    fs.createReadStream(dump).pipe(child.stdin);
    child.on("exit", (c) => resolve(c ?? 1));
    child.on("error", () => resolve(1));
  });
  if (restoreCode !== 0) throw new Error(`pg_restore/psql exited ${restoreCode}; dump untouched`);
  console.log(`✅ restored via ${isCustom ? "pg_restore" : "psql"}`);

  // ── 2. Bring the clone up to the CURRENT schema ───────────────────────────
  heading("Applying repository migrations to the clone (migrate deploy)");
  execFileSync("npx", ["prisma", "migrate", "deploy"], {
    cwd: ROOT,
    stdio: "inherit",
    shell: true,
    env: { ...process.env, DATABASE_URL: CLONE_URL },
  });

  const pool = new pg.Pool({ connectionString: CLONE_URL, max: 4 });
  const snap = async (): Promise<Snapshot> =>
    buildSnapshot(pool, (await pool.query("SELECT current_database() AS d")).rows[0].d);

  try {
    // ── 3. Baseline ─────────────────────────────────────────────────────────
    heading("BASELINE");
    const baseline = await snap();
    fs.mkdirSync(ARTIFACTS, { recursive: true });
    const baselineFile = path.join(ARTIFACTS, "rehearsal-baseline.json");
    fs.writeFileSync(baselineFile, JSON.stringify(baseline, null, 2));
    printReport(baseline);
    console.log(`\n✅ baseline -> ${baselineFile}`);

    // ── 4. Verify unchanged ─────────────────────────────────────────────────
    heading("VERIFY (expect PASS: harness must be quiet on untouched data)");
    if (!compare("verify-baseline", baseline, await snap())) {
      throw new Error("Harness reported drift on untouched data — it is not trustworthy.");
    }

    // ── 5. Harmless ADDITIVE migration ──────────────────────────────────────
    heading("Apply harmless ADDITIVE schema change: ALTER TABLE holdings ADD COLUMN (nullable)");
    await pool.query("ALTER TABLE holdings ADD COLUMN IF NOT EXISTS rehearsal_probe text NULL");
    console.log("✅ added nullable column holdings.rehearsal_probe (clone only)");

    heading("VERIFY after additive migration (expect PASS: schema changed, business data must not)");
    if (!compare("verify-after-additive-migration", baseline, await snap())) {
      throw new Error("Additive migration altered business data — investigate before going further.");
    }

    // ── 6. Mutation detection: changed business value ───────────────────────
    heading("NEGATIVE TEST 1: mutate an existing business value");
    const victim = await pool.query<{ id: string; name: string }>(
      'SELECT "id","name" FROM holdings ORDER BY "id" LIMIT 1',
    );
    if (victim.rows.length === 0) throw new Error("No holdings row available to mutate.");
    const victimId = victim.rows[0].id;
    await pool.query('UPDATE holdings SET "name" = $1 WHERE "id" = $2', [
      `${victim.rows[0].name} [MUTATED]`,
      victimId,
    ]);
    console.log(`⚠ deliberately changed holdings.name for ${victimId}`);
    const caughtMutation = !compare("verify-after-mutation (expect FAIL)", baseline, await snap());
    if (!caughtMutation) throw new Error("FAIL: verifier did NOT detect a changed business value.");

// ── 7. Mutation detection: row deletion ────────────────────────────────
heading("NEGATIVE TEST 2: delete an existing row");
    // Use a LEAF table (nothing references it) so the deletion is not blocked
    // by the very FK integrity the harness is meant to protect.
    const leaf = await pool.query<{ tbl: string; id: string }>(
      `SELECT tbl, id FROM (
         SELECT 'holding_photos' AS tbl, "id" FROM holding_photos
         UNION ALL SELECT 'suggestion_photos', "id" FROM suggestion_photos
         UNION ALL SELECT 'task_execution_photos', "id" FROM task_execution_photos
         UNION ALL SELECT 'inspection_photos', "id" FROM inspection_photos
       ) x ORDER BY tbl LIMIT 1`,
    );
    if (leaf.rows.length === 0) throw new Error("No deletable leaf row available.");
    const leafTable = leaf.rows[0].tbl;
    await pool.query(`DELETE FROM "${leafTable}" WHERE "id" = $1`, [leaf.rows[0].id]);
    console.log(`⚠ deliberately deleted one row from ${leafTable}`);
    const caughtDeletion = !compare("verify-after-deletion (expect FAIL)", baseline, await snap());
    if (!caughtDeletion) throw new Error("FAIL: verifier did NOT detect a deleted row.");

    // ── 8. Summary ──────────────────────────────────────────────────────────
    heading("REHEARSAL SUMMARY");
    console.log("  clone restore .................................. OK");
    console.log("  migrate deploy ................................. OK");
    console.log("  baseline captured ............................... OK");
    console.log("  verify unchanged (no false positives) .......... PASS");
    console.log("  additive schema change tolerated ............... PASS");
    console.log("  changed business value DETECTED ................ YES");
    console.log("  deleted row DETECTED ........................... YES");
    console.log("\nOVERALL RESULT: PASS — the safety harness works.");
  } finally {
    await pool.end();
  }

  if (!hasFlag("--keep")) {
    heading("Destroying the disposable rehearsal database");
    adminSql(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${DB_NAME}'`);
    adminSql(`DROP DATABASE IF EXISTS ${DB_NAME}`);
    console.log(`✅ dropped "${DB_NAME}". The source dump was never modified.`);
  }
}

main().catch((err) => {
  console.error("\n❌ REHEARSAL FAILED:", err instanceof Error ? err.message : err);
  process.exit(1);
});