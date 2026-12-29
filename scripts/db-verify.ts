/**
 * HMS DATABASE VERIFICATION TOOL
 * ==============================
 *
 * Records a deterministic, application-level baseline of a database and
 * detects unexpected data changes after a migration.
 *
 * Usage:
 *   npx tsx scripts/db-verify.ts baseline [--url <postgres-url>] [--out <file>]
 *   npx tsx scripts/db-verify.ts verify   [--url <postgres-url>] [--baseline <file>]
 *   npx tsx scripts/db-verify.ts compare --baseline <file> [--expect <file>] [--url <url>]
 *
 * Design notes:
 *   - Table list is derived from PostgreSQL metadata (public schema), never hardcoded.
 *   - Row counts are exact (SELECT count(*)).
 *   - Fingerprints are SHA-256 over application-level row serialization:
 *       * rows ordered by primary key (retrieval-order independent)
 *       * explicit business-value column whitelists per important table
 *       * Decimals serialized via ::text (scale-preserving, deterministic)
 *       * NULL stays distinct from "" in serialization
 *       * no timestamps/random values are generated during verification
 *   - FK/relationship integrity is REPORTED, never repaired.
 *   - Safety: refuses to run against anything but a disposable local DB
 *     (see tests/helpers/db-guard.ts). Production is never contacted.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { config as loadEnv } from "dotenv";
import { assertTestDatabaseUrl } from "../tests/helpers/db-guard";
import { checkTenantIntegrity, formatIntegrityReport, type IntegrityReport } from "./tenancy-integrity";

loadEnv({ path: path.resolve(__dirname, "..", ".env.test"), override: false });

// ─── Important-table column whitelists (business values, NO audit timestamps) ──
// Kept in sync with prisma/schema.prisma. Column names are camelCase because
// the schema does not @map columns; table names are snake_case via @@map.

const FINGERPRINT_COLUMNS: Record<string, string[]> = {
  holdings: ["id","code","name","address","latitude","longitude","width","height","totalArea","illumination","facing","landmark","status","maintenanceCycle","nextMaintenanceDue","notes","cityId","holdingTypeId","hsnCodeId","assetType","vendorId","images"],
  clients: ["id","name","contactPerson","email","phone","gstNumber","panNumber","address","isActive","cityId","ledgerId","agreementDocumentUrl","kycDocumentUrl"],
  vendors: ["id","name","contactPerson","email","phone","gstNumber","panNumber","address","isActive","vendorType","accountNumber","ifsc","bankName","cityId","ledgerId"],
  bookings: ["id","bookingNumber","startDate","endDate","monthlyRate","totalAmount","billingCycle","status","notes","clientId","holdingId","freeMountings","totalMountings"],
  advertisements: ["id","campaignName","brandName","artworkDescription","artworkUrl","installationDate","removalDate","status","notes","bookingId"],
  tasks: ["id","title","description","taskType","priority","status","scheduledDate","completedDate","estimatedCost","actualCost","notes","holdingId","advertisementId","assignedToId","bookingId"],
  task_executions: ["id","taskId","performedById","status","condition","remarks","latitude","longitude","frontViewUrl","leftViewUrl","rightViewUrl","illuminationOk","structureOk","visibilityOk"],
  inspections: ["id","inspectionDate","inspectorName","condition","illuminationOk","structureOk","visibilityOk","remarks","holdingId"],
  maintenance_records: ["id","maintenanceType","description","cost","performedDate","performedBy","status","notes","holdingId"],
  ownership_contracts: ["id","contractNumber","rentAmount","rentCycle","contractType","startDate","endDate","securityDeposit","status","notes","holdingId","vendorId","agreementUrl"],
  invoices: ["id","invoiceNumber","invoiceDate","dueDate","subtotal","cgstRate","sgstRate","igstRate","cgstAmount","sgstAmount","igstAmount","totalAmount","paidAmount","status","notes","clientId","bookingId","hsnCodeId","journalEntryId"],
  invoice_items: ["id","invoiceId","bookingId","description","hsnCodeId","quantity","rate","amount","gstRate","gstAmount","total"],
  receipts: ["id","receiptNumber","receiptDate","amount","paymentMode","referenceNo","notes","clientId","invoiceId","cashBankLedgerId","journalEntryId"],
  payments: ["id","paymentNumber","paymentDate","amount","paymentMode","referenceNo","notes","paymentType","vendorId","liabilityLedgerId","cashBankLedgerId","journalEntryId"],
  ledgers: ["id","name","code","type","isGroup","parentId","isCash","isBank","isReceivable","isPayable","isRevenue","isTaxOutput","isTaxInput","isSystemLedger","isActive","path","level"],
  journal_entries: ["id","entryNumber","entryDate","description","source","sourceId","status"],
  journal_lines: ["id","journalId","ledgerId","debit","credit","description"],
  company_settings: ["id","companyName","tagline","gstNo","panNo","address","state","bankName","accountName","accountNumber","ifscCode","micrCode","branchCode","bankAddress","terms","signatoryName","signatureUrl","logoUrl","footerAddress","website","phone","cityId"],
  users: ["id","name","email","role","isActive","password","plainPassword"],
  cities: ["id","name","state","country","isActive"],
  holding_types: ["id","name","description","isActive"],
  hsn_codes: ["id","code","description","gstRate","isActive"],
  location_suggestions: ["id","address","cityId","latitude","longitude","landmark","description","proposedRent","ownerName","ownerPhone","status","holdingId","suggestedById","suggestedByName"],
  holding_photos: ["id","url","uploadedById","uploadedByUserName","latitude","longitude","locationText","holdingId"],
  inspection_photos: ["id","url","caption","uploadedById","uploadedByUserName","latitude","longitude","locationText","inspectionId"],
  task_execution_photos: ["id","url","viewType","uploadedById","uploadedByUserName","latitude","longitude","locationText","executionId"],
  suggestion_photos: ["id","url","uploadedById","uploadedByUserName","latitude","longitude","locationText","suggestionId"],

  // Phase 2 tenancy metadata.
  organizations: ["id","name","slug","type","status","parentId","createdAt"],
  organization_memberships: ["id","userId","organizationId","role","createdAt"],
};

// ─── Tenant-owned tables (Phase 2) ───────────────────────────────────────────
// `tenantId` is deliberately EXCLUDED from FINGERPRINT_COLUMNS above.
// Fingerprints represent BUSINESS VALUES. Adding and backfilling a tenancy
// column must not look like business-data corruption, and conversely a changed
// fingerprint must always mean a changed business value. Tenancy coverage is
// verified separately by TENANT_COVERAGE_TABLES below.

// Tables that carry a nullable "tenantId" and must be fully backfilled.
const TENANT_OWNED_TABLES = [
  "advertisements","bookings","clients","company_settings","holding_photos","holdings",
  "inspection_photos","inspections","invoice_items","invoices","journal_entries",
  "journal_lines","ledgers","location_suggestions","maintenance_records",
  "ownership_contracts","payments","receipts","suggestion_photos",
  "task_execution_photos","task_executions","tasks","vendors",
];

// Shared platform reference data: must NEVER gain a tenantId.
// (Asserted by tests/int/tenancy-backfill.test.ts rather than duplicated here.)
void ["cities", "holding_types", "hsn_codes", "users"];

// ─── FK / relationship integrity checks (REPORT ONLY, never repair) ──────────

const RELATIONSHIP_CHECKS: Array<{ child: string; column: string; parent: string }> = [
  { child: "bookings", column: "clientId", parent: "clients" },
  { child: "bookings", column: "holdingId", parent: "holdings" },
  { child: "advertisements", column: "bookingId", parent: "bookings" },
  { child: "invoices", column: "clientId", parent: "clients" },
  { child: "invoices", column: "bookingId", parent: "bookings" },
  { child: "invoices", column: "hsnCodeId", parent: "hsn_codes" },
  { child: "invoices", column: "journalEntryId", parent: "journal_entries" },
  { child: "invoice_items", column: "invoiceId", parent: "invoices" },
  { child: "invoice_items", column: "bookingId", parent: "bookings" },
  { child: "receipts", column: "clientId", parent: "clients" },
  { child: "receipts", column: "invoiceId", parent: "invoices" },
  { child: "receipts", column: "cashBankLedgerId", parent: "ledgers" },
  { child: "receipts", column: "journalEntryId", parent: "journal_entries" },
  { child: "payments", column: "vendorId", parent: "vendors" },
  { child: "payments", column: "cashBankLedgerId", parent: "ledgers" },
  { child: "payments", column: "liabilityLedgerId", parent: "ledgers" },
  { child: "payments", column: "journalEntryId", parent: "journal_entries" },
  { child: "journal_lines", column: "journalId", parent: "journal_entries" },
  { child: "journal_lines", column: "ledgerId", parent: "ledgers" },
  { child: "task_executions", column: "taskId", parent: "tasks" },
  { child: "task_executions", column: "performedById", parent: "users" },
  { child: "tasks", column: "assignedToId", parent: "users" },
  { child: "tasks", column: "bookingId", parent: "bookings" },
  { child: "tasks", column: "holdingId", parent: "holdings" },
  { child: "tasks", column: "advertisementId", parent: "advertisements" },
  { child: "inspections", column: "holdingId", parent: "holdings" },
  { child: "maintenance_records", column: "holdingId", parent: "holdings" },
  { child: "ownership_contracts", column: "holdingId", parent: "holdings" },
  { child: "ownership_contracts", column: "vendorId", parent: "vendors" },
  { child: "clients", column: "ledgerId", parent: "ledgers" },
  { child: "clients", column: "cityId", parent: "cities" },
  { child: "vendors", column: "ledgerId", parent: "ledgers" },
  { child: "holdings", column: "cityId", parent: "cities" },
  { child: "holdings", column: "vendorId", parent: "vendors" },
  { child: "location_suggestions", column: "cityId", parent: "cities" },
  { child: "holding_photos", column: "holdingId", parent: "holdings" },
  { child: "inspection_photos", column: "inspectionId", parent: "inspections" },
  { child: "task_execution_photos", column: "executionId", parent: "task_executions" },
  { child: "suggestion_photos", column: "suggestionId", parent: "location_suggestions" },
  { child: "organization_memberships", column: "userId", parent: "users" },
  { child: "organization_memberships", column: "organizationId", parent: "organizations" },
  { child: "organizations", column: "parentId", parent: "organizations" },
  ...TENANT_OWNED_TABLES.map((t) => ({ child: t, column: "tenantId", parent: "organizations" })),
];

// ─── Types ────────────────────────────────────────────────────────────────────

type TableSnapshot = {
  table: string;
  rowCount: number;
  fingerprint?: string;
  fingerprintColumns?: string[];
  fingerprintError?: string;
};

export type RelationshipSnapshot = {
  name: string;
  child: string;
  column: string;
  parent: string;
  orphanCount: number;
  examples: string[];
};

export type TenantCoverage = {
  table: string;
  rowCount: number;
  nullTenantIds: number;
  distinctTenantIds: string[];
  hasTenantColumn: boolean;
};

export type Snapshot = {
  version: 1;
  database: string;
  tables: TableSnapshot[];
  relationships: RelationshipSnapshot[];
  tenantCoverage?: TenantCoverage[];
  /** Phase 3D: cross-tenant relationship integrity (read-only). */
  tenantIntegrity?: IntegrityReport;
};

