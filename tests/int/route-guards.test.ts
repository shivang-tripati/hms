/**
 * Authorization matrix tests — CURRENT behavior (documented, not fixed).
 *
 * Only routes wrapped by withErrorHandling with allowedRoles: [ADMIN] have a
 * role check. Derived from the source (NOT assumed):
 *
 *   ADMIN-only (13)  POST bookings|clients|holdings|invoices|advertisements|
 *                          payments|receipts
 *                   GET/PUT/DELETE invoices/[id]
 *                   GET  invoices, receipts, accounting/payments
 *
 *   No role check (4)  GET bookings, clients, holdings, advertisements
 *                      -> STAFF can read these lists today. KNOWN GAP,
 *                         deliberately NOT fixed in Phase 1 (see docs/migration-safety.md).
 *
 * Route handlers hit the DISPOSABLE test DB (setup.ts pins DATABASE_URL).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { UserRole } from "@prisma/client";
import { createOrganization } from "@/lib/tenancy/organization";
import { makeTestPrisma } from "../helpers/test-db";

const mockAuth = vi.hoisted(() => vi.fn());

vi.mock("@/auth", () => ({
  auth: mockAuth,
  handlers: {},
  signIn: vi.fn(),
  signOut: vi.fn(),
}));

// --- import handlers under test (after hoisted mock) ---
import { GET as bookingsGET, POST as bookingsPOST } from "@/app/api/bookings/route";
import { GET as clientsGET, POST as clientsPOST } from "@/app/api/clients/route";
import { GET as holdingsGET, POST as holdingsPOST } from "@/app/api/holdings/route";
import { GET as invoicesGET, POST as invoicesPOST } from "@/app/api/invoices/route";
import { GET as advertisementsGET, POST as advertisementsPOST } from "@/app/api/advertisements/route";
import { GET as paymentsGET, POST as paymentsPOST } from "@/app/api/accounting/payments/route";
import { GET as receiptsGET, POST as receiptsPOST } from "@/app/api/receipts/route";
import {
  GET as invoiceByIdGET,
  PUT as invoiceByIdPUT,
  DELETE as invoiceByIdDELETE,
} from "@/app/api/invoices/[id]/route";
import { PUT as settingsPUT } from "@/app/api/settings/route";
import { POST as journalPOST } from "@/app/api/accounting/journal-entries/route";
import { GET as journalEntriesGET } from "@/app/api/accounting/journal-entries/route";
import { GET as journalEntryByIdGET } from "@/app/api/accounting/journal-entries/[id]/route";
import { GET as ledgersGET } from "@/app/api/accounting/ledgers/route";
import { GET as ledgerByIdGET } from "@/app/api/accounting/ledgers/[id]/route";
import { GET as ledgerStatementGET } from "@/app/api/accounting/ledgers/[id]/statement/route";
import { GET as vendorsGET } from "@/app/api/accounting/vendors/route";
import { GET as vendorByIdGET } from "@/app/api/accounting/vendors/[id]/route";
import { GET as paymentByIdGET } from "@/app/api/accounting/payments/[id]/route";
import { GET as generalLedgerGET } from "@/app/api/accounting/reports/general-ledger/route";
import { GET as trialBalanceGET } from "@/app/api/accounting/reports/trial-balance/route";
import { GET as vendorStatementGET } from "@/app/api/accounting/reports/vendor-statement/route";
import { GET as billingStatsGET } from "@/app/api/billing/stats/route";
import { GET as dashboardGET } from "@/app/api/dashboard/route";
import { GET as reportsOverviewGET } from "@/app/api/reports/overview/route";
import { GET as reportsClientsGET } from "@/app/api/reports/clients/route";
import { GET as reportsHoldingsGET } from "@/app/api/reports/holdings/route";
import { GET as reportsMaintenanceGET } from "@/app/api/reports/maintenance/route";
import { GET as reportsTasksGET } from "@/app/api/reports/tasks/route";
import { POST as vendorsPOST } from "@/app/api/accounting/vendors/route";
import { POST as contractsPOST } from "@/app/api/contracts/route";
import { PUT as clientsPUT, DELETE as clientsDELETE } from "@/app/api/clients/[id]/route";
import { DELETE as receiptsDELETE } from "@/app/api/receipts/[id]/route";
import { DELETE as tasksDELETE } from "@/app/api/tasks/[id]/route";
import { POST as taskReviewPOST } from "@/app/api/tasks/[id]/review/route";
import { PATCH as suggestionPATCH } from "@/app/api/location-suggestions/[id]/route";
import { PUT as ledgerPUT } from "@/app/api/accounting/ledgers/[id]/route";
import { POST as citiesPOST } from "@/app/api/master-data/cities/route";
import { PUT as citiesPUT, DELETE as citiesDELETE } from "@/app/api/master-data/cities/[id]/route";
import { POST as holdingTypesPOST } from "@/app/api/master-data/holding-types/route";
import { PUT as holdingTypesPUT, DELETE as holdingTypesDELETE } from "@/app/api/master-data/holding-types/[id]/route";
import { POST as hsnCodesPOST } from "@/app/api/master-data/hsn-codes/route";
import { PUT as hsnCodesPUT, DELETE as hsnCodesDELETE } from "@/app/api/master-data/hsn-codes/[id]/route";
import { GET as staffDashboardGET } from "@/app/api/dashboard/staff/[userId]/route";

type RouteSpec = {
  name: string;
  method: string;
  path: string;
  adminOnly: boolean;
  invoke: (req: NextRequest) => Promise<Response>;
};

function req(path: string, method = "GET"): NextRequest {
  // Bodies only for methods that read one; the ADMIN-passes-gate test reaches
  // real handlers, and an empty body would make them 500 on req.json().
  const withBody = method === "POST" || method === "PUT";
  return new NextRequest(
    new Request(`http://localhost${path}`, {
      method,
      ...(withBody
        ? { body: "{}", headers: { "content-type": "application/json" } }
        : {}),
    }),
  );
}

async function callWithId(
  handler: (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => Promise<Response>,
  path: string,
  method = "GET",
): Promise<Response> {
  return handler(req(path, method), {
    params: Promise.resolve({ id: "no-such-id-for-gate-tests" }),
  });
}

/**
 * Phase 3B: several handlers now also require a verified tenant membership, so
 * the fake users need real memberships or every request would 403/500 before
 * reaching the authorization assertion this suite is about.
 */
