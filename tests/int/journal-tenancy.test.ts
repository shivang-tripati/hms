/**
 * Phase 3E Slice 1 — adversarial journal tests.
 *
 * Two synthetic tenants. Proves the journal path cannot be used to read or
 * write another tenant's financial records, and that every journal entry and
 * LINE carries tenant ownership (the Phase 3D gap: nested `lines.create` rows
 * were written with a NULL tenantId).
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import {
  createInvoiceJournal,
  createPaymentJournal,
  createReceiptJournal,
} from "@/lib/accounting";
import { TenantScopeError } from "@/lib/tenancy/scoped-delegate";
import { SystemAccountManager } from "@/lib/system-accounts";
import { makeTestPrisma } from "../helpers/test-db";
import {
  createCity,
  createHolding,
  createHoldingType,
  createHsnCode,
  createTestTenant,
  cashLedgerId,
} from "../helpers/fixtures";

let prisma: PrismaClient;

beforeAll(() => {
  prisma = makeTestPrisma();
});
afterAll(async () => {
  await prisma.$disconnect();
});

type Tenant = Awaited<ReturnType<typeof createTestTenant>>;
const built: Tenant[] = [];

async function makeTenant(): Promise<{
  T: Tenant;
  invoiceId: string;
  receiptId: string;
  paymentId: string;
  otherInvoiceId: string;
}> {
  const T = await createTestTenant(prisma);
  built.push(T);

  // Provision this tenant's own chart of accounts.
  await SystemAccountManager.getAccounts(
    ["SALES", "CGST", "SGST", "IGST"],
    T.db as never,
    T.orgId,
  );
  const cash = await cashLedgerId(T.db);
  // Vendor needs its own payable ledger; create one for THIS tenant.
  const payableLedger = (
    await T.db.ledger.create({
      data: {
        name: `JE-AP-${Date.now()}`,
        code: `JEAP-${Date.now()}${Math.random().toString(36).slice(2, 6)}`,
        type: "LIABILITY",
        isPayable: true,
        // Phase 3U-P7: ledgers.tenantId is NOT NULL.
        tenantId: T.orgId,
      },
    })
  ).id;

  const city = await createCity(prisma);
  const type = await createHoldingType(prisma);
  const hsn = await createHsnCode(prisma);
  const holding = await createHolding(T.db, {
    tenantId: T.orgId,
    cityId: city.id,
    holdingTypeId: type.id,
    hsnCodeId: hsn.id,
  } as never);

  const client = await T.db.client.create({
    data: { name: `JE-C-${Date.now()}`, contactPerson: "c", phone: "9", address: "a", tenantId: T.orgId },
  });
  const booking = await T.db.booking.create({
    data: {
    // Phase 3M: tenantId is NOT NULL on this model.
    tenantId: T.orgId,
      bookingNumber: `JEB-${Date.now()}${Math.random().toString(36).slice(2, 6)}`,
      startDate: new Date("2026-01-01"),
      endDate: new Date("2026-01-31"),
      monthlyRate: 1,
      totalAmount: 1,
      clientId: client.id,
      holdingId: holding.id,
    },
  });
  const invoice = await T.db.invoice.create({
    data: {
      invoiceNumber: `JEI-${Date.now()}${Math.random().toString(36).slice(2, 6)}`,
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
      tenantId: T.orgId,
    },
  });
  const receipt = await T.db.receipt.create({
    data: {
      receiptNumber: `JER-${Date.now()}${Math.random().toString(36).slice(2, 6)}`,
      receiptDate: new Date("2026-02-05"),
      amount: 50,
      paymentMode: "CASH",
      clientId: client.id,
      invoiceId: invoice.id,
      cashBankLedgerId: cash,
      tenantId: T.orgId,
    },
  });
  const vendor = await T.db.vendor.create({
    data: {
    // Phase 3M: tenantId is NOT NULL on this model.
    tenantId: T.orgId,
      name: `JE-V-${Date.now()}`,
      phone: "9",
      address: "a",
      ledgerId: payableLedger,
    },
  });
  const payment = await T.db.payment.create({
    data: {
    // Phase 3M: tenantId is NOT NULL on this model.
    tenantId: T.orgId,
      paymentNumber: `JEP-${Date.now()}${Math.random().toString(36).slice(2, 6)}`,
      paymentDate: new Date("2026-02-10"),
      amount: 75,
      paymentMode: "CASH",
      vendorId: vendor.id,
      cashBankLedgerId: cash,
    },
  });

  return {
    T,
    invoiceId: invoice.id,
    receiptId: receipt.id,
    paymentId: payment.id,
    otherInvoiceId: "",
  };
}

describe("journal tenant scoping (Phase 3E Slice 1)", () => {
  it("refuses to journal another tenant's invoice", async () => {
    const a = await makeTenant();
    const b = await makeTenant();

    await expect(createInvoiceJournal(a.invoiceId, b.T.db, b.T.ctx)).rejects.toThrow(
      TenantScopeError,
    );

    // Nothing was written for tenant A either.
    const j = await prisma.journalEntry.findFirst({ where: { sourceId: a.invoiceId } });
    expect(j).toBeNull();
  });

  it("refuses to journal another tenant's receipt", async () => {
    const a = await makeTenant();
    const b = await makeTenant();

    await expect(createReceiptJournal(a.receiptId, b.T.db, b.T.ctx)).rejects.toThrow(
      TenantScopeError,
    );
    expect(
      await prisma.journalEntry.findFirst({ where: { sourceId: a.receiptId } }),
    ).toBeNull();
  });

  it("refuses to journal another tenant's payment", async () => {
    const a = await makeTenant();
    const b = await makeTenant();

    await expect(createPaymentJournal(a.paymentId, b.T.db, b.T.ctx)).rejects.toThrow(
      TenantScopeError,
    );
    expect(
      await prisma.journalEntry.findFirst({ where: { sourceId: a.paymentId } }),
    ).toBeNull();
  });

  it("rejects an unverified tenant context", async () => {
    const a = await makeTenant();
    await expect(
      createInvoiceJournal(a.invoiceId, a.T.db, "org-id" as never),
    ).rejects.toThrow(/verified tenant context/i);
  });

  it("stamps the journal ENTRY with the tenant", async () => {
    const a = await makeTenant();
    const j = await createInvoiceJournal(a.invoiceId, a.T.db, a.T.ctx);
    expect(j.tenantId).toBe(a.T.orgId);
  });

  it("stamps every journal LINE with the tenant (the Phase 3D NULL gap)", async () => {
    const a = await makeTenant();
    const j = await createInvoiceJournal(a.invoiceId, a.T.db, a.T.ctx);

    const lines = await prisma.journalLine.findMany({ where: { journalId: j.id } });
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) {
      expect(line.tenantId, `line ${line.id} has no tenant`).toBe(a.T.orgId);
    }
  });

  it("stamps receipt and payment journal lines too", async () => {
    const a = await makeTenant();
    const rj = await createReceiptJournal(a.receiptId, a.T.db, a.T.ctx);
    const pj = await createPaymentJournal(a.paymentId, a.T.db, a.T.ctx);

    for (const jid of [rj.id, pj.id]) {
      const lines = await prisma.journalLine.findMany({ where: { journalId: jid } });
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        expect(line.tenantId).toBe(a.T.orgId);
      }
    }
  });

  it("keeps the entry balanced after the refactor", async () => {
    const a = await makeTenant();
    const j = await createInvoiceJournal(a.invoiceId, a.T.db, a.T.ctx);
    const lines = await prisma.journalLine.findMany({ where: { journalId: j.id } });
    const dr = lines.reduce((s, l) => s + Number(l.debit ?? 0), 0);
    const cr = lines.reduce((s, l) => s + Number(l.credit ?? 0), 0);
    expect(Math.abs(dr - cr)).toBeLessThanOrEqual(0.01);
  });

  it("does not reuse another tenant's client ledger", async () => {
    const a = await makeTenant();
    const b = await makeTenant();
    await createInvoiceJournal(a.invoiceId, a.T.db, a.T.ctx);

    // Tenant A's AR ledger, obtained directly.
    const aLedger = await prisma.ledger.findFirstOrThrow({
      where: { tenantId: a.T.orgId, isReceivable: true, isGroup: false },
    });
    expect(aLedger.tenantId).toBe(a.T.orgId);

    // Tenant B journals their own invoice; B must get B's own ledger.
    await createInvoiceJournal(b.invoiceId, b.T.db, b.T.ctx);
    const bLedger = await prisma.ledger.findFirstOrThrow({
      where: { tenantId: b.T.orgId, isReceivable: true, isGroup: false },
    });
    expect(bLedger.tenantId).toBe(b.T.orgId);
    expect(bLedger.id).not.toBe(aLedger.id);
  });

  it("each tenant gets its own system accounts", async () => {
    const a = built[0];
    const b = built[1];
    const aSales = await prisma.ledger.findFirst({
      where: { tenantId: a!.orgId, code: "SYS-SALES" },
    });
    const bSales = await prisma.ledger.findFirst({
      where: { tenantId: b!.orgId, code: "SYS-SALES" },
    });
    expect(aSales).not.toBeNull();
    expect(bSales).not.toBeNull();
    expect(bSales!.id).not.toBe(aSales!.id);
  });
});