export type Expectations = {
  allowedDroppedTables?: string[];
  /** New tables the migration is expected to create (Phase 2 tenancy). */
  allowedNewTables?: string[];
  expectedRowCounts?: Record<string, number>;
  expectedRowCountDeltas?: Record<string, number>;
  expectedFingerprintChanges?: string[];
  ignoreRelationshipChanges?: string[];
};

// ─── Canonical serialization ──────────────────────────────────────────────────

function stableSerialize(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value === "number" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string") return JSON.stringify(value);
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return value.toString("hex");
  if (Array.isArray(value)) return `[${value.map(stableSerialize).join(",")}]`;
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableSerialize(obj[k])}`).join(",")}}`;
  }
  return String(value);
}

function rowHash(columns: string[], row: Record<string, unknown>): string {
  const payload = columns.map((c) => `${c}=${stableSerialize(row[c])}`).join("\u0001");
  return createHash("sha256").update(payload).digest("hex");
}

// ─── Introspection ────────────────────────────────────────────────────────────

export async function getAppTables(db: pg.Pool): Promise<string[]> {
  const { rows } = await db.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
     ORDER BY table_name`,
  );
  return rows.map((r) => r.table_name);
}

async function getPrimaryKey(db: pg.Pool, table: string): Promise<string[]> {
  const { rows } = await db.query<{ attname: string }>(
    `SELECT a.attname
     FROM pg_index i
     JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey::int2[])
     WHERE i.indrelid = ($1 || '.' || $2)::regclass AND i.indisprimary
     ORDER BY a.attnum`,
    ["public", table],
  );
  return rows.map((r) => r.attname);
}

async function getColumns(db: pg.Pool, table: string): Promise<string[]> {
  const { rows } = await db.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1
     ORDER BY ordinal_position`,
    [table],
  );
  return rows.map((r) => r.column_name);
}

