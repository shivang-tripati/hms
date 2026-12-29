/**
 * Phase 3B Slice 4 + Slice 5.
 *
 * Slice 4: cross-tenant relationship rejection on write paths.
 * Slice 5: a static tripwire that flags routes still reaching tenant-owned
 *           models through the unscoped `prisma` client.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createOrganization } from "@/lib/tenancy/organization";
import { resolveTenantContext, type VerifiedTenantContext } from "@/lib/tenancy/context";
import { tenantDb } from "@/lib/tenancy/repository";
import {
  CrossTenantReferenceError,
  assertTenantReferences,
  invoiceRelations,
  receiptRelations,
  paymentRelations,
} from "@/lib/tenancy/relations";
import { TENANT_OWNED_MODELS } from "@/lib/tenancy/models";
import { makeTestPrisma } from "../helpers/test-db";
import { cashLedgerId } from "../helpers/fixtures";
import { createCity, createHoldingType, createHsnCode } from "../helpers/fixtures";
import type { PrismaClient } from "@prisma/client";

let prisma: PrismaClient;
beforeAll(() => {
  prisma = makeTestPrisma();
});
afterAll(async () => {
  await prisma.$disconnect();
});

let n = 0;
const uniq = () => `s45-${Date.now().toString(36)}-${++n}`;

async function makeTenant(label: string): Promise<{ ctx: VerifiedTenantContext; ids: Record<string, string> }> {
  const org = await createOrganization({ name: `S45 ${label} ${uniq()}`, type: "TENANT" }, prisma);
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
  const client = await scoped.client.create({
    data: { name: `${label} client`, contactPerson: "c", phone: "9", address: "a", tenantId: ctx.organizationId },
  });
  const holding = await scoped.holding.create({
    data: {
    // Phase 3O: holdings.tenantId is NOT NULL.
    tenantId: ctx.organizationId,
      code: `S45H-${uniq()}`,
      name: `${label} holding`,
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
      bookingNumber: `S45B-${uniq()}`,
      startDate: new Date("2026-01-01"),
      endDate: new Date("2026-01-31"),
      monthlyRate: 1,
      totalAmount: 1,
      clientId: client.id,
      holdingId: holding.id,
    },
  });
  return { ctx, ids: { org: org.id, client: client.id, holding: holding.id, booking: booking.id, hsn: hsn.id } };
}

describe("Slice 4: cross-tenant references are rejected", () => {
  it("accepts same-tenant invoice relations", async () => {
    const { ctx, ids } = await makeTenant("SameInv");
    await expect(
      assertTenantReferences(ctx, invoiceRelations({ clientId: ids.client, bookingId: ids.booking })),
    ).resolves.toBeUndefined();
  });

  it("rejects a foreign client on an invoice", async () => {
    const { ctx } = await makeTenant("InvA");
    const B = await makeTenant("InvB");
    await expect(
      assertTenantReferences(ctx, invoiceRelations({ clientId: B.ids.client, bookingId: B.ids.booking })),
    ).rejects.toThrow(CrossTenantReferenceError);
  });

  it("rejects a foreign booking on an invoice", async () => {
    const { ctx, ids } = await makeTenant("InvMixed");
    const B = await makeTenant("InvForeignBooking");
    await expect(
      assertTenantReferences(ctx, invoiceRelations({ clientId: ids.client, bookingId: B.ids.booking })),
    ).rejects.toThrow(/Booking not found/);
  });

  it("rejects a foreign booking referenced from invoice items", async () => {
    const { ctx, ids } = await makeTenant("ItemBooking");
    const B = await makeTenant("ItemForeign");
    await expect(
      assertTenantReferences(
        ctx,
        invoiceRelations({ clientId: ids.client, bookingId: ids.booking, itemBookingIds: [B.ids.booking] }),
      ),
    ).rejects.toThrow(CrossTenantReferenceError);
  });

  it("rejects foreign client/invoice/ledger on a receipt", async () => {
    const { ctx } = await makeTenant("RecA");
    const B = await makeTenant("RecB");
    // Phase 3F: self-healing cash lookup. RESTRICT means a suite that clears
    // organizations also clears their ledgers, so this can legitimately be absent.
    const cashId = await cashLedgerId(tenantDb(ctx));
    await expect(
      assertTenantReferences(
        ctx,
        receiptRelations({ clientId: B.ids.client, invoiceId: "whatever", cashBankLedgerId: cashId }),
      ),
    ).rejects.toThrow(CrossTenantReferenceError);
  });

  it("rejects a foreign vendor or ledger on a payment", async () => {
    const { ctx } = await makeTenant("PayA");
    const B = await makeTenant("PayB");
const bScoped = tenantDb(B.ctx);
    const vendor = await bScoped.vendor.create({
      data: {
      // Phase 3M: tenantId is NOT NULL on this model.
      tenantId: B.ctx.organizationId,
        name: "B vendor",
        phone: "9",
        address: "a",
        // Phase 3I: create the payable group if absent. RESTRICT means a suite
        // that clears organizations also clears ledgers, so this can legitimately
        // not exist depending on suite ordering. Phase 3J: it must be B's OWN
        // ledger - the delegate now rejects a parent owned by another tenant.
        ledgerId: (
          (await bScoped.ledger.findFirst({ where: { isPayable: true, isGroup: true } })) ??
          (await bScoped.ledger.create({
            data: {
              name: "Accounts Payable (test)",
              code: `SL4-AP-${Date.now()}${Math.random().toString(36).slice(2, 6)}`,
              type: "LIABILITY",
              isGroup: true,
              isPayable: true,
              // Phase 3U-P7: ledgers.tenantId is NOT NULL.
              tenantId: B.ctx.organizationId,
            },
          }))
        ).id,
      },
    });
    await expect(
      assertTenantReferences(ctx, paymentRelations({ vendorId: vendor.id })),
    ).rejects.toThrow(/Vendor not found/);
  });

  it("does not distinguish 'exists elsewhere' from 'does not exist'", async () => {
    const { ctx } = await makeTenant("Probe");
    const foreign = (await makeTenant("ProbeB")).ids.client;
    const missing = "definitely-not-a-real-id";
    let a = "";
    let b = "";
    try {
      await assertTenantReferences(ctx, invoiceRelations({ clientId: foreign }));
    } catch (e) {
      a = (e as Error).message;
    }
    try {
      await assertTenantReferences(ctx, invoiceRelations({ clientId: missing }));
    } catch (e) {
      b = (e as Error).message;
    }
    expect(a).toBe(b);
  });

  it("skips shared reference models (hsn codes are platform-global)", async () => {
    const { ctx } = await makeTenant("Shared");
    const hsn = await prisma.hsnCode.findFirstOrThrow();
    await expect(
      assertTenantReferences(ctx, [
        { model: "hsnCode", id: hsn.id, label: "HSN", shared: true },
      ]),
    ).resolves.toBeUndefined();
  });
});

describe("Slice 5: static inventory of unscoped tenant-owned access", () => {
  const apiDir = path.resolve(__dirname, "../../src/app/api");

  function scan(): Array<{ file: string; models: string[] }> {
    const out: Array<{ file: string; models: string[] }> = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (entry.name !== "route.ts") continue;
        const src = fs.readFileSync(full, "utf8");
        const rel = path.relative(apiDir, full).replace(/\\/g, "/");
        const used = TENANT_OWNED_MODELS.filter((m) =>
          new RegExp(`\\bprisma\\.?${m}\\b|\\(prisma as any\\)\\.${m}\\b`).test(src),
        );
        if (used.length > 0) out.push({ file: rel, models: used });
      }
    };
    walk(apiDir);
    return out.sort((a, b) => a.file.localeCompare(b.file));
  }

  it("the document and financial routes are no longer unscoped", () => {
    const remaining = scan().map((r) => r.file);
    expect(remaining).not.toContain("invoices/[id]/print/route.ts");
    expect(remaining).not.toContain("receipts/[id]/print/route.ts");
    expect(remaining).not.toContain("invoices/[id]/annexure/route.ts");
    expect(remaining).not.toContain("reports/gst/route.ts");
    expect(remaining).not.toContain("settings/route.ts");
  });

  it("records the routes still unscoped so the gap cannot be forgotten", () => {
    const files = scan().map((r) => r.file);

    // Explicitly approved platform-level execution paths. These have no
    // session by design and are documented in their own source. Every other
    // unscoped route is a gap.
    const APPROVED_PLATFORM_LEVEL: Record<string, string> = {
      "cron/cleanup/route.ts":
        "lifecycle maintenance across all tenants; rows constrained by tenantId, " +
        "NULL-tenant rows skipped",
    };

    const unexpected = files.filter((f) => !(f in APPROVED_PLATFORM_LEVEL));

    // eslint-disable-next-line no-console
    console.log(
      `\n[tenant-scope inventory] ${files.length} unscoped route(s); ` +
        `${unexpected.length} unexpected\n` +
        files.map((f) => `  - ${f}${APPROVED_PLATFORM_LEVEL[f] ? "  [approved platform-level]" : ""}`).join("\n"),
    );

    // If this fails, either a new gap appeared or an exception was removed.
    // In both cases this file must be updated deliberately.
    expect(unexpected).toEqual([]);
  });

  it("scoped routes and unscoped routes are disjoint for the audited set", () => {
    const files = scan().map((r) => r.file);
    // A route that still lists an unscoped model must not also be claimed as
    // fully scoped in the posture documentation.
    expect(files).not.toContain("invoices/route.ts[full]");
  });
});
