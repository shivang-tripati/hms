/**
 * Phase 3D Slice 1 — tenant integrity verifier.
 *
 * Proves every check DETECTS a real violation and does NOT report valid
 * same-tenant data. Synthetic tenants only; no production data is touched.
 * The verifier is read-only: these tests also assert it never mutates data.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { checkTenantIntegrity, TENANT_RELATIONS } from "../../scripts/tenancy-integrity";
import { createOrganization } from "@/lib/tenancy/organization";
import { resolveTenantContext } from "@/lib/tenancy/context";
import { tenantDb } from "@/lib/tenancy/repository";
import { makeTestPrisma } from "../helpers/test-db";
import {
  createCity,
  createHoldingType,
  createHsnCode,
} from "../helpers/fixtures";
import type { PrismaClient } from "@prisma/client";

let prisma: PrismaClient;
let pool: pg.Pool;

beforeAll(() => {
  prisma = makeTestPrisma();
  pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
});
afterAll(async () => {
  await pool.end();
  await prisma.$disconnect();
});

let n = 0;
const uniq = () => `ti-${Date.now().toString(36)}-${++n}`;

/** Synthetic tenant with one of each record type the verifier inspects. */
async function makeTenant(label: string) {
  const org = await createOrganization(
    { name: `TI ${label} ${uniq()}`, type: "TENANT" },
    prisma,
  );
  const user = await prisma.user.create({
    data: { email: `${uniq()}@test.local`, name: label, password: "x", role: "ADMIN" },
  });
  await prisma.organizationMembership.create({
    data: { userId: user.id, organizationId: org.id, role: "ADMIN" },
  });
  const ctx = await resolveTenantContext(user.id, prisma);
  const scoped = tenantDb(ctx);

  const city = await createCity(prisma);
  const type = await createHoldingType(prisma);
  const hsn = await createHsnCode(prisma);

  // Each synthetic tenant owns its own payable/cash ledgers. Reusing the seeded
  // GRP-AP ledger would (correctly) be reported as a CROSS_TENANT_FK violation.
  const payable = await scoped.ledger.create({
    data: {
    // Phase 3O: holdings.tenantId is NOT NULL.
    tenantId: ctx.organizationId,
      name: `TI payable ${uniq()}`,
      code: `TIL-${uniq()}`,
      type: "LIABILITY",
      isGroup: true,
      isPayable: true,
    },
  });

  const client = await scoped.client.create({
    data: { name: `TI ${label} client`, contactPerson: "c", phone: "9", address: "a", tenantId: ctx.organizationId },
  });
  const vendor = await scoped.vendor.create({
    data: { name: `TI ${label} vendor`, phone: "9", address: "a", ledgerId: payable.id, tenantId: ctx.organizationId },
  });
  const holding = await scoped.holding.create({
    data: {
      code: `TIH-${uniq()}`,
      name: `${label} holding`,
      tenantId: ctx.organizationId,
      address: "a",
      width: 1,
      height: 1,
      totalArea: 1,
      cityId: city.id,
      holdingTypeId: type.id,
      hsnCodeId: hsn.id,
      vendorId: vendor.id,
    },
  });
  const booking = await scoped.booking.create({
    data: {
      bookingNumber: `TIB-${uniq()}`,
      startDate: new Date("2026-01-01"),
      endDate: new Date("2026-01-31"),
      monthlyRate: 1,
      totalAmount: 1,
      clientId: client.id,
      holdingId: holding.id,
            tenantId: ctx.organizationId,
    },
  });
  const invoice = await scoped.invoice.create({
    data: {
      invoiceNumber: `TII-${uniq()}`,
      invoiceDate: new Date("2026-02-01"),
      dueDate: new Date("2026-03-01"),
      subtotal: 100,
      cgstRate: 9,
      sgstRate: 9,
      igstRate: 0,
      cgstAmount: 9,
      sgstAmount: 9,
      igstAmount: 0,
      totalAmount: 118,
      status: "SENT",
      clientId: client.id,
      bookingId: booking.id,
      hsnCodeId: hsn.id,
      tenantId: ctx.organizationId,
    },
  });
  const receipt = await scoped.receipt.create({
    data: {
      receiptNumber: `TIR-${uniq()}`,
      receiptDate: new Date("2026-02-05"),
      amount: 50,
      paymentMode: "CASH",
      clientId: client.id,
      invoiceId: invoice.id,
      cashBankLedgerId: payable.id,
      tenantId: ctx.organizationId,
    },
  });
  const journal = await scoped.journalEntry.create({
    data: {
      entryNumber: `TIJ-${uniq()}`,
      entryDate: new Date("2026-02-02"),
      source: "MANUAL",
      tenantId: ctx.organizationId,
    },
  });
  const journalLine = await scoped.journalLine.create({
    data: {
      journalId: journal.id,
      ledgerId: payable.id,
      tenantId: ctx.organizationId,
    },
  });
  const inspection = await scoped.inspection.create({
    data: {
      inspectionDate: new Date("2026-02-06"),
      inspectorName: `TI ${label}`,
condition: "GOOD",
      holdingId: holding.id,
      // Phase 3K: inspections.tenantId is NOT NULL.
      tenantId: ctx.organizationId,
    },
  });
const photo = await scoped.holdingPhoto.create({
    // Phase 3J: holding_photos.tenantId is NOT NULL, so the fixture states it.
    data: { url: `https://x/${uniq()}.jpg`, holdingId: holding.id, tenantId: org.id },
  });

  return { org, user, ctx, scoped, ledger: payable, client, vendor, holding, booking, invoice, receipt, journal, journalLine, inspection, photo };
}

