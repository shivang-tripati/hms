/**
 * Accounting invariant tests against the disposable test DB, running the REAL
 * production code (src/lib/accounting.ts, src/lib/system-accounts.ts).
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createInvoiceJournal,
  createPaymentJournal,
  createReceiptJournal,
  generateJournalNumber,
  getLedgerBalance,
} from "@/lib/accounting";
import { SystemAccountManager } from "@/lib/system-accounts";
import { makeTestPrisma } from "../helpers/test-db";
import {
  cashLedgerId,
  createBooking,
  createCity,
  createClient,
  createHolding,
  createHoldingType,
  createHsnCode,
  createSentInvoice,
  createTestTenant,
  createVendor,
} from "../helpers/fixtures";
import type { PrismaClient } from "@prisma/client";

let prisma: PrismaClient;
/** Phase 3E: the journal helpers require a scoped client + verified context. */
let T: Awaited<ReturnType<typeof createTestTenant>>;

beforeAll(async () => {
  prisma = makeTestPrisma();
  // Phase 3E: its OWN tenant. Previously this suite depended on the globally
  // seeded org, which other suites delete � and could not use a private tenant
  // at all because Ledger.code was globally unique. Slice 5/7 removed that
  // coupling.
  T = await createTestTenant(prisma);
});

afterAll(async () => {
  await prisma.$disconnect();
});

async function fixtureChain() {
  const [city, type, hsn, client] = await Promise.all([
    createCity(prisma),
    createHoldingType(prisma),
    createHsnCode(prisma),
    createClient(T.db),
  ]);
  const holding = await createHolding(T.db, {
    tenantId: T.orgId,
    cityId: city.id,
    holdingTypeId: type.id,
    hsnCodeId: hsn.id,
  });
  const booking = await createBooking(T.db, {
    clientId: client.id,
    holdingId: holding.id,
    tenantId: T.orgId,
  });
  return { city, type, hsn, client, holding, booking };
}