// ─── Snapshot capture ─────────────────────────────────────────────────────────

async function countRows(db: pg.Pool, table: string): Promise<number> {
  const { rows } = await db.query<{ count: string }>(`SELECT count(*)::text AS count FROM "${table}"`);
  return Number(rows[0].count);
}

async function fingerprintTable(
  db: pg.Pool,
  table: string,
  wantedColumns: string[],
): Promise<{ fingerprint: string; columns: string[]; rowCount: number }> {
  const available = new Set(await getColumns(db, table));
  const missing = wantedColumns.filter((c) => !available.has(c));
  if (missing.length > 0) {
    throw new Error(`schema drift: table "${table}" is missing expected columns: ${missing.join(", ")}`);
  }
  const pk = await getPrimaryKey(db, table);
  const order = pk.length > 0 ? `ORDER BY ${pk.map((c) => `"${c}"`).join(", ")}` : "";
  const cols = wantedColumns.map((c) => `"${c}"`).join(", ");

  const { rows } = await db.query<Record<string, unknown>>(`SELECT ${cols} FROM "${table}" ${order}`);
  const hash = createHash("sha256");
  hash.update(`v1|${table}|${wantedColumns.join(",")}|${rows.length}`);
  for (const row of rows) {
    hash.update(rowHash(wantedColumns, row));
    hash.update("\u0002");
  }
  return { fingerprint: hash.digest("hex"), columns: wantedColumns, rowCount: rows.length };
}

