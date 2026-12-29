import { NextRequest, NextResponse } from "next/server";
import {
  getRecentMaintenanceRecords,
  getUpcomingMaintenance,
  getMaintenanceMonthlyCosts,
} from "@/lib/reports";
import { withErrorHandling } from "@/lib/api-wrapper";
import { requireActiveTenant } from "@/lib/tenancy/route";
import { tenantDb } from "@/lib/tenancy/repository";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";

/**
 * Phase 3H: previously unauthenticated and unscoped, returning maintenance
 * records, upcoming tasks and monthly cost aggregates for every tenant.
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

  const [recentRecords, upcomingMaintenance, monthlyCosts] = await Promise.all([
    getRecentMaintenanceRecords(db, filters),
    getUpcomingMaintenance(db, filters),
    getMaintenanceMonthlyCosts(db, filters),
  ]);

  assertTenantOwnedTree({ recentRecords, upcomingMaintenance, monthlyCosts }, ctx);
  return NextResponse.json({ recentRecords, upcomingMaintenance, monthlyCosts });
}, { allowedTenantRoles: ["OWNER", "ADMIN"] });