let ADMIN_ID = "";
let STAFF_ID = "";
let prisma: ReturnType<typeof makeTestPrisma>;

beforeAll(async () => {
  prisma = makeTestPrisma();
  const org = await createOrganization(
    { name: `RG tenant ${Date.now().toString(36)}`, type: "TENANT" },
    prisma,
  );
  const admin = await prisma.user.create({
    data: {
      email: `rg-admin-${Date.now().toString(36)}@test.local`,
      name: "rg admin",
      password: "x",
      role: "ADMIN",
    },
  });
  const staff = await prisma.user.create({
    data: {
      email: `rg-staff-${Date.now().toString(36)}@test.local`,
      name: "rg staff",
      password: "x",
      role: "STAFF",
    },
  });
  await prisma.organizationMembership.createMany({
    data: [
      { userId: admin.id, organizationId: org.id, role: "ADMIN" },
      { userId: staff.id, organizationId: org.id, role: "STAFF" },
    ],
  });
  ADMIN_ID = admin.id;
  STAFF_ID = staff.id;
});

afterAll(async () => {
  await prisma.$disconnect();
});

const routes: RouteSpec[] = [
  { name: "GET  /api/bookings", method: "GET", path: "/api/bookings", adminOnly: false, invoke: (r) => bookingsGET(r) },
  { name: "POST /api/bookings", method: "POST", path: "/api/bookings", adminOnly: true, invoke: (r) => bookingsPOST(r) },
  { name: "GET  /api/clients", method: "GET", path: "/api/clients", adminOnly: false, invoke: (r) => clientsGET(r) },
  { name: "POST /api/clients", method: "POST", path: "/api/clients", adminOnly: true, invoke: (r) => clientsPOST(r) },
  { name: "GET  /api/holdings", method: "GET", path: "/api/holdings", adminOnly: false, invoke: (r) => holdingsGET(r) },
  { name: "POST /api/holdings", method: "POST", path: "/api/holdings", adminOnly: true, invoke: (r) => holdingsPOST(r) },
  { name: "GET  /api/invoices", method: "GET", path: "/api/invoices", adminOnly: true, invoke: (r) => invoicesGET(r) },
  { name: "POST /api/invoices", method: "POST", path: "/api/invoices", adminOnly: true, invoke: (r) => invoicesPOST(r) },
  { name: "GET  /api/advertisements", method: "GET", path: "/api/advertisements", adminOnly: false, invoke: (r) => advertisementsGET(r) },
  { name: "POST /api/advertisements", method: "POST", path: "/api/advertisements", adminOnly: true, invoke: (r) => advertisementsPOST(r) },
  { name: "GET  /api/accounting/payments", method: "GET", path: "/api/accounting/payments", adminOnly: true, invoke: (r) => paymentsGET(r) },
  { name: "POST /api/accounting/payments", method: "POST", path: "/api/accounting/payments", adminOnly: true, invoke: (r) => paymentsPOST(r) },
  { name: "GET  /api/receipts", method: "GET", path: "/api/receipts", adminOnly: true, invoke: (r) => receiptsGET(r) },
  { name: "POST /api/receipts", method: "POST", path: "/api/receipts", adminOnly: true, invoke: (r) => receiptsPOST(r) },
  { name: "GET  /api/invoices/[id]", method: "GET", path: "/api/invoices/no-such-id", adminOnly: true, invoke: (r) => callWithId(invoiceByIdGET, r.nextUrl.pathname) },
  { name: "PUT  /api/invoices/[id]", method: "PUT", path: "/api/invoices/no-such-id", adminOnly: true, invoke: () => callWithId(invoiceByIdPUT, "/api/invoices/no-such-id", "PUT") },
  { name: "DEL  /api/invoices/[id]", method: "DELETE", path: "/api/invoices/no-such-id", adminOnly: true, invoke: () => callWithId(invoiceByIdDELETE, "/api/invoices/no-such-id", "DELETE") },
];

