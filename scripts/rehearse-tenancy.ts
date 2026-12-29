/**
 * TENANCY MIGRATION REHEARSAL (Phase 2)
 * ======================================
 *
 * Proves the Phase 2 tenancy migrations are safe to run against a disposable
 * clone of a real production backup, and that the Phase 1 verification tooling
 * detects any unexpected business-data change.
 *
 *   npm run rehearse:tenancy -- [--dump hms_backup.dump] [--db hms_rehearsal] [--keep]
 *
 * Flow:
 *   1. restore operator-provided dump into a DISPOSABLE database
 *   2. `prisma migrate deploy` -> bring it to the CURRENT pre-Phase-2 schema
 *   3. BASELINE  (Phase 1 verifier, before any tenancy change)
 *   4. VERIFY    -> PASS, proving the harness is quiet on untouched data
 *   5. `prisma migrate deploy` -> applies the two Phase 2 migrations
 *   6. VERIFY    -> must still PASS: business values, IDs, row counts unchanged
 *   7. tenant coverage check -> every tenant-owned row assigned to one tenant
 *   8. re-apply the backfill -> must be idempotent (no duplicate memberships)
 *
 * SAFETY
 *   - dump is opened read-only, never modified
 *   - disposable local database only (db-guard)
 *   - `prisma/migrations/` is only READ by prisma; this script never writes it
 */

import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { config as loadEnv } from "dotenv";
import { assertSafeForDestructiveOps } from "../tests/helpers/db-guard";
import { config as dbConfig, up } from "./test-db";
import { buildSnapshot, compareSnapshots, type Snapshot } from "./db-verify";
import { checkTenantIntegrity } from "./tenancy-integrity";

const ROOT = path.resolve(__dirname, "..");
const ARTIFACTS = path.join(ROOT, ".migration-safety");

loadEnv({ path: path.join(ROOT, ".env.test"), override: false });

