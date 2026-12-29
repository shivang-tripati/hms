import { NextRequest, NextResponse } from "next/server";
import {
  getTaskTypeCounts,
  getTaskCompletionMetrics,
  getTaskCostVariance,
} from "@/lib/reports";
import { requireActiveTenant } from "@/lib/tenancy/route";
import { tenantDb } from "@/lib/tenancy/repository";
import { withErrorHandling } from "@/lib/api-wrapper";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";

export const GET = withErrorHandling(async (request: NextRequest) => {
    const ctx = await requireActiveTenant();
    const scoped = tenantDb(ctx);
    const { searchParams } = new URL(request.url);
    const startDateStr = searchParams.get("startDate");
    const endDateStr = searchParams.get("endDate");
    const search = searchParams.get("search") || undefined;

    const filters = {
      startDate: startDateStr ? new Date(startDateStr) : undefined,
      endDate: endDateStr ? new Date(endDateStr) : undefined,
      search,
    };

    const dateFilter = {
      ...(filters.startDate ? { gte: filters.startDate } : {}),
      ...(filters.endDate ? { lte: filters.endDate } : {}),
    };

    const searchFilter = filters.search
      ? { title: { contains: filters.search, mode: "insensitive" as const } }
      : {};

    const [taskTypeCounts, completionMetrics, costVariance, statusCounts] =
      await Promise.all([
        getTaskTypeCounts(scoped, filters),
        getTaskCompletionMetrics(scoped, filters),
        getTaskCostVariance(scoped, filters),
        scoped.task.groupBy({
          by: ["status"],
          where: {
            ...(Object.keys(dateFilter).length > 0 ? { createdAt: dateFilter } : {}),
            ...searchFilter,
          },
          _count: true,
        }),
      ]);

    const statusMap = statusCounts.reduce<Record<string, number>>(
      (acc, s) => {
        acc[s.status] = s._count;
        return acc;
      },
      {}
    );

    const totalTasks = (Object.values(statusMap) as number[]).reduce(
      (sum, value) => sum + value,
      0
    );

    const payload = {
      taskTypeCounts,
      completionMetrics,
      costVariance,
      totalTasks,
      completedTasks: statusMap["COMPLETED"] ?? 0,
      pendingTasks: statusMap["PENDING"] ?? 0,
      inProgressTasks: statusMap["IN_PROGRESS"] ?? 0,
    };
    // Grouped counts and nested rows must belong to this tenant only.
    assertTenantOwnedTree(payload, ctx);
    return NextResponse.json(payload);
}, { allowedTenantRoles: ["OWNER", "ADMIN"] });