afterEach(async () => {
  // Leave the shared test DB clean for other suites. Child-first order.
  await pool.query(
    `DELETE FROM holding_photos WHERE url LIKE 'https://x/%'`,
  );
  await pool.query(`DELETE FROM inspections WHERE "inspectorName" LIKE 'TI %'`);
  await pool.query(`DELETE FROM receipts WHERE "receiptNumber" LIKE 'TIR-%'`);
  await pool.query(`DELETE FROM invoices WHERE "invoiceNumber" LIKE 'TII-%'`);
  await pool.query(`DELETE FROM bookings WHERE "bookingNumber" LIKE 'TIB-%'`);
  await pool.query(`DELETE FROM holdings WHERE code LIKE 'TIH-%'`);
  await pool.query(`DELETE FROM vendors WHERE name LIKE 'TI %'`);
  await pool.query(`DELETE FROM clients WHERE name LIKE 'TI %'`);
  await pool.query(
    `DELETE FROM journal_lines WHERE "journalId" IN
       (SELECT id FROM journal_entries WHERE "entryNumber" LIKE 'TIJ-%')`,
  );
  await pool.query(`DELETE FROM journal_entries WHERE "entryNumber" LIKE 'TIJ-%'`);
  await pool.query(`DELETE FROM ledgers WHERE code LIKE 'TIL-%' OR name LIKE 'TI ledgerB %'`);
  // Phase 3F Slice 2: memberships are ON DELETE RESTRICT, so they must be
  // removed before the organizations that own them.
  await pool.query(
    `DELETE FROM organization_memberships WHERE "organizationId" IN
       (SELECT id FROM organizations WHERE name LIKE 'TI %')`,
  );
  await pool.query(`DELETE FROM organizations WHERE name LIKE 'TI %'`);
});

/**
 * The FK to organizations is exactly what makes UNKNOWN_TENANT hard to create.
 * Suspend trigger enforcement for the statement so the verifier's check can be
 * exercised. Disposable test DB only.
 */
async function withoutFkEnforcement(sql: string, params: unknown[]) {
  await pool.query("SET session_replication_role = replica");
  try {
    await pool.query(sql, params as never[]);
  } finally {
    await pool.query("SET session_replication_role = origin");
  }
}

function finding(report: Awaited<ReturnType<typeof checkTenantIntegrity>>, code: string, table?: string) {
  return report.findings.filter(
    (f) => f.code === code && (!table || f.table === table),
  );
}