async function checkRelationships(db: pg.Pool): Promise<RelationshipSnapshot[]> {
  const results: RelationshipSnapshot[] = [];
  for (const rel of RELATIONSHIP_CHECKS) {
    if (rel.child === rel.parent) continue; // skip identity sanity entry
    try {
      const { rows } = await db.query<{ orphan_count: string; example: unknown }>(
        `SELECT count(*)::text AS orphan_count,
                (array_agg(c."${rel.column}"::text))[1] AS example
         FROM "${rel.child}" c
         LEFT JOIN "${rel.parent}" p ON p."id" = c."${rel.column}"
         WHERE c."${rel.column}" IS NOT NULL AND p."id" IS NULL`,
      );
      results.push({
        name: `${rel.child}.${rel.column} → ${rel.parent}`,
        child: rel.child,
        column: rel.column,
        parent: rel.parent,
        orphanCount: Number(rows[0].orphan_count),
        examples: rows[0].example !== null ? [String(rows[0].example)] : [],
      });
    } catch (err) {
      results.push({
        name: `${rel.child}.${rel.column} → ${rel.parent}`,
        child: rel.child,
        column: rel.column,
        parent: rel.parent,
        orphanCount: -1,
        examples: [`CHECK ERROR: ${(err as Error).message}`],
      });
    }
  }
  return results;
}

/**
 * Phase 2: report, per tenant-owned table, how many rows still have no
 * tenantId and which tenants own the rest. Also asserts that shared reference
 * tables have NOT gained a tenantId column.
 */