beforeEach(() => {
  mockAuth.mockReset();
});

describe("authorization matrix — CURRENT behavior of wrapped routes", () => {
  it("no session -> 401 on every wrapped route", async () => {
    mockAuth.mockResolvedValue(null);
    for (const route of routes) {
      const res = await route.invoke(req(route.path, route.method));
      expect(res.status, route.name).toBe(401);
      const body = (await res.json()) as { error: string };
      expect(body.error, route.name).toBe("Unauthorized");
    }
  });

  it("STAFF -> 403 on every ADMIN-only route", async () => {
    mockAuth.mockResolvedValue({ user: { id: STAFF_ID, role: "STAFF" } });
    const adminOnly = routes.filter((r) => r.adminOnly);
    expect(adminOnly).toHaveLength(13);
    for (const route of adminOnly) {
      const res = await route.invoke(req(route.path, route.method));
      expect(res.status, route.name).toBe(403);
      const body = (await res.json()) as { error: string };
      expect(body.error, route.name).toBe("Forbidden: Insufficient permissions");
    }
  });

  it("STAFF -> 403 on manual tenant-admin mutations", async () => {
    mockAuth.mockResolvedValue({ user: { id: STAFF_ID, role: "STAFF" } });
    const id = "no-such-id-for-gate-tests";
    const cases: Array<[string, () => Promise<Response>]> = [
      ["PUT  /api/settings", () => settingsPUT(req("/api/settings", "PUT"))],
      ["POST /api/accounting/journal-entries", () => journalPOST(req("/api/accounting/journal-entries", "POST"))],
      ["POST /api/accounting/vendors", () => vendorsPOST(req("/api/accounting/vendors", "POST"))],
      ["POST /api/contracts", () => contractsPOST(req("/api/contracts", "POST"))],
      ["PUT  /api/clients/[id]", () => callWithId(clientsPUT, `/api/clients/${id}`, "PUT")],
      ["DEL  /api/clients/[id]", () => callWithId(clientsDELETE, `/api/clients/${id}`, "DELETE")],
      ["DEL  /api/receipts/[id]", () => callWithId(receiptsDELETE, `/api/receipts/${id}`, "DELETE")],
      ["DEL  /api/tasks/[id]", () => callWithId(tasksDELETE, `/api/tasks/${id}`, "DELETE")],
      ["POST /api/tasks/[id]/review", () => callWithId(taskReviewPOST, `/api/tasks/${id}/review`, "POST")],
      ["PATCH /api/location-suggestions/[id]", () => callWithId(suggestionPATCH, `/api/location-suggestions/${id}`, "PATCH")],
      ["PUT  /api/accounting/ledgers/[id]", () => callWithId(ledgerPUT, `/api/accounting/ledgers/${id}`, "PUT")],
      ["POST /api/master-data/cities", () => citiesPOST()],
      ["PUT  /api/master-data/cities/[id]", () => citiesPUT()],
      ["DEL  /api/master-data/cities/[id]", () => citiesDELETE()],
      ["POST /api/master-data/holding-types", () => holdingTypesPOST()],
      ["PUT  /api/master-data/holding-types/[id]", () => holdingTypesPUT()],
      ["DEL  /api/master-data/holding-types/[id]", () => holdingTypesDELETE()],
      ["POST /api/master-data/hsn-codes", () => hsnCodesPOST()],
      ["PUT  /api/master-data/hsn-codes/[id]", () => hsnCodesPUT()],
      ["DEL  /api/master-data/hsn-codes/[id]", () => hsnCodesDELETE()],
      ["GET  /api/dashboard/staff/[userId] (other user)", () => staffDashboardGET(req(`/api/dashboard/staff/${ADMIN_ID}`), { params: Promise.resolve({ userId: ADMIN_ID }) })],
    ];

    for (const [name, invoke] of cases) {
      const res = await invoke();
      expect(res.status, name).toBe(403);
    }
  });

  it("STAFF -> 403 on manual finance/report reads", async () => {
    mockAuth.mockResolvedValue({ user: { id: STAFF_ID, role: "STAFF" } });
    const id = "no-such-id-for-gate-tests";
    const cases: Array<[string, () => Promise<Response>]> = [
      ["GET  /api/accounting/journal-entries", () => journalEntriesGET(req("/api/accounting/journal-entries"))],
      ["GET  /api/accounting/journal-entries/[id]", () => callWithId(journalEntryByIdGET, `/api/accounting/journal-entries/${id}`)],
      ["GET  /api/accounting/ledgers", () => ledgersGET(req("/api/accounting/ledgers"))],
      ["GET  /api/accounting/ledgers/[id]", () => callWithId(ledgerByIdGET, `/api/accounting/ledgers/${id}`)],
      ["GET  /api/accounting/ledgers/[id]/statement", () => callWithId(ledgerStatementGET, `/api/accounting/ledgers/${id}/statement`)],
      ["GET  /api/accounting/vendors", () => vendorsGET(req("/api/accounting/vendors"))],
      ["GET  /api/accounting/vendors/[id]", () => callWithId(vendorByIdGET, `/api/accounting/vendors/${id}`)],
      ["GET  /api/accounting/payments/[id]", () => callWithId(paymentByIdGET, `/api/accounting/payments/${id}`)],
      ["GET  /api/accounting/reports/general-ledger", () => generalLedgerGET(req("/api/accounting/reports/general-ledger"))],
      ["GET  /api/accounting/reports/trial-balance", () => trialBalanceGET(req("/api/accounting/reports/trial-balance"))],
      ["GET  /api/accounting/reports/vendor-statement", () => vendorStatementGET(req("/api/accounting/reports/vendor-statement"))],
      ["GET  /api/billing/stats", () => billingStatsGET()],
      ["GET  /api/dashboard", () => dashboardGET()],
      ["GET  /api/reports/overview", () => reportsOverviewGET(req("/api/reports/overview"))],
      ["GET  /api/reports/clients", () => reportsClientsGET(req("/api/reports/clients"))],
      ["GET  /api/reports/holdings", () => reportsHoldingsGET(req("/api/reports/holdings"))],
      ["GET  /api/reports/maintenance", () => reportsMaintenanceGET(req("/api/reports/maintenance"))],
      ["GET  /api/reports/tasks", () => reportsTasksGET(req("/api/reports/tasks"))],
    ];

    for (const [name, invoke] of cases) {
      const res = await invoke();
      expect(res.status, name).toBe(403);
    }
  });

  it("ADMIN -> 403 on shared master-data writes", async () => {
    mockAuth.mockResolvedValue({ user: { id: ADMIN_ID, role: "ADMIN" } });
    const cases: Array<[string, () => Promise<Response>]> = [
      ["POST /api/master-data/cities", () => citiesPOST()],
      ["PUT  /api/master-data/cities/[id]", () => citiesPUT()],
      ["DEL  /api/master-data/cities/[id]", () => citiesDELETE()],
      ["POST /api/master-data/holding-types", () => holdingTypesPOST()],
      ["PUT  /api/master-data/holding-types/[id]", () => holdingTypesPUT()],
      ["DEL  /api/master-data/holding-types/[id]", () => holdingTypesDELETE()],
      ["POST /api/master-data/hsn-codes", () => hsnCodesPOST()],
      ["PUT  /api/master-data/hsn-codes/[id]", () => hsnCodesPUT()],
      ["DEL  /api/master-data/hsn-codes/[id]", () => hsnCodesDELETE()],
    ];

    for (const [name, invoke] of cases) {
      const res = await invoke();
      expect(res.status, name).toBe(403);
      expect(((await res.json()) as { error: string }).error, name).toBe(
        "Shared master data is managed by the platform",
      );
    }
  });

  it("no session -> 401 on manual routes that resolve a tenant", async () => {
    mockAuth.mockResolvedValue(null);
    const cases: Array<[string, () => Promise<Response>]> = [
      ["POST /api/master-data/cities", () => citiesPOST()],
      ["GET  /api/dashboard/staff/[userId]", () => staffDashboardGET(req(`/api/dashboard/staff/${ADMIN_ID}`), { params: Promise.resolve({ userId: ADMIN_ID }) })],
    ];

    for (const [name, invoke] of cases) {
      const res = await invoke();
      expect(res.status, name).toBe(401);
    }
  });

  it("CURRENT GAP: STAFF is NOT blocked from the booking/client/holding/advertisement GET lists", async () => {
    mockAuth.mockResolvedValue({ user: { id: STAFF_ID, role: "STAFF" } });
    const leaks = routes.filter((r) => !r.adminOnly);
    expect(leaks.map((r) => r.name)).toEqual([
      "GET  /api/bookings",
      "GET  /api/clients",
      "GET  /api/holdings",
      "GET  /api/advertisements",
    ]);
    for (const route of leaks) {
      const res = await route.invoke(req(route.path, route.method));
      expect(res.status, `${route.name} leaks to STAFF (current behavior)`).toBe(200);
    }
  });

  it("ADMIN passes the gate on ADMIN-only routes (handler runs -> not 401/403)", async () => {
    mockAuth.mockResolvedValue({ user: { id: ADMIN_ID, role: "ADMIN" } });
    for (const route of routes.filter((r) => r.adminOnly)) {
      const res = await route.invoke(req(route.path, route.method));
      expect(res.status, route.name).not.toBe(401);
      expect(res.status, route.name).not.toBe(403);
    }
  });

  it("GET /api/invoices/[id] with ADMIN and unknown id returns 404 (not authorized-out)", async () => {
    mockAuth.mockResolvedValue({ user: { id: ADMIN_ID, role: "ADMIN" } });
    const res = await callWithId(invoiceByIdGET, "/api/invoices/no-such-id");
    expect(res.status).toBe(404);
  });
});

describe("CURRENT: role handling in the api-wrapper", () => {
  it("only recognizes ADMIN/STAFF roles from the UserRole enum", () => {
    expect(Object.values(UserRole as unknown as string[])).toEqual(expect.arrayContaining(["ADMIN", "STAFF"]));
  });
});
