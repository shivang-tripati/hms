import { NextRequest, NextResponse } from "next/server";
import { errorResponse, isTenantAdmin, requireActiveTenant } from "@/lib/tenancy/route";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";
import { tenantDb } from "@/lib/tenancy/repository";

export async function GET(_req: NextRequest, { params }: { params: Promise<{ userId: string }> }) {
    try {
        const ctx = await requireActiveTenant();
        const { userId } = await params;
        if (!isTenantAdmin(ctx) && ctx.userId !== userId) {
            return NextResponse.json({ error: "Forbidden" }, { status: 403 });
        }
        const scoped = tenantDb(ctx);
        const now = new Date();
        const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

        // â”€â”€ Upcoming: next 7 days window â”€â”€
        const sevenDaysFromNow = new Date(today);
        sevenDaysFromNow.setDate(today.getDate() + 7);

        const [tasksCompletedThisMonth, pendingTasks, taskTypeCounts, recentTasks, upcomingTasks] = await Promise.all([
            scoped.task.count({
                where: {
                    assignedToId: userId,
                    status: "COMPLETED",
                    completedDate: { gte: startOfMonth },
                },
            }),
            scoped.task.count({
                where: {
                    assignedToId: userId,
                    status: { in: ["PENDING"] },
                },
            }),
            scoped.task.groupBy({
                by: ["taskType", "status"],
                where: { assignedToId: userId },
                _count: { id: true },
            }),
            scoped.task.findMany({
                where: { assignedToId: userId, status: "PENDING" },
                take: 5,
                orderBy: { createdAt: "desc" },
                include: { holding: { select: { code: true, name: true } } },
            }),
            // â”€â”€ Upcoming tasks: due within next 7 days, not completed/cancelled â”€â”€
            scoped.task.findMany({
                where: {
                    assignedToId: userId,
                    status: { in: ["PENDING", "IN_PROGRESS"] },
                    scheduledDate: {
                        gte: today,
                        lte: sevenDaysFromNow,
                    },
                },
                orderBy: { scheduledDate: "asc" },
                take: 10,
                include: {
                    holding: { select: { code: true, name: true } },
                    booking: {
                        select: {
                            holding: { select: { code: true, name: true } },
                        },
                    },
                },
            }),
        ]);

    // Phase 3J Step 2: grouped counts are tenant-scoped; nested rows verified.
    assertTenantOwnedTree({ recentTasks, upcomingTasks }, ctx);
        return NextResponse.json({
            tasksCompletedThisMonth,
            pendingTasks,
            taskTypeCounts,
            recentTasks,
            upcomingTasks,
        });
    } catch (error) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[GET /api/dashboard/staff/[userId]]", error);
        return NextResponse.json({ error: "Failed to fetch staff stats" }, { status: 500 });
    }
}