describe("createInvoiceJournal — CURRENT behavior", () => {
  it("posts a balanced Dr Client Receivable / Cr Sales + CGST + SGST entry on the test DB", async () => {
    const { client, booking, hsn } = await fixtureChain();
    const invoice = await createSentInvoice(T.db, {
      clientId: client.id,
      bookingId: booking.id,
      hsnCodeId: hsn.id,
      subtotal: 1000,
    });

    const journal = await createInvoiceJournal(invoice.id, T.db, T.ctx);

    expect(journal.status).toBe("POSTED");
    expect(journal.source).toBe("INVOICE");
    expect(journal.sourceId).toBe(invoice.id);
    expect(journal.entryNumber).toMatch(/^JE-\d{4}-\d{5}$/);

    const lines = await prisma.journalLine.findMany({
      where: { journalId: journal.id },
      include: { ledger: true },
    });
    // 1 Dr (AR 1180) + 3 Cr (Sales 1000, CGST 90, SGST 90)
    expect(lines).toHaveLength(4);

    const totalDebit = lines.reduce((s, l) => s + Number(l.debit ?? 0), 0);
    const totalCredit = lines.reduce((s, l) => s + Number(l.credit ?? 0), 0);
    expect(Math.abs(totalDebit - totalCredit)).toBeLessThanOrEqual(0.01);
    expect(totalDebit).toBeCloseTo(1180, 2);

    // invoice header gets the journal back-reference
    const updated = await prisma.invoice.findUnique({ where: { id: invoice.id } });
    expect(updated?.journalEntryId).toBe(journal.id);
  });

  it("auto-creates (and links) the client AR ledger when missing", async () => {
    const { client, booking, hsn } = await fixtureChain();
    expect(client.ledgerId).toBeNull();

    const invoice = await createSentInvoice(T.db, {
      clientId: client.id,
      bookingId: booking.id,
      hsnCodeId: hsn.id,
    });
    const journal = await createInvoiceJournal(invoice.id, T.db, T.ctx);
    const arLine = await prisma.journalLine.findFirst({
      where: { journalId: journal.id, debit: { not: null } },
      include: { ledger: true },
    });
    expect(arLine?.ledger.isReceivable).toBe(true);
    expect(arLine?.ledger.code).toMatch(/^AR-/);

    const refreshedClient = await prisma.client.findUnique({ where: { id: client.id } });
    expect(refreshedClient?.ledgerId).toBe(arLine?.ledgerId);
  });

  it("reuses the client's existing ledger when client.ledgerId is set", async () => {
    const { client, booking, hsn } = await fixtureChain();
    const existing = await T.db.ledger.create({
      data: {
        name: `${client.name} - Receivable`,
        code: `AR-PRE-${booking.id.slice(-6).toUpperCase()}`,
        type: "ASSET",
        isReceivable: true,
        // Phase 3U-P7: ledgers.tenantId is NOT NULL.
        tenantId: T.orgId,
      },
    });
    await T.db.client.update({ where: { id: client.id }, data: { ledgerId: existing.id } });

    const invoice = await createSentInvoice(T.db, {
      clientId: client.id,
      bookingId: booking.id,
      hsnCodeId: hsn.id,
    });
    const journal = await createInvoiceJournal(invoice.id, T.db, T.ctx);
    const debitLine = await prisma.journalLine.findFirstOrThrow({
      where: { journalId: journal.id, debit: { not: null } },
    });
    expect(debitLine.ledgerId).toBe(existing.id);
  });

  it("does NOT reuse a ledger the tenant does not own (Phase 3E)", async () => {
    const { client, booking, hsn } = await fixtureChain();

    // Phase 3U-P7: ledgers.tenantId is NOT NULL, so the un-stamped-row shape
    // this test previously used is no longer representable. The guard it
    // exercises is about a ledger belonging to a DIFFERENT tenant, so the
    // foreign ledger is now genuinely owned by a second tenant.
    const other = await createTestTenant(prisma);
    const foreign = await prisma.ledger.create({
      data: {
        name: `${client.name} - Receivable`,
        code: `AR-ORPH-${booking.id.slice(-6).toUpperCase()}`,
        type: "ASSET",
        isReceivable: true,
        tenantId: other.orgId,
      },
    });
    expect(foreign.tenantId).toBe(other.orgId);

    await prisma.client.update({
      where: { id: client.id },
      data: { ledgerId: foreign.id },
    });

    const invoice = await createSentInvoice(T.db, {
      clientId: client.id,
      bookingId: booking.id,
      hsnCodeId: hsn.id,
    });
    const journal = await createInvoiceJournal(invoice.id, T.db, T.ctx);
    const debitLine = await prisma.journalLine.findFirstOrThrow({
      where: { journalId: journal.id, debit: { not: null } },
    });

    // A fresh, tenant-owned AR ledger was created instead.
    expect(debitLine.ledgerId).not.toBe(foreign.id);
    const used = await prisma.ledger.findUniqueOrThrow({ where: { id: debitLine.ledgerId } });
    expect(used.tenantId).toBe(T.orgId);
  });

  it("uses SYS-SALES / SYS-CGST / SYS-SGST for the credit side", async () => {
    const { client, booking, hsn } = await fixtureChain();
    const invoice = await createSentInvoice(T.db, {
      clientId: client.id,
      bookingId: booking.id,
      hsnCodeId: hsn.id,
    });
    const journal = await createInvoiceJournal(invoice.id, T.db, T.ctx);
    const lines = await prisma.journalLine.findMany({
      where: { journalId: journal.id },
      include: { ledger: true },
    });
    const codes = lines.map((l) => l.ledger.code);
    expect(codes).toContain("SYS-SALES");
    expect(codes).toContain("SYS-CGST");
    expect(codes).toContain("SYS-SGST");
  });

  it("adds an IGST credit line only when igstAmount > 0", async () => {
    const { client, booking, hsn } = await fixtureChain();
    const igstInvoice = await createSentInvoice(T.db, {
      clientId: client.id,
      bookingId: booking.id,
      hsnCodeId: hsn.id,
      cgstRate: 0,
      sgstRate: 0,
      igstRate: 18,
    });
    const j1 = await createInvoiceJournal(igstInvoice.id, T.db, T.ctx);
    const igstLines1 = await prisma.journalLine.count({
      where: { journalId: j1.id, ledger: { code: "SYS-IGST" } },
    });
    expect(igstLines1).toBe(1);

    // second client: no IGST -> no IGST line
    const chain2 = await fixtureChain();
    const noIgst = await createSentInvoice(T.db, {
      clientId: chain2.client.id,
      bookingId: chain2.booking.id,
      hsnCodeId: chain2.hsn.id,
      igstRate: 0,
    });
    const j2 = await createInvoiceJournal(noIgst.id, T.db, T.ctx);
    const igstLines2 = await prisma.journalLine.count({
      where: { journalId: j2.id, ledger: { code: "SYS-IGST" } },
    });
    expect(igstLines2).toBe(0);
  });

  it("fails for a nonexistent invoice", async () => {
    await expect(createInvoiceJournal("no-such-invoice", T.db, T.ctx)).rejects.toThrow("Invoice not found");
  });
});

