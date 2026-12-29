/**
 * Tenant data-integrity checks (Phase 3D, Slice 1).
 *
 * READ-ONLY. Never modifies data. Every finding is reported, never repaired.
 *
 * Checks:
 *   1. NULL_TENANT_ID      - tenant-owned row with no tenantId
 *   2. UNKNOWN_TENANT      - tenantId references a missing organization
 *   3. NON_TENANT_OWNER    - tenantId references a RESELLER / SUSPENDED org
 *   4. CROSS_TENANT_FK     - child and parent have different (non-null) tenantIds
 *   5. UNTENANTED_PARENT   - child is tenant-owned, referenced parent has NULL tenantId
 *
 * Shared reference data (cities, holding_types, hsn_codes) and identity
 * (users) are deliberately excluded: they have no tenant by design.
 *
 * Output is deterministic: findings are sorted and example IDs are capped.
 */

import type pg from "pg";

export type TenantFinding = {
  code:
    | "NULL_TENANT_ID"
    | "UNKNOWN_TENANT"
    | "NON_TENANT_OWNER"
    | "CROSS_TENANT_FK"
    | "UNTENANTED_PARENT";
  table: string;
  /** Relationship name, or "" for table-level checks. */
  relation: string;
  /** Row identifiers involved, capped. Never business values. */
  recordIds: string[];
  count: number;
  /** Conflicting tenant ids, for FK mismatches. */
  tenantIds: string[];
};

export type IntegrityReport = {
  checkedTables: number;
  checkedRelations: number;
  findings: TenantFinding[];
  byCode: Record<string, number>;
};

/** Tenant-owned tables, using their physical (snake_case) names. */
export const TENANT_TABLES = [
  "advertisements", "bookings", "clients", "company_settings", "holding_photos",
  "holdings", "inspection_photos", "inspections", "invoice_items", "invoices",
  "journal_entries", "journal_lines", "ledgers", "location_suggestions",
  "maintenance_records", "ownership_contracts", "payments", "receipts",
  "suggestion_photos", "task_execution_photos", "task_executions", "tasks",
  "vendors",
] as const;

/**
 * Tenant-owned parent/child relationships that must agree.
 * Both sides are tenant-owned; shared reference and identity columns are omitted.
 */
export const TENANT_RELATIONS: Array<{
  child: string;
  column: string;
  parent: string;
}> = [
  { child: "bookings", column: "clientId", parent: "clients" },
  { child: "bookings", column: "holdingId", parent: "holdings" },
  { child: "advertisements", column: "bookingId", parent: "bookings" },
  { child: "invoice_items", column: "invoiceId", parent: "invoices" },
  { child: "invoice_items", column: "bookingId", parent: "bookings" },
  { child: "invoices", column: "clientId", parent: "clients" },
  { child: "invoices", column: "bookingId", parent: "bookings" },
  { child: "invoices", column: "journalEntryId", parent: "journal_entries" },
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
  { child: "tasks", column: "bookingId", parent: "bookings" },
  { child: "tasks", column: "holdingId", parent: "holdings" },
  { child: "tasks", column: "advertisementId", parent: "advertisements" },
  { child: "inspections", column: "holdingId", parent: "holdings" },
  { child: "maintenance_records", column: "holdingId", parent: "holdings" },
  { child: "ownership_contracts", column: "holdingId", parent: "holdings" },
  { child: "ownership_contracts", column: "vendorId", parent: "vendors" },
  { child: "clients", column: "ledgerId", parent: "ledgers" },
  { child: "vendors", column: "ledgerId", parent: "ledgers" },
  { child: "holdings", column: "vendorId", parent: "vendors" },
  { child: "location_suggestions", column: "holdingId", parent: "holdings" },
  { child: "holding_photos", column: "holdingId", parent: "holdings" },
  { child: "inspection_photos", column: "inspectionId", parent: "inspections" },
  { child: "task_execution_photos", column: "executionId", parent: "task_executions" },
  { child: "suggestion_photos", column: "suggestionId", parent: "location_suggestions" },
];

/**
 * Cap on example ids stored per finding. `count` is always the TRUE total; the
 * ids are only a sample (bounded, ordered by id) so a large legacy backlog
 * cannot blow up a report or the JSON snapshot.
 */
const EXAMPLE_LIMIT = 25;

function cap(ids: string[]): string[] {
  return ids.slice(0, EXAMPLE_LIMIT).sort();
}