describe("clean data produces no violations", () => {
  it("reports nothing for valid same-tenant relationships", async () => {
    const a = await makeTenant("CleanA");
    const b = await makeTenant("CleanB");
    const report = await checkTenantIntegrity(pool);

    // Scoped to the synthetic fixtures: other suites legitimately leave rows
    // behind, and this assertion is about our data being internally consistent,
    // not about global cleanliness.
    const mine = [
      a.client.id, a.vendor.id, a.holding.id, a.booking.id, a.invoice.id,
      a.receipt.id, a.inspection.id, a.photo.id,
      b.client.id, b.vendor.id, b.holding.id, b.booking.id, b.invoice.id,
      b.receipt.id, b.inspection.id, b.photo.id,
    ];
    const involvingOurs = report.findings.filter((f) =>
      f.recordIds.some((id) => mine.includes(id)),
    );
    expect(involvingOurs).toEqual([]);
  });

  it("covers 23 tenant tables and the declared relationships", async () => {
    const report = await checkTenantIntegrity(pool);
    expect(report.checkedTables).toBe(23);
    expect(report.checkedRelations).toBe(TENANT_RELATIONS.length);
  });
});

describe("each check detects a real violation", () => {
  it("NULL_TENANT_ID on a tenant-owned row", async () => {
    const t = await makeTenant("Null");
    // Phase 3U-P4/P5/P6/P7 made clients, invoices, receipts, and ledgers NOT
    // NULL, and Phase 3U-P8 removed the last nullable tenant column
    // (journal_entries). A legacy un-stamped row is therefore no longer
    // constructible through normal writes. Simulate the pre-migration database
    // state on this disposable test DB: relax the constraint, plant the legacy
    // row, and restore the constraint in finally. Assertions are unchanged.
    await pool.query(`ALTER TABLE journal_entries ALTER COLUMN "tenantId" DROP NOT NULL`);
    try {
      await pool.query(`UPDATE journal_entries SET "tenantId" = NULL WHERE id = $1`, [t.journal.id]);
      const report = await checkTenantIntegrity(pool);
      const f = finding(report, "NULL_TENANT_ID", "journal_entries");
      expect(f.length).toBe(1);
      // The row is reported by id; other suites may have left rows of their own.
      expect(f[0].recordIds).toContain(t.journal.id);
      expect(f[0].count).toBeGreaterThanOrEqual(1);
    } finally {
      await pool.query(`UPDATE journal_entries SET "tenantId" = $2 WHERE id = $1`, [
        t.journal.id,
        t.org.id,
      ]);
      await pool.query(`ALTER TABLE journal_entries ALTER COLUMN "tenantId" SET NOT NULL`);
    }
  });

  it("UNKNOWN_TENANT when tenantId points at a missing organization", async () => {
    const t = await makeTenant("Unknown");
    await withoutFkEnforcement(
      `UPDATE clients SET "tenantId" = 'org-that-does-not-exist' WHERE id = $1`,
      [t.client.id],
    );
    const report = await checkTenantIntegrity(pool);
    expect(finding(report, "UNKNOWN_TENANT", "clients").length).toBe(1);
  });

  it("NON_TENANT_OWNER when tenantId references a RESELLER", async () => {
    const t = await makeTenant("Reseller");
    const reseller = await createOrganization(
      { name: `TI ResellerOrg ${uniq()}`, type: "RESELLER" },
      prisma,
    );
    await pool.query(`UPDATE clients SET "tenantId" = $2 WHERE id = $1`, [
      t.client.id,
      reseller.id,
    ]);
    const report = await checkTenantIntegrity(pool);
    expect(finding(report, "NON_TENANT_OWNER", "clients").length).toBe(1);
  });

  it("CROSS_TENANT_FK when a child points at another tenant's parent", async () => {
    const a = await makeTenant("FkA");
    const b = await makeTenant("FkB");
    // Tenant A's invoice referencing Tenant B's booking.
    await pool.query(`UPDATE invoices SET "bookingId" = $2 WHERE id = $1`, [
      a.invoice.id,
      b.booking.id,
    ]);
    const report = await checkTenantIntegrity(pool);
    const f = finding(report, "CROSS_TENANT_FK", "invoices").find((x) =>
      x.relation === "bookingId -> bookings",
    );
    expect(f).toBeDefined();
    expect(f!.recordIds).toContain(a.invoice.id);
    expect(f!.tenantIds.length).toBeGreaterThan(0);
  });

  it("CROSS_TENANT_FK on ledger references (receipt -> ledger)", async () => {
    const a = await makeTenant("LedA");
    const b = await makeTenant("LedB");
    const bLedger = await b.scoped.ledger.create({
      data: { name: `TI ledgerB ${uniq()}`, code: `TIL-${uniq()}`, type: "ASSET", isCash: true, tenantId: b.ctx.organizationId },
    });
    await pool.query(`UPDATE receipts SET "cashBankLedgerId" = $2 WHERE id = $1`, [
      a.receipt.id,
      bLedger.id,
    ]);
    const report = await checkTenantIntegrity(pool);
    const f = finding(report, "CROSS_TENANT_FK", "receipts").find((x) =>
      x.relation === "cashBankLedgerId -> ledgers",
    );
    expect(f).toBeDefined();
  });

  it("UNTENANTED_PARENT when a tenant-owned child references an un-tenanted parent", async () => {
    const t = await makeTenant("Unten");
    // Phase 3U-P8 removed the last nullable tenant column, so an un-owned
    // parent is unreachable through normal writes. Simulate the pre-migration
    // database state on this disposable DB and restore the constraint in
    // finally; the assertion is unchanged.
    await pool.query(`ALTER TABLE journal_entries ALTER COLUMN "tenantId" DROP NOT NULL`);
    try {
      await pool.query(`UPDATE journal_entries SET "tenantId" = NULL WHERE id = $1`, [t.journal.id]);
      const report = await checkTenantIntegrity(pool);
      const f = finding(report, "UNTENANTED_PARENT", "journal_lines").find((x) =>
        x.relation === "journalId -> journal_entries",
      );
      expect(f).toBeDefined();
    } finally {
      await pool.query(`UPDATE journal_entries SET "tenantId" = $2 WHERE id = $1`, [
        t.journal.id,
        t.org.id,
      ]);
      await pool.query(`ALTER TABLE journal_entries ALTER COLUMN "tenantId" SET NOT NULL`);
    }
  });

  it("checks financial references (invoice, receipt, payment, journal line)", async () => {
    // The relationship table must include the documented financial edges.
    const edges = new Set(TENANT_RELATIONS.map((r) => `${r.child}.${r.column}->${r.parent}`));
    for (const e of [
      "invoices.clientId->clients",
      "invoices.bookingId->bookings",
      "receipts.invoiceId->invoices",
      "receipts.cashBankLedgerId->ledgers",
      "payments.vendorId->vendors",
      "payments.cashBankLedgerId->ledgers",
      "journal_lines.journalId->journal_entries",
      "journal_lines.ledgerId->ledgers",
      "invoice_items.invoiceId->invoices",
    ]) {
      expect(edges.has(e), e).toBe(true);
    }
  });
});