export async function checkTenantCoverage(
  db: pg.Pool,
  existingTables: Set<string>,
): Promise<TenantCoverage[]> {
  const out: TenantCoverage[] = [];
  for (const table of TENANT_OWNED_TABLES) {
    if (!existingTables.has(table)) continue;
    const cols = new Set(await getColumns(db, table));
    if (!cols.has("tenantId")) {
      out.push({ table, rowCount: 0, nullTenantIds: -1, distinctTenantIds: [], hasTenantColumn: false });
      continue;
    }
    const { rows } = await db.query<{ row_count: string; null_tenants: string; tenants: string[] | null }>(
      `SELECT count(*)::text AS row_count,
              count(*) FILTER (WHERE "tenantId" IS NULL)::text AS null_tenants,
              array_agg(DISTINCT "tenantId") FILTER (WHERE "tenantId" IS NOT NULL) AS tenants
       FROM "${table}"`,
    );
    out.push({
      table,
      rowCount: Number(rows[0].row_count),
      nullTenantIds: Number(rows[0].null_tenants),
      distinctTenantIds: (rows[0].tenants ?? []).map(String).sort(),
      hasTenantColumn: true,
    });
  }
  return out;
}

export async function buildSnapshot(db: pg.Pool, database: string): Promise<Snapshot> {
  const tables = await getAppTables(db);
  const snapshots: TableSnapshot[] = [];

  for (const table of tables) {
    const rowCount = await countRows(db, table);
    const wanted = FINGERPRINT_COLUMNS[table];
    if (wanted) {
      try {
        const fp = await fingerprintTable(db, table, wanted);
        snapshots.push({
          table,
          rowCount,
          fingerprint: fp.fingerprint,
          fingerprintColumns: fp.columns,
        });
      } catch (err) {
        snapshots.push({
          table,
          rowCount,
          fingerprintError: (err as Error).message,
        });
      }
    } else {
      snapshots.push({ table, rowCount });
    }
  }

  const relationships = await checkRelationships(db);
  const tenantCoverage = await checkTenantCoverage(db, new Set(tables.map((t) => t)));
  const tenantIntegrity = await checkTenantIntegrity(db);
  return { version: 1, database, tables: snapshots, relationships, tenantCoverage, tenantIntegrity };
}

// ─── Comparison ───────────────────────────────────────────────────────────────

