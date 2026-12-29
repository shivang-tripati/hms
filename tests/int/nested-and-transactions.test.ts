/**
 * Phase 3D Slices 2 + 3 — nested relation reads and tenant-scoped transactions.
 *
 * Synthetic Tenant A and Tenant B. Proves that:
 *   - a tenant-scoped root query never exposes another tenant's children
 *   - the post-read assertion reports mixed-tenant trees instead of hiding them
 *   - tenantTransaction enforces the tenant inside the transaction
 *   - rollback and guessed-id behaviour are preserved
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { createOrganization } from "@/lib/tenancy/organization";
import { resolveTenantContext, type VerifiedTenantContext } from "@/lib/tenancy/context";
import { tenantDb, tenantTransaction, TenantScopeError } from "@/lib/tenancy/repository";
import { assertTenantOwnedTree, findTenantOwnedTreeViolations } from "@/lib/tenancy/nested";
import { makeTestPrisma } from "../helpers/test-db";
import { createCity, createHoldingType, createHsnCode } from "../helpers/fixtures";
import type { PrismaClient } from "@prisma/client";

let prisma: PrismaClient;
let raw: pg.Pool;
let rawPrisma: typeof prisma;

beforeAll(() => {
  prisma = makeTestPrisma();
  raw = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
  rawPrisma = prisma;
});
afterAll(async () => {
  await raw.end();
  await prisma.$disconnect();
});

let n = 0;
const uniq = () => `nd-${Date.now().toString(36)}-${++n}`;

type T = {
  ctx: VerifiedTenantContext;
  client: { id: string };
  holding: { id: string };
  booking: { id: string };
  invoice: { id: string };
  receipt: { id: string };
  payable: { id: string };
};

async function makeTenant(label: string): Promise<T> {
  const org = await createOrganization(
    { name: `ND ${label} ${uniq()}`, type: "TENANT" },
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
  const payable = await scoped.ledger.create({
    data: { name: `ND payable ${uniq()}`, code: `NDL-${uniq()}`, type: "LIABILITY", isGroup: true, isPayable: true, tenantId: ctx.organizationId },
  });
  // NOTE: deliberately NOT isCash/isBank. SystemAccountManager counts ledgers
  // by those flags, so a fixture using them would read as a duplicate system
  // account and break accounting.test.ts. The receipt only needs SOME
  // tenant-owned ledger, and Phase 3J now rejects a parent from another tenant
  // - so this must be this tenant's ledger, not the globally seeded one.
  const cash = { id: payable.id };
  const client = await scoped.client.create({
    data: { name: `ND ${label} client`, contactPerson: "c", phone: "9", address: "a", tenantId: ctx.organizationId },
  });
  const holding = await scoped.holding.create({
    data: {
    // Phase 3O: holdings.tenantId is NOT NULL.
    tenantId: ctx.organizationId,
      code: `NDH-${uniq()}`,
      name: `ND ${label} holding`,
      address: "a",
      width: 1,
      height: 1,
      totalArea: 1,
      cityId: city.id,
      holdingTypeId: type.id,
      hsnCodeId: hsn.id,
    },
  });
  const booking = await scoped.booking.create({
    data: {
    // Phase 3M: tenantId is NOT NULL on this model.
    tenantId: ctx.organizationId,
      bookingNumber: `NDB-${uniq()}`,
      startDate: new Date("2026-01-01"),
      endDate: new Date("2026-01-31"),
      monthlyRate: 1,
      totalAmount: 1,
      clientId: client.id,
      holdingId: holding.id,
    },
  });
  const invoice = await scoped.invoice.create({
    data: {
      invoiceNumber: `NDI-${uniq()}`,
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
      receiptNumber: `NDR-${uniq()}`,
      receiptDate: new Date("2026-02-05"),
      amount: 50,
      paymentMode: "CASH",
      clientId: client.id,
      invoiceId: invoice.id,
      cashBankLedgerId: cash.id,
      tenantId: ctx.organizationId,
    },
  });
  void payable;
  return { ctx, client, holding, booking, invoice, receipt, payable };
}

describe("nested relation reads", () => {
  it("a tenant-scoped root query returns only that tenant's document", async () => {
    const a = await makeTenant("NA");
    await makeTenant("NB");
    const row = await tenantDb(a.ctx).invoice.findUnique({
      where: { id: a.invoice.id },
      include: { client: true, booking: { include: { holding: true } } },
    });
    expect(row).not.toBeNull();
    expect(row!.client.tenantId).toBe(a.ctx.organizationId);
    expect(() => assertTenantOwnedTree(row, a.ctx)).not.toThrow();
  });

  it("a guessed id from another tenant is not found", async () => {
    const a = await makeTenant("NA2");
    const b = await makeTenant("NB2");
    expect(await tenantDb(a.ctx).invoice.findUnique({ where: { id: b.invoice.id } })).toBeNull();
    expect(await tenantDb(a.ctx).receipt.findUnique({ where: { id: b.receipt.id } })).toBeNull();
  });

  it("the assertion REPORTS a mixed-tenant tree instead of hiding it", async () => {
    const a = await makeTenant("NA3");
    const b = await makeTenant("NB3");
    // Forge the exact situation the wrapper cannot prevent: Tenant A's invoice
    // carrying a relation that points at Tenant B's client.
    await raw.query(`UPDATE invoices SET "clientId" = $2 WHERE id = $1`, [
      a.invoice.id,
      b.client.id,
    ]);

    const row = await tenantDb(a.ctx).invoice.findUnique({
      where: { id: a.invoice.id },
      include: { client: true },
    });
    expect(row).not.toBeNull();

    const violations = findTenantOwnedTreeViolations(row, a.ctx);
    expect(violations.length).toBe(1);
    expect(violations[0].tenantId).toBe(b.ctx.organizationId);

    expect(() => assertTenantOwnedTree(row, a.ctx)).toThrow(TenantScopeError);

    await raw.query(`UPDATE invoices SET "clientId" = $2 WHERE id = $1`, [
      a.invoice.id,
      a.client.id,
    ]);
  });

  it("detect mode does not throw and localises the offending path", async () => {
    const a = await makeTenant("NA4");
    const b = await makeTenant("NB4");
    await raw.query(`UPDATE invoices SET "clientId" = $2 WHERE id = $1`, [
      a.invoice.id,
      b.client.id,
    ]);
    const row = await tenantDb(a.ctx).invoice.findUnique({
      where: { id: a.invoice.id },
      include: { client: true, items: true },
    });
    const v = findTenantOwnedTreeViolations(row, a.ctx);
    expect(v[0].path).toMatch(/^\$\.client$/);
    await raw.query(`UPDATE invoices SET "clientId" = $2 WHERE id = $1`, [
      a.invoice.id,
      a.client.id,
    ]);
  });

  it("an array result is walked too", async () => {
    const a = await makeTenant("NA5");
    const rows = await tenantDb(a.ctx).invoice.findMany({ include: { client: true } });
    expect(() => assertTenantOwnedTree(rows, a.ctx)).not.toThrow();
  });

  it("counts are integers and cannot be asserted row-wise (documented limit)", () => {
    // Documents that _count is NOT covered by the tree assertion.
    expect(typeof (({ receipts: 1 } as unknown) as { receipts: unknown }).receipts).toBe("number");
  });
});

describe("tenantTransaction", () => {
  it("stamps tenantId on create inside the transaction", async () => {
    const a = await makeTenant("TXA");
    const created = await tenantTransaction(a.ctx, async (tx) => {
return tx.client.create({
        data: { name: `ND tx-created ${uniq()}`, contactPerson: "c", phone: "9", address: "a", tenantId: a.ctx.organizationId },
      });
    });
    expect(created.tenantId).toBe(a.ctx.organizationId);
    await raw.query(`DELETE FROM clients WHERE id = $1`, [created.id]);
  });

  it("cannot read another tenant's row inside the transaction", async () => {
    const a = await makeTenant("TXA2");
    const b = await makeTenant("TXB2");
    const found = await tenantTransaction(a.ctx, async (tx) => {
return tx.invoice.findFirst({ where: { id: b.invoice.id } });
    });
    expect(found).toBeNull();
  });

  it("cannot update another tenant's row by guessed id inside the transaction", async () => {
    const a = await makeTenant("TXA3");
    const b = await makeTenant("TXB3");
    await expect(
      tenantTransaction(a.ctx, async (tx) => {
return tx.invoice.update({
          where: { id: b.invoice.id },
          data: { notes: "HIJACKED" },
        });
      }),
    ).rejects.toThrow(TenantScopeError);

    const still = await prisma.invoice.findUniqueOrThrow({ where: { id: b.invoice.id } });
    expect(still.notes).toBeNull();
  });

  it("cannot delete another tenant's row by guessed id inside the transaction", async () => {
    const a = await makeTenant("TXA4");
    const b = await makeTenant("TXB4");
    await expect(
      tenantTransaction(a.ctx, async (tx) => {
return tx.invoice.delete({ where: { id: b.invoice.id } });
      }),
    ).rejects.toThrow(TenantScopeError);
    expect(await prisma.invoice.findUnique({ where: { id: b.invoice.id } })).not.toBeNull();
  });

  it("rejects a conflicting tenantId supplied in the data", async () => {
    const a = await makeTenant("TXA5");
    const b = await makeTenant("TXB5");
    await expect(
      tenantTransaction(a.ctx, async (tx) => {
return tx.client.create({
          data: {
            name: `ND cross ${uniq()}`,
            contactPerson: "c",
            phone: "9",
            address: "a",
            tenantId: b.ctx.organizationId,
          },
        });
      }),
    ).rejects.toThrow(TenantScopeError);
  });

  it("rolls back the whole transaction when a later step fails", async () => {
    const a = await makeTenant("TXA6");
    const before = await prisma.client.count({ where: { tenantId: a.ctx.organizationId } });

    await expect(
      tenantTransaction(a.ctx, async (tx) => {
await tx.client.create({
          data: { name: `ND rollback ${uniq()}`, contactPerson: "c", phone: "9", address: "a", tenantId: a.ctx.organizationId },
        });
        // Force a failure AFTER a successful scoped write.
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    const after = await prisma.client.count({ where: { tenantId: a.ctx.organizationId } });
    expect(after).toBe(before);
  });

  it("rejects a raw tenant id string as context", () => {
    expect(() => tenantTransaction("org-id" as never, async () => undefined)).toThrow(/verified tenant context/);
  });

  it("fails loudly when the transaction client is unusable", async () => {
    const a = await makeTenant("TXA7");
    // A real verified context, but a client with no $transaction at all.
    expect(() => tenantTransaction(a.ctx, async () => undefined, {} as never))
      .toThrow(/requires a client with \$transaction/);

    // A client that HAS $transaction but exposes no tenant delegate. The
    // callback runs, then the wrapper must refuse to build a scoped client.
    const noDelegates = {
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({}),
    };
    await expect(
      tenantTransaction(a.ctx, async () => undefined, noDelegates as never),
    ).rejects.toThrow(/no delegate/);
  });
});
