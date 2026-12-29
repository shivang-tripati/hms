import { NextRequest, NextResponse } from "next/server";
import { getHoldingOccupancy, getHoldingsSummary } from "@/lib/reports";
import { withErrorHandling } from "@/lib/api-wrapper";
import { requireActiveTenant } from "@/lib/tenancy/route";
import { tenantDb } from "@/lib/tenancy/repository";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";

/**
 * Phase 3H: previously unauthenticated and unscoped, returning holding
 * occupancy counts and a holdings summary for every tenant.
 */
export const GET = withErrorHandling(async (request: NextRequest) => {
  const ctx = await requireActiveTenant();
  const db = tenantDb(ctx);

  const { searchParams } = new URL(request.url);
  const startDateStr = searchParams.get("startDate");
  const endDateStr = searchParams.get("endDate");
  const search = searchParams.get("search") || undefined;

  const filters = {
    startDate: startDateStr ? new Date(startDateStr) : undefined,
    endDate: endDateStr ? new Date(endDateStr) : undefined,
    search,
  };

  const [occupancy, holdings] = await Promise.all([
    getHoldingOccupancy(db, filters),
    getHoldingsSummary(db, filters),
  ]);

  assertTenantOwnedTree(holdings, ctx);
  return NextResponse.json({ occupancy, holdings });
}, { allowedTenantRoles: ["OWNER", "ADMIN"] });