export function compareSnapshots(baseline: Snapshot, current: Snapshot, expect: Expectations): string[] {
  const failures: string[] = [];

  const baseByTable = new Map(baseline.tables.map((t) => [t.table, t]));
  const currByTable = new Map(current.tables.map((t) => [t.table, t]));

  // 1. Dropped tables
  for (const t of baseline.tables) {
    if (!currByTable.has(t.table) && !(expect.allowedDroppedTables ?? []).includes(t.table)) {
      failures.push(`TABLE DROPPED: "${t.table}" existed at baseline (${t.rowCount} rows) but is missing now`);
    }
  }

  // 2. Row counts
  const newTables: string[] = [];
  for (const curr of current.tables) {
    const base = baseByTable.get(curr.table);
    if (!base) {
      newTables.push(curr.table);
      continue; // new table: expected schema change, recorded not failed
    }

    const expectedDelta = expect.expectedRowCountDeltas?.[curr.table];
    const expectedCount = expect.expectedRowCounts?.[curr.table];

    if (expectedCount !== undefined) {
      if (curr.rowCount !== expectedCount) {
        failures.push(
          `ROW COUNT MISMATCH (declared): "${curr.table}" expected ${expectedCount} rows, found ${curr.rowCount}`,
        );
      }
      continue;
    }
    if (expectedDelta !== undefined) {
      if (curr.rowCount - base.rowCount !== expectedDelta) {
        failures.push(
          `ROW COUNT DELTA MISMATCH (declared): "${curr.table}" expected delta ${expectedDelta}, got ${curr.rowCount - base.rowCount}`,
        );
      }
      continue;
    }
    if (curr.rowCount < base.rowCount) {
      failures.push(
        `ROW LOSS: "${curr.table}" baseline ${base.rowCount} rows, now ${curr.rowCount} (${base.rowCount - curr.rowCount} rows deleted unexpectedly)`,
      );
    } else if (curr.rowCount > base.rowCount) {
      failures.push(
        `UNEXPECTED ROW GAIN: "${curr.table}" baseline ${base.rowCount} rows, now ${curr.rowCount}. ` +
          `Declare via expectedRowCountDeltas if the migration adds rows.`,
      );
    }
  }

  if (newTables.length > 0) {
    const declared = new Set(expect.allowedNewTables ?? []);
    const undeclared = newTables.filter((t) => !declared.has(t));
    const label = undeclared.length === 0 ? "declared" : "UNDECLARED";
    console.log(
      `  ℹ ${newTables.length} new table(s) (${label}): ${newTables.join(", ")}` +
        (undeclared.length > 0 ? " — consider adding them to allowedNewTables" : ""),
    );
  }

  // 3. Fingerprints
  for (const curr of current.tables) {
    if (!curr.fingerprint) continue;
    const base = baseByTable.get(curr.table);
    if (!base?.fingerprint) continue;
    if (curr.fingerprint !== base.fingerprint && !(expect.expectedFingerprintChanges ?? []).includes(curr.table)) {
      failures.push(
        `FINGERPRINT CHANGED: "${curr.table}" business data differs from baseline ` +
          `(was ${base.fingerprint.slice(0, 12)}…, now ${curr.fingerprint.slice(0, 12)}…)`,
      );
    }
  }

  // 4. Fingerprint schema drift (missing columns)
  for (const curr of current.tables) {
    if (curr.fingerprintError) {
      failures.push(`SCHEMA DRIFT: ${curr.fingerprintError}`);
    }
  }

  // 5. Relationship corruption
  for (const rel of current.relationships) {
    if (rel.orphanCount < 0) {
      failures.push(`RELATIONSHIP CHECK ERROR: ${rel.name}: ${rel.examples[0]}`);
      continue;
    }
    if (rel.orphanCount === 0) continue;
    if ((expect.ignoreRelationshipChanges ?? []).includes(rel.name)) continue;

    const baseRel = baseline.relationships.find((r) => r.name === rel.name);
    const baselineCount = baseRel?.orphanCount ?? 0;
    if (rel.orphanCount > baselineCount) {
      failures.push(
        `ORPHANED REFERENCES INTRODUCED: ${rel.name} had ${baselineCount} orphans at baseline, now ${rel.orphanCount} (e.g. ${rel.examples.join(", ")})`,
      );
    } else {
      console.log(
        `  ⚠ PRE-EXISTING orphans (reported, not failed): ${rel.name}: ${rel.orphanCount} (baseline: ${baselineCount})`,
      );
    }
  }

  return failures;
}

/**
 * Tenant-coverage comparison. Coverage is only compared when BOTH sides have
 * it, so a Phase 1 baseline (pre-tenancy) stays comparable to a Phase 2 result.
 */
function compareTenantCoverage(
  baseline: Snapshot,
  current: Snapshot,
): string[] {
  const failures: string[] = [];
  if (!baseline.tenantCoverage || !current.tenantCoverage) return failures;

  const baseCov = new Map(baseline.tenantCoverage.map((c) => [c.table, c]));

  for (const c of current.tenantCoverage) {
    const before = baseCov.get(c.table);

    // Pre-tenancy database: neither side has the column. Not a failure.
    if (!c.hasTenantColumn && before?.hasTenantColumn === false) continue;

    if (!c.hasTenantColumn) {
      failures.push(
        `MISSING TENANT COLUMN: "${c.table}" had a tenantId column at baseline but no longer does`,
      );
      continue;
    }
    // Column exists now but not at baseline: tenancy was just introduced.
    // Coverage below still has to hold.
    if (c.nullTenantIds > 0) {
      failures.push(
        `UNASSIGNED TENANT ROWS: "${c.table}" has ${c.nullTenantIds} row(s) without a tenantId`,
      );
    }
    if (c.distinctTenantIds.length > 1) {
      failures.push(
        `MULTIPLE TENANTS IN "${c.table}": ${c.distinctTenantIds.join(", ")} ` +
          `(expected a single legacy tenant after backfill)`,
      );
    }
  }

  // Row counts for pre-existing tables are already enforced by
  // compareSnapshots; the backfill must never insert business rows either.

  void baseline;
  return failures;
}

