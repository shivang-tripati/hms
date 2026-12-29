import { NextResponse } from "next/server";
import { getAnalyticsOverview } from "@/lib/reports";
import { withErrorHandling } from "@/lib/api-wrapper";
import { requireActiveTenant } from "@/lib/tenancy/route";
import { tenantDb } from "@/lib/tenancy/repository";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";

/**
 * Phase 3H: previously unauthenticated and unscoped. `getAnalyticsOverview`
 * aggregated invoices, bookings, clients, holdings, tasks and maintenance across
 * EVERY tenant and returned the totals to any anonymous caller.
 */
export const GET = withErrorHandling(async () => {
  const ctx = await requireActiveTenant();
  const overview = await getAnalyticsOverview(tenantDb(ctx));
  // Top-level aggregates are tenant-scoped by the client; any nested tenant-owned
  // row that contradicts that fails closed rather than being emitted.
  assertTenantOwnedTree(overview, ctx);
  return NextResponse.json(overview);
}, { allowedTenantRoles: ["OWNER", "ADMIN"] });