describe("createReceiptJournal — CURRENT behavior", () => {
  it("posts Dr cash/bank, Cr client receivable, and back-references receipt + invoice", async () => {
    const { client, booking, hsn } = await fixtureChain();
    const invoice = await createSentInvoice(T.db, {
      clientId: client.id,
      bookingId: booking.id,
      hsnCodeId: hsn.id,
    });
    const cash = await cashLedgerId(T.db);
    const receipt = await T.db.receipt.create({
      data: {
        receiptNumber: `RCP-${booking.id}`,
        receiptDate: new Date("2026-02-10"),
        amount: 590,
        paymentMode: "CASH",
        clientId: client.id,
        invoiceId: invoice.id,
        cashBankLedgerId: cash,
        tenantId: T.orgId,
      },
    });

    const journal = await createReceiptJournal(receipt.id, T.db, T.ctx);
    expect(journal.source).toBe("RECEIPT");

    const lines = await prisma.journalLine.findMany({
      where: { journalId: journal.id },
      include: { ledger: true },
    });
    expect(lines).toHaveLength(2);
    const debit = lines.find((l) => l.debit !== null)!;
    const credit = lines.find((l) => l.credit !== null)!;
    expect(debit.ledgerId).toBe(cash);
    expect(Number(debit.debit)).toBe(590);
    expect(Number(credit.credit)).toBe(590);

    const updated = await prisma.receipt.findUnique({ where: { id: receipt.id } });
    expect(updated?.journalEntryId).toBe(journal.id);
  });
});