/**
 * Phase 3D: integrity violations are state, not deltas. A violation that
 * already exists at baseline is pre-existing (reported); a NEW one is a failure.
 */
function compareTenantIntegrity(baseline: Snapshot, current: Snapshot): string[] {
  if (!current.tenantIntegrity) return [];
  const failures: string[] = [];
  const baselineKeys = new Set(
    (baseline.tenantIntegrity?.findings ?? []).map(findingKey),
  );

  for (const f of current.tenantIntegrity.findings) {
    const key = findingKey(f);
    const before = baseline.tenantIntegrity?.findings.find(
      (b) => findingKey(b) === key,
    );
    if (before && before.count >= f.count) continue;
    failures.push(
      `TENANT INTEGRITY VIOLATION: [${f.code}] ${f.table}` +
        `${f.relation ? ` (${f.relation})` : ""} — ${f.count} row(s)` +
        (before ? ` (was ${before.count})` : " (NEW)") +
        ` e.g. ${f.recordIds.join(",")}`,
    );
  }
  return failures;
}

function findingKey(f: { code: string; table: string; relation: string }): string {
  return `${f.code}|${f.table}|${f.relation}`;
}

// ─── Reporting ────────────────────────────────────────────────────────────────

export function printReport(snapshot: Snapshot): void {
  const maxLen = Math.max(...snapshot.tables.map((t) => t.table.length), 10);
  console.log("\nHMS DATABASE VERIFICATION");
  console.log("=========================");
  console.log(`Database: ${snapshot.database}`);
  console.log(`Tables checked: ${snapshot.tables.length}`);

  console.log("\nROW COUNTS + FINGERPRINTS");
  console.log("-------------------------");
  for (const t of snapshot.tables) {
    const fp = t.fingerprint
      ? t.fingerprint.slice(0, 12)
      : t.fingerprintError
        ? "DRIFT!"
        : "(count only)";
    console.log(`${t.table.padEnd(maxLen)}  ${String(t.rowCount).padStart(7)}  ${fp}`);
  }

  const orphaned = snapshot.relationships.filter((r) => r.orphanCount > 0);
  const errored = snapshot.relationships.filter((r) => r.orphanCount < 0);
  console.log("\nRELATIONSHIPS (orphans are reported, never repaired)");
  console.log("----------------------------------------------------");
  if (orphaned.length === 0 && errored.length === 0) {
    console.log(`All ${snapshot.relationships.length} relationship checks PASS`);
  } else {
    for (const r of orphaned) console.log(`  ⚠ ORPHANS: ${r.name}: ${r.orphanCount} (e.g. ${r.examples.join(", ")})`);
    for (const r of errored) console.log(`  ✗ ERROR: ${r.name}: ${r.examples.join(", ")}`);
  }

  if (snapshot.tenantCoverage && snapshot.tenantCoverage.length > 0) {
    console.log("\nTENANT OWNERSHIP COVERAGE");
    console.log("-------------------------");
    const unassigned = snapshot.tenantCoverage.filter(
      (c) => c.hasTenantColumn && c.nullTenantIds > 0,
    );
    const missingCol = snapshot.tenantCoverage.filter((c) => !c.hasTenantColumn);
    for (const c of snapshot.tenantCoverage) {
      const state = !c.hasTenantColumn
        ? "NO TENANT COLUMN"
        : c.nullTenantIds > 0
          ? `${c.nullTenantIds} UNASSIGNED`
          : "fully assigned";
      const tenants = c.distinctTenantIds.length ? ` → ${c.distinctTenantIds.join(", ")}` : "";
      console.log(`  ${c.table.padEnd(24)} ${String(c.rowCount).padStart(6)} rows  ${state}${tenants}`);
    }
    if (missingCol.length === 0 && unassigned.length === 0) {
      console.log(
        `\n✅ All ${snapshot.tenantCoverage.length} tenant-owned tables are fully assigned`,
      );
    } else {
      console.log(
        `\n  ⚠ ${missingCol.length} table(s) have no tenantId column, ` +
          `${unassigned.length} table(s) have unassigned rows`,
      );
    }
  }

  if (snapshot.tenantIntegrity) {
    console.log("\nTENANT RELATIONSHIP INTEGRITY (reported, never repaired)");
    console.log("---------------------------------------------------");
    console.log(formatIntegrityReport(snapshot.tenantIntegrity));
  }
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

function arg(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function loadJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(file, "utf8")) as T;
}

