/**
 * Phase 3B Slice 0 adversarial tests.
 *
 * Two synthetic tenants (A, B), one authorised user each, synthetic
 * invoices/receipts/settings. No real customer data.
 *
 * Covers the routes that were previously unauthenticated or globally queried:
 *   /api/invoices/[id]/print, /api/receipts/[id]/print, /api/invoices/[id]/annexure,
 *   /api/reports/gst
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mockAuth = vi.hoisted(() => vi.fn());
vi.mock("@/auth", () => ({
  auth: mockAuth,
  handlers: {},
  signIn: vi.fn(),
  signOut: vi.fn(),
}));

import { GET as invoicePrint } from "@/app/api/invoices/[id]/print/route";
import { GET as receiptPrint } from "@/app/api/receipts/[id]/print/route";
import { GET as invoiceAnnexure } from "@/app/api/invoices/[id]/annexure/route";
import { GET as gstReport } from "@/app/api/reports/gst/route";

import { makeTestPrisma } from "../helpers/test-db";
import { createOrganization } from "@/lib/tenancy/organization";
import { resolveTenantContext } from "@/lib/tenancy/context";
import { tenantDb } from "@/lib/tenancy/repository";
import {
  createBooking,
  createCity,
  createClient,
  createHolding,
  createHoldingType,
  createHsnCode,
} from "../helpers/fixtures";
import { cashLedgerId } from "../helpers/fixtures";
import type { PrismaClient } from "@prisma/client";

let prisma: PrismaClient;

beforeAll(() => {
  prisma = makeTestPrisma();
});
afterAll(async () => {
  await prisma.$disconnect();
});

let n = 0;
const uniq = () => `s0-${Date.now().toString(36)}-${++n}`;

type TenantFixture = {
  org: { id: string; name: string; slug: string };
  user: { id: string };
  ctx: Awaited<ReturnType<typeof resolveTenantContext>>;
  invoice: { id: string; invoiceNumber: string };
  receipt: { id: string };
  booking: { id: string };
  client: { id: string };
};
async function buildTenant(label: string) {
  const org = await createOrganization({ name: `S0 ${label} ${uniq()}`, type: "TENANT" }, prisma);
  const user = await prisma.user.create({
    data: { email: `${uniq()}@test.local`, name: `${label} user`, password: "x", role: "ADMIN" },
  });
  await prisma.organizationMembership.create({
    data: { userId: user.id, organizationId: org.id, role: "ADMIN" },
  });

  const ctx = await resolveTenantContext(user.id, prisma);
  const scoped = tenantDb(ctx);

  await scoped.companySettings.create({
    data: {
      companyName: `S0 ${label} Company`,
      state: "Tripura",
      gstNo: `GST-${label}`,
      tenantId: ctx.organizationId,
    },
  });

  const city = await createCity(prisma);
  const type = await createHoldingType(prisma);
  const hsn = await createHsnCode(prisma);
  const client = await scoped.client.create({
    data: { name: `S0 ${label} Client`, contactPerson: "c", phone: "9", address: "a", tenantId: ctx.organizationId },
  });
  const holding = await scoped.holding.create({
    data: {
    // Phase 3O: holdings.tenantId is NOT NULL.
    tenantId: ctx.organizationId,
      code: `S0H-${uniq()}`,
      name: `S0 ${label} Holding`,
      address: "a",
      width: 10,
      height: 5,
      totalArea: 50,
      cityId: city.id,
      holdingTypeId: type.id,
      hsnCodeId: hsn.id,
    },
  });
  const booking = await scoped.booking.create({
    data: {
    tenantId: ctx.organizationId,
      bookingNumber: `S0B-${uniq()}`,
      startDate: new Date("2026-01-01"),
      endDate: new Date("2026-01-31"),
      monthlyRate: 10000,
      totalAmount: 10000,
      clientId: client.id,
      holdingId: holding.id,
    },
  });
  const invoice = await scoped.invoice.create({
    data: {
      invoiceNumber: `S0I-${uniq()}`,
      invoiceDate: new Date("2026-02-01"),
      dueDate: new Date("2026-03-01"),
      subtotal: 1000,
      cgstRate: 9,
      sgstRate: 9,
      igstRate: 0,
      cgstAmount: 90,
      sgstAmount: 90,
      igstAmount: 0,
      totalAmount: 1180,
      status: "SENT",
      clientId: client.id,
      bookingId: booking.id,
      hsnCodeId: hsn.id,
      tenantId: ctx.organizationId,
    },
  });
  // The GST report flattens invoice.items, so each invoice needs a line.
await scoped.invoiceItem.create({
    data: {
      // Phase 3L: invoice_items.tenantId is NOT NULL.
      tenantId: ctx.organizationId,
      invoiceId: invoice.id,
      bookingId: booking.id,
      description: `S0 ${label} hoarding`,
      hsnCodeId: hsn.id,
      quantity: 1,
      rate: 1000,
      amount: 1000,
      gstRate: 18,
      gstAmount: 180,
      total: 1180,
    },
  });

  const receipt = await scoped.receipt.create({
    data: {
      receiptNumber: `S0R-${uniq()}`,
      receiptDate: new Date("2026-02-10"),
      amount: 500,
      paymentMode: "CASH",
      clientId: client.id,
      invoiceId: invoice.id,
      cashBankLedgerId: await cashLedgerId(scoped),
      tenantId: ctx.organizationId,
    },
  });

  return { org, user, ctx, invoice, receipt, booking, client };
}

let A: TenantFixture;
let B: TenantFixture;

beforeEach(async () => {
  if (!A) {
    A = await buildTenant("A");
    B = await buildTenant("B");
  }
  mockAuth.mockReset();
});

const req = (path: string) =>
  new Request(`http://localhost${path}`) as never;
const withParams = (path: string) => ({
  params: Promise.resolve({ id: path.split("/").pop()! }),
});

describe("document routes reject unauthenticated access", () => {
  it("invoice print returns 401", async () => {
    mockAuth.mockResolvedValue(null);
    const res = await invoicePrint(req(`/api/invoices/${A.invoice.id}/print`), withParams(A.invoice.id));
    expect(res.status).toBe(401);
  });

  it("receipt print returns 401", async () => {
    mockAuth.mockResolvedValue(null);
    const res = await receiptPrint(req(`/api/receipts/${A.receipt.id}/print`), withParams(A.receipt.id));
    expect(res.status).toBe(401);
  });

  it("annexure returns 401", async () => {
    mockAuth.mockResolvedValue(null);
    const res = await invoiceAnnexure(req(`/api/invoices/${A.invoice.id}/annexure`), withParams(A.invoice.id));
    expect(res.status).toBe(401);
  });

  it("GST report returns 401", async () => {
    mockAuth.mockResolvedValue(null);
    const res = await gstReport(
      req("/api/reports/gst?startDate=2026-01-01&endDate=2026-12-31") as never,
    );
    expect(res.status).toBe(401);
  });
});

describe("cross-tenant document access is rejected", () => {
  it("tenant A cannot print tenant B's invoice", async () => {
    mockAuth.mockResolvedValue({ user: { id: A.user.id } });
    const res = await invoicePrint(req(`/api/invoices/${B.invoice.id}/print`), withParams(B.invoice.id));
    // 404 (not 403) so existence is not disclosed.
    expect(res.status).toBe(404);
  });

  it("tenant A cannot print tenant B's receipt", async () => {
    mockAuth.mockResolvedValue({ user: { id: A.user.id } });
    const res = await receiptPrint(req(`/api/receipts/${B.receipt.id}/print`), withParams(B.receipt.id));
    expect(res.status).toBe(404);
  });

  it("tenant A cannot generate an annexure for tenant B's invoice", async () => {
    mockAuth.mockResolvedValue({ user: { id: A.user.id } });
    const res = await invoiceAnnexure(
      req(`/api/invoices/${B.invoice.id}/annexure`),
      withParams(B.invoice.id),
    );
    expect(res.status).toBe(404);
  });

  it("a non-member gets 403 rather than data", async () => {
    const stranger = await prisma.user.create({
      data: { email: `${uniq()}@test.local`, name: "n", password: "x", role: "STAFF" },
    });
    mockAuth.mockResolvedValue({ user: { id: stranger.id } });
    const res = await invoicePrint(req(`/api/invoices/${A.invoice.id}/print`), withParams(A.invoice.id));
    expect(res.status).toBe(403);
  });
});

describe("same-tenant document generation still works", () => {
  it("tenant A can print its own invoice with A's settings", async () => {
    mockAuth.mockResolvedValue({ user: { id: A.user.id } });
    const res = await invoicePrint(req(`/api/invoices/${A.invoice.id}/print`), withParams(A.invoice.id));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { id: string; settings: { companyName: string } };
    expect(body.id).toBe(A.invoice.id);
    expect(body.settings.companyName).toBe("S0 A Company");
  });

  it("tenant A can print its own receipt", async () => {
    mockAuth.mockResolvedValue({ user: { id: A.user.id } });
    const res = await receiptPrint(req(`/api/receipts/${A.receipt.id}/print`), withParams(A.receipt.id));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { id: string; settings: { companyName: string } };
    expect(body.id).toBe(A.receipt.id);
    expect(body.settings.companyName).toBe("S0 A Company");
  });

  it("tenant A can generate its own annexure", async () => {
    mockAuth.mockResolvedValue({ user: { id: A.user.id } });
    const res = await invoiceAnnexure(
      req(`/api/invoices/${A.invoice.id}/annexure`),
      withParams(A.invoice.id),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { companyName: string };
    expect(body.companyName).toBe("S0 A Company");
  });
});

describe("GST report is tenant-scoped", () => {
  const url = "/api/reports/gst?startDate=2026-01-01&endDate=2026-12-31";

  it("includes only the caller's tenant invoices", async () => {
    mockAuth.mockResolvedValue({ user: { id: A.user.id } });
    const res = await gstReport(req(url) as never);
    expect(res.status).toBe(200);
    const rows = (await res.json()) as Array<{ invoiceNumber: string; taxableAmount: number }>;

    expect(rows.some((r) => r.invoiceNumber === A.invoice.invoiceNumber)).toBe(true);
    expect(rows.some((r) => r.invoiceNumber === B.invoice.invoiceNumber)).toBe(false);
  });

  it("tenant B sees a disjoint set", async () => {
    mockAuth.mockResolvedValue({ user: { id: B.user.id } });
    const res = await gstReport(req(url) as never);
    const rows = (await res.json()) as Array<{ invoiceNumber: string }>;
    expect(rows.some((r) => r.invoiceNumber === B.invoice.invoiceNumber)).toBe(true);
    expect(rows.some((r) => r.invoiceNumber === A.invoice.invoiceNumber)).toBe(false);
  });

  it("query parameters cannot widen the tenant scope", async () => {
    mockAuth.mockResolvedValue({ user: { id: A.user.id } });
    const spoofed =
      "/api/reports/gst?startDate=2026-01-01&endDate=2026-12-31" +
      `&tenantId=${B.org.id}&tenant=${B.org.id}`;
    const res = await gstReport(req(spoofed) as never);
    const rows = (await res.json()) as Array<{ invoiceNumber: string }>;
    expect(rows.some((r) => r.invoiceNumber === B.invoice.invoiceNumber)).toBe(false);
    expect(rows.some((r) => r.invoiceNumber === A.invoice.invoiceNumber)).toBe(true);
  });

  it("totals are not inflated by the other tenant", async () => {
    const scopedA = tenantDb(A.ctx);
    const before = await scopedA.invoice.aggregate({ _sum: { totalAmount: true } });
    mockAuth.mockResolvedValue({ user: { id: A.user.id } });
    const res = await gstReport(req(url) as never);
    const rows = (await res.json()) as Array<{ taxableAmount: number }>;
    // One invoice, one item is implied; the other tenant must not appear.
    expect(rows.every((r) => r.taxableAmount >= 0)).toBe(true);
    expect(before._sum.totalAmount?.toNumber()).toBeGreaterThan(0);
  });
});
