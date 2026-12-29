/**
 * Deterministic domain fixtures for DB-backed tests.
 * Each fixture gets a unique suffix so tests never collide on @unique columns.
 */

import type { PrismaClient } from "@prisma/client";
import { createOrganization } from "@/lib/tenancy/organization";
import { resolveTenantContext, type VerifiedTenantContext } from "@/lib/tenancy/context";
import { tenantDb } from "@/lib/tenancy/repository";
import { TEST_TENANT_SLUG } from "../../scripts/seed-test";

let counter = 0;
function suffix(): string {
  counter += 1;
  return `${Date.now().toString(36)}${counter}`;
}

export async function createCity(prisma: PrismaClient, name?: string) {
  const s = suffix();
  return prisma.city.create({ data: { name: name ?? `TestCity-${s}`, state: `State-${s}` } });
}

export async function createHoldingType(prisma: PrismaClient) {
  return prisma.holdingType.create({ data: { name: `Type-${suffix()}` } });
}

export async function createHsnCode(prisma: PrismaClient, gstRate = 18.0) {
  return prisma.hsnCode.create({
    data: { code: `HSN-${suffix()}`, description: "Test HSN", gstRate },
  });
}

export async function createHolding(
  prisma: PrismaClient,
  opts: { code?: string; cityId: string; holdingTypeId: string; hsnCodeId: string; vendorId?: string | null; tenantId?: string } ,
) {
  // Phase 3Q: holdings.tenantId is NOT NULL. A tenant-scoped client stamps it;
  // an unscoped caller must pass it explicitly.
  const tenantId =
    opts.tenantId ??
    (prisma as unknown as { organizationId?: string }).organizationId;
  if (!tenantId) {
    throw new Error("createHolding requires a tenant-scoped client or an explicit tenantId.");
  }

  return prisma.holding.create({
    data: {
      code: opts.code ?? `H-${suffix()}`,
      name: `Holding-${suffix()}`,
      address: "Test Address 1",
      width: 10,
      height: 5,
      totalArea: 50,
      cityId: opts.cityId,
      tenantId,
      holdingTypeId: opts.holdingTypeId,
      hsnCodeId: opts.hsnCodeId,
      vendorId: opts.vendorId ?? null,
      status: "AVAILABLE",
    },
  });
}

export async function createClient(prisma: PrismaClient, name?: string) {
  // Phase 3U-P4: clients.tenantId is NOT NULL. A tenant-scoped client stamps
  // it; an unscoped caller cannot create a client without ownership.
  const tenantId = (prisma as unknown as { organizationId?: string }).organizationId;
  if (!tenantId) {
    throw new Error("createClient requires a tenant-scoped client.");
  }

  return prisma.client.create({
    data: {
      name: name ?? `Client-${suffix()}`,
      contactPerson: "Test Contact",
      phone: "9999999999",
      address: "Client Address",
      tenantId,
    },
  });
}

export async function createVendor(prisma: PrismaClient, name: string | undefined, tenantId: string) {
  return prisma.vendor.create({
    data: {
      name: name ?? `Vendor-${suffix()}`,
      phone: "8888888888",
      address: "Vendor Address",
      ledgerId: await payablesLedgerId(prisma),
    // Phase 3M: vendors.tenantId is NOT NULL, so the tenant is required.
    tenantId,
    },
  });
}