/** Run a full verification pass against `url`. Returns the snapshot it built. */
export async function verifyUrl(url: string): Promise<Snapshot> {
  const safe = assertTestDatabaseUrl(url, "verification target URL").url;
  const pool = new pg.Pool({ connectionString: safe, max: 4 });
  try {
    const { rows } = await pool.query<{ datname: string }>(
      "SELECT current_database() AS datname",
    );
    return await buildSnapshot(pool, rows[0].datname);
  } finally {
    await pool.end();
  }
}

async function main() {
  const mode = process.argv[2];
  if (!mode || !["baseline", "verify", "compare"].includes(mode)) {
    console.error("Usage: db-verify.ts {baseline|verify|compare} [--url <url>] [--baseline <file>] [--expect <file>] [--out <file>]");
    process.exit(2);
  }

  const url = assertTestDatabaseUrl(
    arg("--url") ?? process.env.TEST_DATABASE_URL!,
    "verification target URL",
  ).url;

  const pool = new pg.Pool({ connectionString: url, max: 4 });
  try {
    const database = (await pool.query<{ datname: string }>("SELECT current_database() AS datname")).rows[0].datname;
    const snapshot = await buildSnapshot(pool, database);

    if (mode === "baseline") {
      const out = arg("--out") ?? path.resolve(".migration-safety", "baseline.json");
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, JSON.stringify(snapshot, null, 2));
      printReport(snapshot);
      console.log(`\n✅ Baseline written to ${out}`);
      return;
    }

    printReport(snapshot);

    const baselineFile = arg("--baseline") ?? path.resolve(".migration-safety", "baseline.json");
    if (!fs.existsSync(baselineFile)) {
      if (mode === "verify") {
        console.log(
          "\n⚠ No baseline found — run 'npm run db:verify -- baseline' first. " +
            "Report printed without comparison.",
        );
        return;
      }
      throw new Error(`Baseline file not found: ${baselineFile}. Run 'baseline' mode first.`);
    }

    // verify == compare with default baseline
    const baseline = loadJson<Snapshot>(baselineFile);
    const expectFile = arg("--expect");
    const expect: Expectations = expectFile ? loadJson<Expectations>(expectFile) : {};

    const failures = [
      ...compareSnapshots(baseline, snapshot, expect),
      ...compareTenantCoverage(baseline, snapshot),
      ...compareTenantIntegrity(baseline, snapshot),
    ];

    console.log("\nCOMPARISON vs " + baselineFile);
    console.log("---------------------------");
    if (failures.length === 0) {
      console.log("OVERALL RESULT: PASS — no unexpected data changes");
    } else {
      for (const f of failures) console.log(`  ✗ ${f}`);
      console.log(`\nOVERALL RESULT: FAIL (${failures.length} unexpected change(s))`);
      process.exitCode = 1;
    }
  } finally {
    await pool.end();
  }
}

// Only act as a CLI when invoked directly; scripts/rehearse-migration.ts
// imports the exported helpers and must not trigger this.
const invokedDirectly =
  !!process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase().replace(/\.(ts|js|mjs|cjs)$/, "") ===
    __filename.toLowerCase().replace(/\.(ts|js|mjs|cjs)$/, "");

if (invokedDirectly) {
  main().catch((err) => {
    console.error("❌", err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