function arg(flagName: string): string | undefined {
  const i = process.argv.indexOf(flagName);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** Boolean flags must not consume the following token. */
function hasFlag(flagName: string): boolean {
  return process.argv.includes(flagName);
}

const CFG = dbConfig();
const DB_NAME = arg("--db") || "hms_rehearsal";
const CLONE_URL = `postgresql://${CFG.user}:${CFG.password}@localhost:${CFG.hostPort}/${DB_NAME}`;

let step = 0;
const heading = (t: string) =>
  console.log(`\n${"=".repeat(72)}\n[${++step}] ${t}\n${"=".repeat(72)}`);

function adminSql(sql: string): void {
  execFileSync(
    "docker",
    ["exec", CFG.container, "psql", "-U", CFG.user, "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-c", sql],
    { stdio: "ignore" },
  );
}

function migrateDeploy(): void {
  execFileSync("npx", ["prisma", "migrate", "deploy"], {
    cwd: ROOT,
    stdio: "inherit",
    shell: true,
    env: { ...process.env, DATABASE_URL: CLONE_URL },
  });
}

/**
 * Declared, expected Phase 2 additions.
 * Nothing business-related is suppressed: `tenantId` is deliberately excluded
 * from the Phase 1 business fingerprints, so every existing table's fingerprint
 * and row count must still match the pre-Phase-2 baseline exactly.
 */
const EXPECTED = {
  allowedNewTables: ["organizations", "organization_memberships"],
};

function compare(label: string, baseline: Snapshot, current: Snapshot, expect: object = {}) {
  const failures = [...compareSnapshots(baseline, current, expect)];
  if (failures.length === 0) {
    console.log(`\n>>> ${label}: PASS â€” no unexpected data changes`);
    return true;
  }
  console.log(`\n>>> ${label}: FAIL (${failures.length})`);
  for (const f of failures) console.log(`      âœ— ${f}`);
  return false;
}

async function main() {
  const dumpArg = arg("--dump") || "hms_backup.dump";
  const dump = path.resolve(ROOT, dumpArg);
  if (!fs.existsSync(dump)) throw new Error(`Dump file not found: ${dump}`);
  const dumpStatBefore = fs.statSync(dump);

  assertSafeForDestructiveOps(CLONE_URL);

  // â”€â”€ 1. Restore â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  heading(`Restoring ${path.basename(dump)} into disposable DB "${DB_NAME}"`);
  await up();
  adminSql(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${DB_NAME}'`);
  adminSql(`DROP DATABASE IF EXISTS ${DB_NAME}`);
  adminSql(`CREATE DATABASE ${DB_NAME}`);

  const isCustom = dump.endsWith(".dump");
  const restoreArgs = isCustom
    ? ["pg_restore", "-U", CFG.user, "-d", DB_NAME, "--no-owner", "--exit-on-error"]
    : ["psql", "-U", CFG.user, "-d", DB_NAME, "-v", "ON_ERROR_STOP=1"];
  const code = await new Promise<number>((resolve) => {
    const child = spawn("docker", ["exec", "-i", CFG.container, ...restoreArgs], {
      stdio: ["pipe", "ignore", "ignore"],
      env: { ...process.env, PGPASSWORD: CFG.password },
    });
    fs.createReadStream(dump).pipe(child.stdin);
    child.on("exit", (c) => resolve(c ?? 1));
    child.on("error", () => resolve(1));
  });
  if (code !== 0) throw new Error(`restore exited ${code}; source dump untouched`);
  console.log(`âœ… restored via ${isCustom ? "pg_restore" : "psql"}`);

  // â”€â”€ 2. Bring to the current pre-Phase-2 schema â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  heading("Report + close the migration-history gap on the clone");
  const pre = new pg.Pool({ connectionString: CLONE_URL, max: 2 });
  const recorded = (
    await pre.query<{ migration_name: string }>(
      "SELECT migration_name FROM _prisma_migrations ORDER BY started_at",
    )
  ).rows.map((r) => r.migration_name);
  await pre.end();
  console.log(`Migrations recorded in the dump: ${recorded.length}`);
  recorded.forEach((m) => console.log(`  - ${m}`));
  console.log("Applying any missing repository migrations (migrate deploy)...");
  migrateDeploy();

  const pool = new pg.Pool({ connectionString: CLONE_URL, max: 4 });
  const snap = async (): Promise<Snapshot> =>
    buildSnapshot(pool, (await pool.query("SELECT current_database() AS d")).rows[0].d);

  try {
    // â”€â”€ 3. Phase 1 baseline BEFORE tenancy â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    heading("BASELINE (pre-Phase-2)");
    const baseline = await snap();
    fs.mkdirSync(ARTIFACTS, { recursive: true });
    const baselineFile = path.join(ARTIFACTS, "tenancy-baseline.json");
    fs.writeFileSync(baselineFile, JSON.stringify(baseline, null, 2));
    console.log(`âœ… baseline -> ${baselineFile}`);

    heading("VERIFY untouched data (expect PASS)");
    if (!compare("verify-baseline", baseline, await snap())) {
      throw new Error("Harness reported drift on untouched data.");
    }

    // â”€â”€ 4. Apply the Phase 2 migrations â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    heading("Apply Phase 2 migrations (tenancy foundation + legacy backfill)");
    migrateDeploy();
    console.log("âœ… migrations applied");

    // â”€â”€ 5. Business data must be untouched â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    heading("VERIFY after tenancy migration (expect PASS with declared new tables)");
    if (!compare("verify-after-tenancy", baseline, await snap(), EXPECTED)) {
      throw new Error(
        "Tenancy migration changed business data. STOP - do not deploy.",
      );
    }

    // â”€â”€ 6. Tenant coverage â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    heading("Tenant ownership coverage");
    const after = await snap();
    const cov = after.tenantCoverage ?? [];
    const bad = cov.filter((c) => !c.hasTenantColumn || c.nullTenantIds > 0);
    for (const c of cov) {
      console.log(
        `  ${c.table.padEnd(24)} ${String(c.rowCount).padStart(4)} rows  ` +
          `${c.hasTenantColumn ? (c.nullTenantIds === 0 ? "assigned" : `${c.nullTenantIds} UNASSIGNED`) : "NO COLUMN"}` +
          `${c.distinctTenantIds.length ? ` â†’ ${c.distinctTenantIds.join(", ")}` : ""}`,
      );
    }
    if (bad.length > 0) throw new Error(`Tenant coverage incomplete: ${bad.map((b) => b.table).join(", ")}`);

    // â”€â”€ 7. Legacy tenant + membership identity â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    heading("Legacy tenant + memberships");
    const org = (
      await pool.query(`SELECT id, name, slug, type, status, "parentId" FROM organizations`)
    ).rows;
    console.log(JSON.stringify(org, null, 2));
    const members = (
      await pool.query(
        `SELECT m.id, m."userId", u.email, u.role AS "legacyUserRole", m.role AS "membershipRole"
         FROM organization_memberships m JOIN users u ON u.id = m."userId" ORDER BY u.email`,
      )
    ).rows;
    console.table(members);
    if (org.length !== 1) throw new Error(`Expected exactly 1 legacy tenant, found ${org.length}`);
    if (members.some((m: { membershipRole: string; legacyUserRole: string }) => m.legacyUserRole === "STAFF" && m.membershipRole !== "STAFF")) {
      throw new Error("A STAFF user was elevated above STAFF.");
    }
    if (members.some((m: { membershipRole: string }) => m.membershipRole === "OWNER")) {
      throw new Error("OWNER was granted automatically; this must not happen.");
    }

    // â”€â”€ 7b. Phase 3A: CompanySettings isolation â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
heading("Phase 3A checks: CompanySettings cardinality + preservation");
const cs = (
  await pool.query(
    `SELECT id, "companyName", "gstNo", "tenantId" FROM company_settings ORDER BY id`,
  )
).rows;
const dupTenants = (
  await pool.query(
    `SELECT "tenantId", count(*)::int AS n FROM company_settings
      WHERE "tenantId" IS NOT NULL GROUP BY "tenantId" HAVING count(*) > 1`,
  )
).rows;
const uniqueIdx = (
  await pool.query(
    `SELECT count(*)::int AS n FROM pg_indexes
      WHERE tablename='company_settings' AND indexname='company_settings_tenantId_key'`,
  )
).rows[0].n;
const nullTenants = (
  await pool.query(`SELECT count(*)::int AS n FROM company_settings WHERE "tenantId" IS NULL`)
).rows[0].n;

console.log(`company_settings rows:            ${cs.length}`);
console.log(`tenants with duplicate rows:     ${dupTenants.length}`);
console.log(`rows without a tenantId:         ${nullTenants}`);
console.log(`unique index present:            ${uniqueIdx > 0}`);
console.table(cs);

if (dupTenants.length > 0) throw new Error("CompanySettings cardinality violated (duplicates).");
if (uniqueIdx === 0) throw new Error("company_settings_tenantId_key index is missing.");
if (nullTenants > 0) throw new Error("Some company_settings rows have no tenantId.");
if (cs.length !== 1) {
  console.log(
    `  â„¹ ${cs.length} settings rows after migration (more than one is only valid with`,
    `   multiple tenants; the verifier reported ${organizations.length} organization(s))`,
  );
}
const legacy = cs.find((r: { tenantId: string | null }) => r.tenantId === org[0].id);
if (!legacy) throw new Error("The legacy settings row is not owned by the legacy tenant.");
console.log(`âœ… legacy settings id preserved: ${legacy.id}`);
console.log("âœ… one settings row per tenant enforced");

// â”€â”€ 8. Idempotency â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    heading("Idempotency: re-run the backfill statements");
    const before = {
      orgs: org.length,
      members: members.length,
    };
    execFileSync("npx", ["prisma", "migrate", "deploy"], {
      cwd: ROOT,
      stdio: "ignore",
      shell: true,
      env: { ...process.env, DATABASE_URL: CLONE_URL },
    });
    // Force re-execution of the backfill body (prisma records it as applied,
    // so replay it directly to prove the statements themselves are idempotent).
    const replay = fs.readFileSync(
      path.join(ROOT, "prisma", "migrations", "20261015100100_backfill_legacy_tenant", "migration.sql"),
      "utf8",
    );
    await pool.query(replay);
    const afterReplay = {
      orgs: (await pool.query("SELECT count(*)::int AS n FROM organizations")).rows[0].n,
      members: (await pool.query("SELECT count(*)::int AS n FROM organization_memberships")).rows[0].n,
    };
    console.log(`organizations:           ${before.orgs} -> ${afterReplay.orgs}`);
    console.log(`organization_memberships:${before.members} -> ${afterReplay.members}`);
    if (afterReplay.orgs !== before.orgs || afterReplay.members !== before.members) {
      throw new Error("Backfill is NOT idempotent â€” re-running created duplicates.");
    }
    console.log("âœ… idempotent");

    heading("Phase 3D: tenant integrity verification");
    const integrity = await checkTenantIntegrity(pool);
    const violationCount = integrity.findings.reduce((n, f) => n + f.count, 0);
    console.log(`  tenant-owned tables checked .................. ${integrity.checkedTables}`);
    console.log(`  tenant relationships checked ................. ${integrity.checkedRelations}`);
    console.log(`  violations ................................... ${violationCount}`);
    if (violationCount > 0) {
        for (const f of integrity.findings.slice(0, 10)) {
            console.log(`   ${f.code} ${f.table}: ${f.count} row(s)`);
        }
        throw new Error(
            `Tenant integrity check found ${violationCount} violation(s) on the real clone. ` +
                `Do NOT add NOT NULL or composite FKs until these are resolved.`,
        );
    }
    console.log("âœ… no tenant-integrity violations on the real production clone");

heading("REHEARSAL SUMMARY");
console.log("  clone restore ................................ OK");
console.log("  migration history closed .................... OK");
console.log("  pre-tenancy baseline ......................... OK");
console.log("  business data unchanged by tenancy ........... PASS");
console.log("  tenant coverage complete ..................... PASS");
console.log("  legacy role mapping correct .................. PASS");
console.log("  CompanySettings cardinality (Phase 3A) ...... PASS");
console.log("  legacy settings id + values preserved ........ PASS");
console.log("  tenant integrity clean (Phase 3D) ........... PASS");

console.log("\nOVERALL RESULT: PASS - Phase 2 + Phase 3A + Phase 3D (integrity) are safe to rehearse repeatedly.");
  } finally {
    await pool.end();
  }
  // 9. Prove the source dump was never touched
  const dumpStatAfter = fs.statSync(dump);
  if (dumpStatAfter.size !== dumpStatBefore.size || dumpStatAfter.mtimeMs !== dumpStatBefore.mtimeMs) {
    throw new Error("Source dump changed during rehearsal. This must never happen.");
  }

  console.log("\nâœ… source dump verified unchanged");

  if (!hasFlag("--keep")) {
    heading("Destroying the disposable rehearsal database");
    adminSql(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${DB_NAME}'`);
    adminSql(`DROP DATABASE IF EXISTS ${DB_NAME}`);
    console.log(`âœ… dropped "${DB_NAME}"`);
  }
}

main().catch((err) => {
  console.error("\nâŒ TENANCY REHEARSAL FAILED:", err instanceof Error ? err.message : err);
  process.exit(1);
});