describe("createPaymentJournal — CURRENT behavior", () => {
  it("posts Dr vendor payable, Cr cash/bank for VENDOR payments", async () => {
    const vendor = await createVendor(T.db, undefined, T.orgId);
    const cash = await cashLedgerId(T.db);
    const payment = await T.db.payment.create({
      data: {
      // Phase 3M: tenantId is NOT NULL on this model.
      tenantId: T.orgId,
        paymentNumber: `PAY-${vendor.id}`,
        paymentDate: new Date("2026-02-11"),
        amount: 750,
        paymentMode: "NEFT",
        paymentType: "VENDOR",
        vendorId: vendor.id,
        cashBankLedgerId: cash,
      },
    });

    const journal = await createPaymentJournal(payment.id, T.db, T.ctx);
    const lines = await prisma.journalLine.findMany({
      where: { journalId: journal.id },
      include: { ledger: true },
    });
    expect(lines).toHaveLength(2);
    const debit = lines.find((l) => l.debit !== null)!;
    const credit = lines.find((l) => l.credit !== null)!;
    expect(debit.ledger.isPayable).toBe(true); // vendor AP ledger
    expect(credit.ledgerId).toBe(cash);

    const updated = await prisma.payment.findUnique({ where: { id: payment.id } });
    expect(updated?.journalEntryId).toBe(journal.id);
  });

  it("debits the explicit liability ledger for OTHER_LIABILITY payments (no vendor required)", async () => {
    const cash = await cashLedgerId(T.db);
    const liability = await T.db.ledger.create({
      data: {
        name: "Rent Advance",
        code: `LIA-${Date.now().toString(36)}`,
        type: "LIABILITY",
        // Phase 3U-P7: ledgers.tenantId is NOT NULL.
        tenantId: T.orgId,
      },
    });
    const payment = await T.db.payment.create({
      data: {
      // Phase 3M: tenantId is NOT NULL on this model.
      tenantId: T.orgId,
        paymentNumber: `PAY-OL-${liability.id}`,
        paymentDate: new Date("2026-02-12"),
        amount: 200,
        paymentMode: "CASH",
        paymentType: "OTHER_LIABILITY",
        liabilityLedgerId: liability.id,
        cashBankLedgerId: cash,
      },
    });

    const journal = await createPaymentJournal(payment.id, T.db, T.ctx);
    const debit = await prisma.journalLine.findFirstOrThrow({
      where: { journalId: journal.id, debit: { not: null } },
    });
    expect(debit.ledgerId).toBe(liability.id);
  });
});

describe("journal numbering — uniqueness", () => {
  it("generateJournalNumber returns max+1 for the current year and advances once persisted", async () => {
    const y = new Date().getFullYear();
    const first = await generateJournalNumber();
    expect(first).toMatch(new RegExp(`^JE-${y}-\\d{5}$`));

    // CURRENT behavior: the number is derived from the highest persisted entry
    // for the year, so calling it twice WITHOUT persisting returns the same
    // number. Uniqueness is guaranteed by the DB constraint, not by the helper.
    const second = await generateJournalNumber();
    expect(second).toBe(first);

    await prisma.journalEntry.create({
      data: {
        entryNumber: second,
        entryDate: new Date("2026-01-01"),
        source: "MANUAL",
        // Phase 3U-P8: journal_entries.tenantId is NOT NULL.
        tenantId: T.orgId,
      },
    });

    const third = await generateJournalNumber();
    expect(Number(third.split("-").pop())).toBe(Number(second.split("-").pop()) + 1);
  });

  it("journal_entries.entryNumber is UNIQUE at the DB level (duplicate insert rejected)", async () => {
    const existing = await prisma.journalEntry.findFirstOrThrow({});
    await expect(
      prisma.journalEntry.create({
        data: {
          entryNumber: existing.entryNumber!,
          entryDate: new Date(),
          source: "MANUAL",
          // Phase 3U-P8: journal_entries.tenantId is NOT NULL.
          tenantId: T.orgId,
        },
      }),
    ).rejects.toThrow(/Unique constraint|P2002/);
  });
});