describe("the verifier is read-only and deterministic", () => {
  it("does not modify any data", async () => {
    const t = await makeTenant("ReadOnly");
    const before = await pool.query(
      `SELECT (SELECT count(*) FROM clients) c, (SELECT count(*) FROM bookings) b,
              (SELECT count(*) FROM invoices) i, (SELECT count(*) FROM receipts) r,
              (SELECT count(*) FROM organizations) o`,
    );
    await checkTenantIntegrity(pool);
    const after = await pool.query(
      `SELECT (SELECT count(*) FROM clients) c, (SELECT count(*) FROM bookings) b,
              (SELECT count(*) FROM invoices) i, (SELECT count(*) FROM receipts) r,
              (SELECT count(*) FROM organizations) o`,
    );
    expect(after.rows[0]).toEqual(before.rows[0]);
    expect(t.org.id).toBeTruthy();
  });

  it("produces stable ordering across runs", async () => {
    const a = await makeTenant("Det1");
    const b = await makeTenant("Det2");
    await pool.query(`UPDATE bookings SET "clientId" = $2 WHERE id = $1`, [
      a.booking.id,
      b.client.id,
    ]);
    const r1 = await checkTenantIntegrity(pool);
    const r2 = await checkTenantIntegrity(pool);
    expect(JSON.stringify(r1.findings)).toBe(JSON.stringify(r2.findings));
  });

  it("does not leak business values, only ids", async () => {
    const t = await makeTenant("Privacy");
    await withoutFkEnforcement(
      `UPDATE clients SET "tenantId" = 'org-that-does-not-exist' WHERE id = $1`,
      [t.client.id],
    );
    const report = await checkTenantIntegrity(pool);
    const serialized = JSON.stringify(report.findings);
    expect(serialized).toContain(t.client.id);
    expect(serialized).not.toContain("TI Privacy");
    expect(serialized).not.toContain("@test.local");
  });
});