export async function checkTenantIntegrity(db: pg.Pool): Promise<IntegrityReport> {
  const findings: TenantFinding[] = [];

  const existing = new Set<string>();
  for (const t of await tablesOf(db)) existing.add(t);
  const present = TENANT_TABLES.filter((t) => existing.has(t));

  // 1. NULL tenantId -----------------------------------------------------
  for (const table of present) {
    const { rows } = await db.query<{ n: string; ids: string[] }>(
      `SELECT count(*)::text AS n,
              (array_agg("id"::text))[1:3] AS ids
         FROM "${table}" WHERE "tenantId" IS NULL`,
    );
    const count = Number(rows[0].n);
    if (count > 0) {
      const ex = await db.query<{ id: string }>(
        `SELECT "id"::text FROM "${table}" WHERE "tenantId" IS NULL ORDER BY "id" LIMIT ${EXAMPLE_LIMIT}`,
      );
      findings.push({
        code: "NULL_TENANT_ID",
        table,
        relation: "",
        recordIds: cap(ex.rows.map((r) => r.id)),
        count,
        tenantIds: [],
      });
    }
  }

  // 2/3. tenantId points at a missing, non-TENANT or SUSPENDED organization.
  for (const table of present) {
    for (const [code, predicate] of [
      ["UNKNOWN_TENANT", `o.id IS NULL`],
      ["NON_TENANT_OWNER", `(o.id IS NOT NULL AND (o.type <> 'TENANT' OR o.status <> 'ACTIVE'))`],
    ] as const) {
      const { rows } = await db.query<{ n: string }>(
        `SELECT count(*)::text AS n
           FROM "${table}" c
           LEFT JOIN organizations o ON o.id = c."tenantId"
          WHERE c."tenantId" IS NOT NULL AND ${predicate}`,
      );
      const count = Number(rows[0].n);
      if (count === 0) continue;
      const ex = await db.query<{ id: string }>(
        `SELECT c."id"::text FROM "${table}" c
           LEFT JOIN organizations o ON o.id = c."tenantId"
          WHERE c."tenantId" IS NOT NULL AND ${predicate}
          ORDER BY c."id" LIMIT ${EXAMPLE_LIMIT}`,
      );
      findings.push({
        code,
        table,
        relation: "",
        recordIds: cap(ex.rows.map((r) => r.id)),
        count,
        tenantIds: [],
      });
    }
  }

  // 4/5. Cross-tenant and un-tenanted foreign keys.
  let checkedRelations = 0;
  for (const rel of TENANT_RELATIONS) {
    const ct = rel.child;
    const pt = rel.parent;
    if (!existing.has(ct) || !existing.has(pt)) continue;
    checkedRelations++;

    const cross = await db.query<{ n: string; ids: string[]; tids: string[] }>(
      `SELECT count(*)::text AS n,
              (array_agg(c."id"::text))[1:3] AS ids,
              (array_agg(DISTINCT c."tenantId"))[1:3] AS tids
         FROM "${ct}" c
         JOIN "${pt}" p ON p."id" = c."${rel.column}"
        WHERE c."${rel.column}" IS NOT NULL
          AND c."tenantId" IS NOT NULL
          AND p."tenantId" IS NOT NULL
          AND c."tenantId" <> p."tenantId"`,
    );
    if (Number(cross.rows[0].n) > 0) {
      findings.push({
        code: "CROSS_TENANT_FK",
        table: ct,
        relation: `${rel.column} -> ${pt}`,
        recordIds: cap(cross.rows[0].ids ?? []),
        count: Number(cross.rows[0].n),
        tenantIds: cap(cross.rows[0].tids ?? []),
      });
    }

    const untenanted = await db.query<{ n: string }>(
      `SELECT count(*)::text AS n
         FROM "${ct}" c
         JOIN "${pt}" p ON p."id" = c."${rel.column}"
        WHERE c."${rel.column}" IS NOT NULL
          AND c."tenantId" IS NOT NULL
          AND p."tenantId" IS NULL`,
    );
    if (Number(untenanted.rows[0].n) > 0) {
      const ex = await db.query<{ id: string }>(
        `SELECT c."id"::text FROM "${ct}" c
           JOIN "${pt}" p ON p."id" = c."${rel.column}"
          WHERE c."${rel.column}" IS NOT NULL
            AND c."tenantId" IS NOT NULL AND p."tenantId" IS NULL
          ORDER BY c."id" LIMIT ${EXAMPLE_LIMIT}`,
      );
      findings.push({
        code: "UNTENANTED_PARENT",
        table: ct,
        relation: `${rel.column} -> ${pt}`,
        recordIds: cap(ex.rows.map((r) => r.id)),
        count: Number(untenanted.rows[0].n),
        tenantIds: [],
      });
    }
  }

  // Deterministic ordering.
  findings.sort(
    (a, b) =>
      a.code.localeCompare(b.code) ||
      a.table.localeCompare(b.table) ||
      a.relation.localeCompare(b.relation),
  );

  const byCode: Record<string, number> = {};
  for (const f of findings) byCode[f.code] = (byCode[f.code] ?? 0) + f.count;

  return {
    checkedTables: present.length,
    checkedRelations,
    findings,
    byCode,
  };
}

async function tablesOf(db: pg.Pool): Promise<string[]> {
  const { rows } = await db.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema='public' AND table_type='BASE TABLE'`,
  );
  return rows.map((r) => r.table_name);
}

/** Human-readable, CI-friendly rendering. */
export function formatIntegrityReport(r: IntegrityReport): string {
  const lines: string[] = [];
  lines.push(`Tenant-owned tables checked:   ${r.checkedTables}`);
  lines.push(`Tenant relationships checked:  ${r.checkedRelations}`);
  if (r.findings.length === 0) {
    lines.push("");
    lines.push("OK - no tenant integrity violations found.");
    return lines.join("\n");
  }
  lines.push("");
  lines.push("TENANT INTEGRITY VIOLATIONS");
  lines.push("--------------------------");
  for (const f of r.findings) {
    const rel = f.relation ? ` (${f.relation})` : "";
    const tids = f.tenantIds.length ? ` tenants=${f.tenantIds.join(",")}` : "";
    lines.push(
      `  [${f.code}] ${f.table}${rel}: ${f.count} row(s)${tids} e.g. ${f.recordIds.join(",")}`,
    );
  }
  lines.push("");
  lines.push("These are REPORTED, never repaired. Fix the source data before");
  lines.push("adding NOT NULL or composite foreign keys.");
  return lines.join("\n");
}