async function payablesLedgerId(prisma: PrismaClient): Promise<string> {
  const grp = await prisma.ledger.findFirst({ where: { isPayable: true, isGroup: true } });
  if (grp) return grp.id;
  // Phase 3E: when the caller passes a TENANT-SCOPED client, take its
  // organizationId. Falling back to the seeded org produced ledgers owned by a
  // different tenant than the one being exercised, which the scoped delegate
  // correctly rejects.
  const scopedOrg = (prisma as unknown as { organizationId?: string }).organizationId;
  const tenantId =
    scopedOrg ?? (await prisma.organization.findFirst({ where: { slug: TEST_TENANT_SLUG } }))?.id;
  // Phase 3U-P7: ledgers.tenantId is NOT NULL, so there is no un-owned shape to
  // fall back to.
  if (!tenantId) {
    throw new Error(
      "payablesLedgerId: no tenant available; pass a tenant-scoped client or seed the test tenant.",
    );
  }
  const created = await prisma.ledger.create({
    data: {
      name: "Accounts Payable",
      code: `GRP-AP-${suffix()}`,
      type: "LIABILITY",
      isGroup: true,
      isPayable: true,
      tenantId,
    },
  });
  return created.id;
}

/**
 * Return a cash ledger id, creating one for the caller's tenant if needed.
 *
 * Phase 3F Slice 2: tenant-owned rows are now ON DELETE RESTRICT, so a suite
 * that clears organizations also legitimately clears their ledgers. Previously
 * the seeded SYS-CASH survived as an ORPHAN (its tenantId was nulled by the old
 * SET NULL rule) and this lookup silently found it. Self-healing rather than
 * throwing, so suite ordering does not decide whether a test can run.
 */
export async function cashLedgerId(prisma: PrismaClient): Promise<string> {
  const cash = await prisma.ledger.findFirst({ where: { isCash: true, isGroup: false } });
  if (cash) return cash.id;

  const scopedOrg = (prisma as unknown as { organizationId?: string }).organizationId;
  const tenantId =
    scopedOrg ?? (await prisma.organization.findFirst({ where: { slug: TEST_TENANT_SLUG } }))?.id;
  // Phase 3U-P7: ledgers.tenantId is NOT NULL, so there is no un-owned shape to
  // fall back to.
  if (!tenantId) {
    throw new Error(
      "cashLedgerId: no tenant available; pass a tenant-scoped client or seed the test tenant.",
    );
  }

  const created = await prisma.ledger.create({
    data: {
      name: "Cash",
      code: `SYS-CASH-${suffix()}`,
      type: "ASSET",
      isCash: true,
      isGroup: false,
      isSystemLedger: true,
      isActive: true,
      tenantId,
    },
  });
  return created.id;
}

export async function createBooking(
  prisma: PrismaClient,
  opts: { clientId: string; holdingId: string; tenantId: string; startDate?: Date; endDate?: Date; status?: "CONFIRMED" | "ACTIVE" | "COMPLETED" | "CANCELLED" },
) {
  return prisma.booking.create({
    data: {
      bookingNumber: `BK-${suffix()}`,
      startDate: opts.startDate ?? new Date("2026-01-01"),
      endDate: opts.endDate ?? new Date("2026-01-31"),
      monthlyRate: 10000,
      totalAmount: 10000,
      status: opts.status ?? "CONFIRMED",
      clientId: opts.clientId,
      holdingId: opts.holdingId,
      // Phase 3U-P3: bookings.tenantId is NOT NULL.
      tenantId: opts.tenantId,
    },
  });
}

export async function createSentInvoice(
  prisma: PrismaClient,
  opts: {
    clientId: string;
    bookingId: string;
    hsnCodeId: string;
    invoiceNumber?: string;
    subtotal?: number;
    cgstRate?: number;
    sgstRate?: number;
    igstRate?: number;
  },
) {
  const subtotal = opts.subtotal ?? 1000;
  const cgst = ((opts.cgstRate ?? 9) / 100) * subtotal;
  const sgst = ((opts.sgstRate ?? 9) / 100) * subtotal;
  const igst = ((opts.igstRate ?? 0) / 100) * subtotal;
  // Phase 3U-P5: invoices.tenantId is NOT NULL. A tenant-scoped client stamps
  // it; an unscoped caller cannot create an invoice without ownership.
  const tenantId = (prisma as unknown as { organizationId?: string }).organizationId;
  if (!tenantId) {
    throw new Error("createSentInvoice requires a tenant-scoped client.");
  }
  return prisma.invoice.create({
    data: {
      invoiceNumber: opts.invoiceNumber ?? `INV-${suffix()}`,
      invoiceDate: new Date("2026-02-01"),
      dueDate: new Date("2026-03-01"),
      subtotal,
      cgstRate: opts.cgstRate ?? 9,
      sgstRate: opts.sgstRate ?? 9,
      igstRate: opts.igstRate ?? 0,
      cgstAmount: cgst,
      sgstAmount: sgst,
      igstAmount: igst,
      totalAmount: subtotal + cgst + sgst + igst,
      status: "SENT",
      clientId: opts.clientId,
      bookingId: opts.bookingId,
      hsnCodeId: opts.hsnCodeId,
      tenantId,
    },
  });
}

