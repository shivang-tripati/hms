import { NextRequest, NextResponse } from "next/server";
import { getClientListReport, getClientDetail } from "@/lib/reports";
import { withErrorHandling } from "@/lib/api-wrapper";
import { requireActiveTenant } from "@/lib/tenancy/route";
import { tenantDb } from "@/lib/tenancy/repository";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";

/**
 * Phase 3H: this route had NO authentication and NO tenant context, and
 * `src/lib/reports.ts` used the raw Prisma client — so it returned client,
 * booking and invoice data for EVERY tenant to any anonymous caller.
 *
 * It now requires an authenticated, active tenant and reads through the
 * tenant-scoped client.
 */
export const GET = withErrorHandling(async (request: NextRequest) => {
  const ctx = await requireActiveTenant();
  const db = tenantDb(ctx);

  const { searchParams } = new URL(request.url);
  const clientId = searchParams.get("clientId");

  const startDateStr = searchParams.get("startDate");
  const endDateStr = searchParams.get("endDate");
  const search = searchParams.get("search") || undefined;

  const filters = {
    startDate: startDateStr ? new Date(startDateStr) : undefined,
    endDate: endDateStr ? new Date(endDateStr) : undefined,
    search,
  };

  if (clientId) {
    const detail = await getClientDetail(db, clientId);
    if (!detail) {
      // Same response for "not yours" and "does not exist".
      return NextResponse.json({ error: "Client not found" }, { status: 404 });
    }
    // Nested bookings/invoices are tenant-owned; refuse to emit a mixed tree.
    assertTenantOwnedTree(detail, ctx);
    return NextResponse.json(detail);
  }

  const report = await getClientListReport(db, filters);
  assertTenantOwnedTree(report, ctx);
  return NextResponse.json(report);
}, { allowedTenantRoles: ["OWNER", "ADMIN"] });