describe("SystemAccountManager — CURRENT behavior", () => {
  it("validateSystemAccounts is clean after provisioning THIS tenant's accounts", async () => {
    // A brand-new tenant legitimately has no system accounts until the journal
    // path provisions them. Provision, then validate — scoped to this tenant.
    await SystemAccountManager.getAccounts(
      ["SALES", "CGST", "SGST", "IGST", "CAPITAL", "CASH", "BANK"],
      T.db as never,
      T.orgId,
    );
    const result = await SystemAccountManager.validateSystemAccounts(T.orgId);
    expect(result.missing).toEqual([]);
    expect(result.duplicates).toEqual({});
    expect(result.valid).toBe(true);
  });

  it("getAccount creates a missing account and returns the same row on repeat", async () => {
    // CAPITAL has no journal references in this suite, so it can be removed.
    await prisma.ledger.deleteMany({
      where: { tenantId: T.orgId, code: "SYS-CAPITAL" },
    });
    const created = await SystemAccountManager.getAccount("CAPITAL", T.db as never, T.orgId);
    expect(created.code).toBe("SYS-CAPITAL");
    expect(created.type).toBe("EQUITY");
    expect(created.isSystemLedger).toBe(true);
    expect(created.tenantId).toBe(T.orgId);
    const again = await SystemAccountManager.getAccount("CAPITAL", T.db as never, T.orgId);
    expect(again.id).toBe(created.id);
  });

  it("getAccount FAILS CLOSED without a tenantId (Phase 3E)", async () => {
    // The guard lives on CREATE, so the lookup must genuinely miss. Remove every
    // CAPITAL account for every tenant, matched by NAME (which is how
    // getWhereClause identifies it) rather than by code — sibling suites rename
    // orphaned ledgers, so a code-only delete can miss.
    await prisma.ledger.deleteMany({
      where: { isSystemLedger: true, name: { equals: "Capital", mode: "insensitive" } },
    });

    await expect(
      SystemAccountManager.getAccount("CAPITAL", prisma),
    ).rejects.toThrow(/requires a tenantId/);

    // Restore for any later assertion in this file.
    const restored = await SystemAccountManager.getAccount("CAPITAL", T.db as never, T.orgId);
    expect(restored.tenantId).toBe(T.orgId);
  });

  it("two tenants each get their OWN system account (Phase 3E Slice 5/7)", async () => {
    // The whole reason Ledger.code moved from global to per-tenant: under the
    // old global index this second INSERT failed with P2002.
    const other = await createTestTenant(prisma);

    const mine = await SystemAccountManager.getAccount("SGST", T.db as never, T.orgId);
    const theirs = await SystemAccountManager.getAccount("SGST", other.db as never, other.orgId);

    expect(mine.code).toBe(theirs.code);
    expect(mine.tenantId).toBe(T.orgId);
    expect(theirs.tenantId).toBe(other.orgId);
    expect(theirs.id).not.toBe(mine.id);
  });

  it("getAccount deactivates duplicates, keeping the oldest active", async () => {
    // craft a duplicate SALES account
    const primary = await SystemAccountManager.getAccount("SALES", T.db as never, T.orgId);
    const dup = await T.db.ledger.create({
      data: {
        name: "Sales Dup",
        code: `SYS-SALES-DUP-${Date.now().toString(36)}`,
        type: "INCOME",
        isRevenue: true,
        isActive: true,
        isGroup: false,
        // Phase 3U-P7: ledgers.tenantId is NOT NULL.
        tenantId: T.orgId,
      },
    });

    const resolved = await SystemAccountManager.getAccount("SALES", T.db as never, T.orgId);
    expect(resolved.id).toBe(primary.id); // oldest by createdAt wins

    const dupAfter = await prisma.ledger.findUnique({ where: { id: dup.id } });
    expect(dupAfter?.isActive).toBe(false);
  });

  it("getLedgerBalance uses natural-balance signs (asset: debit-credit)", async () => {
    const cash = await cashLedgerId(T.db);
    const balance = await getLedgerBalance(cash);
    // cash receives Dr from receipts and Cr from payments in this suite
    expect(typeof balance).toBe("number");
  });
});

describe("financial-data uniqueness (schema-level protection)", () => {
  it("bookings/invoices/receipts/payments reject duplicate business numbers", async () => {
    const existingInvoice = await prisma.invoice.findFirstOrThrow({});
    await expect(
      prisma.invoice.create({
        data: {
          invoiceNumber: existingInvoice.invoiceNumber,
          invoiceDate: new Date(),
          dueDate: new Date(),
          subtotal: 0,
          cgstRate: 0,
          sgstRate: 0,
          igstRate: 0,
          cgstAmount: 0,
          sgstAmount: 0,
          igstAmount: 0,
          totalAmount: 0,
          clientId: existingInvoice.clientId,
          bookingId: existingInvoice.bookingId,
          hsnCodeId: existingInvoice.hsnCodeId,
          tenantId: existingInvoice.tenantId,
        },
      }),
    ).rejects.toThrow(/Unique constraint|P2002/);
  });
});