export function daysFromNow(n: number): Date {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + n);
  return d;
}

/**
 * Phase 3E: create a real tenant (org + admin user + membership) and return a
 * SCOPED repository for it. Tests that exercise tenant-scoped code must build
 * their fixtures through `db`, not the raw client, or the rows would have a
 * NULL tenantId and the scoped code could not see them.
 */
let tenantSeq = 0;
export async function createTestTenant(
  prisma: PrismaClient,
): Promise<{ ctx: VerifiedTenantContext; db: ReturnType<typeof tenantDb>; orgId: string; userId: string }> {
  tenantSeq += 1;
  const uniq = `${Date.now().toString(36)}-${tenantSeq}`;
  const org = await createOrganization(
    { name: `T-${uniq}`, type: "TENANT" },
    prisma,
  );
  const user = await prisma.user.create({
    data: { email: `${uniq}@test.local`, name: "T", password: "x", role: "ADMIN" },
  });
  await prisma.organizationMembership.create({
    data: { userId: user.id, organizationId: org.id, role: "ADMIN" },
  });
const ctx = await resolveTenantContext(user.id, prisma);
  return { ctx, db: tenantDb(ctx), orgId: org.id, userId: user.id };
}

/**
 * Resolve (or re-create) the canonical `hms-test-tenant`.
 *
 * Phase 3E: SELF-HEALING. Four sibling suites call `organization.deleteMany({})`
 * to isolate themselves, and vitest runs files against one shared database, so
 * the seeded org may or may not still exist when this runs. Creating it on
 * demand removes that cross-file ordering dependency.
 *
 * This is only possible because Slice 5/7 moved `Ledger.code` from globally
 * unique to unique-per-tenant: each tenant can now own its own SYS-* ledgers.
 * Before that change a fresh tenant could not create system accounts at all,
 * because the codes were already taken database-wide.
 */
export async function useSeededTestTenant(
  prisma: PrismaClient,
): Promise<{ ctx: VerifiedTenantContext; db: ReturnType<typeof tenantDb>; orgId: string; userId: string }> {
  const org = await prisma.organization.upsert({
    where: { slug: TEST_TENANT_SLUG },
    update: {},
    create: {
      name: "HMS Test Tenant",
      slug: TEST_TENANT_SLUG,
      type: "TENANT",
      status: "ACTIVE",
    },
  });
  const user = await prisma.user.upsert({
    where: { email: "admin@test.local" },
    update: {},
    create: {
      email: "admin@test.local",
      name: "Test Admin",
      password: "x",
      role: "ADMIN",
    },
  });
  const existing = await prisma.organizationMembership.findUnique({
    where: { userId_organizationId: { userId: user.id, organizationId: org.id } },
  });
  if (!existing) {
    await prisma.organizationMembership.create({
      data: { userId: user.id, organizationId: org.id, role: "ADMIN" },
    });
  }
  const ctx = await resolveTenantContext(user.id, prisma);
  return { ctx, db: tenantDb(ctx), orgId: org.id, userId: user.id };
}
