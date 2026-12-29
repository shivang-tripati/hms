import { NextResponse } from "next/server";
import { errorResponse, isTenantAdmin, requireActiveTenant } from "@/lib/tenancy/route";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";
import { tenantDb } from "@/lib/tenancy/repository";
import logger from "@/lib/logger";

export async function GET() {
    try {
        const ctx = await requireActiveTenant();
        if (!isTenantAdmin(ctx)) {
            return NextResponse.json({ error: "Forbidden" }, { status: 403 });
        }
        const scoped = tenantDb(ctx);
                        console.log("[GET /api/dashboard] Starting fetching stats...");
        const now = new Date();
        const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
        const nextWeek = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 7));

        const startOfMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
        const endOfMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0));

        logger.info("start all")
        console.log("[GET /api/dashboard] Running Promise.all for stats...");
        const [
            totalHoldings,
            totalClients,
            activeBookings,
            monthlyRevenueAgg,
            pendingTasks,
            recentBookings,
            expiringBookings,
            upcomingTasks,
        ] = await Promise.all([
            scoped.holding.count().catch((err: Error) => { console.error("Error in totalHoldings:", err); throw err; }),
            scoped.client.count().catch((err: Error) => { console.error("Error in totalClients:", err); throw err; }),
            scoped.booking.count({
                where: {
                    status: { in: ["CONFIRMED", "ACTIVE"] },
                },
            }).catch((err: Error) => { console.error("Error in activeBookings:", err); throw err; }),
            scoped.invoice.aggregate({
                _sum: { totalAmount: true },
                where: {
                    invoiceDate: { gte: startOfMonth, lte: endOfMonth },
                    status: { not: "CANCELLED" },
                },
            }).catch((err: Error) => { console.error("Error in monthlyRevenueAgg:", err); throw err; }),
            scoped.task.count({ where: { status: { in: ["PENDING", "IN_PROGRESS"] } } }).catch((err: Error) => { console.error("Error in pendingTasks:", err); throw err; }),
            scoped.booking.findMany({
                take: 5,
                orderBy: { createdAt: "desc" },
                include: {
                    client: { select: { name: true } },
                    holding: { select: { code: true, name: true } },
                },
            }).catch((err: Error) => { console.error("Error in recentBookings:", err); throw err; }),
            scoped.booking.findMany({
                where: {
                    endDate: { gte: today, lte: nextWeek },
                    status: { in: ["CONFIRMED", "ACTIVE"] },
                },
                take: 5,
                orderBy: { endDate: "asc" },
                include: {
                    client: { select: { name: true } },
                    holding: { select: { code: true } },
                },
            }).catch((err: Error) => { console.error("Error in expiringBookings:", err); throw err; }),
            scoped.task.findMany({
                where: {
                    scheduledDate: {
                        gte: today,
                        lte: nextWeek
                    },
                    status: { in: ["PENDING", "IN_PROGRESS"] },
                },
                take: 10,
                orderBy: { scheduledDate: "asc" },
                include: {
                    holding: { select: { code: true } },
                    assignedTo: { select: { name: true } }
                }
            }).catch((err: Error) => { console.error("Error in upcomingTasks:", err); console.log(err); return []; }),
        ]);
        console.log("[GET /api/dashboard] Stats fetched successfully.");
        const monthlyRevenue = monthlyRevenueAgg._sum.totalAmount
            ? Number(monthlyRevenueAgg._sum.totalAmount)
            : 0;

    // Phase 3J Step 2: recent bookings/tasks include nested client/holding.
    assertTenantOwnedTree({ recentBookings, expiringBookings, upcomingTasks }, ctx);
        return NextResponse.json({
            totalHoldings,
            totalClients,
            activeBookings,
            monthlyRevenue,
            pendingTasks,
            recentBookings,
            expiringBookings,
            upcomingTasks,
        });
    } catch (error) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[GET /api/dashboard] Fatal error:", error);
        return NextResponse.json({ error: "Failed to fetch dashboard stats" }, { status: 500 });
    }
}
