import { prisma } from "@/lib/db";
import logger from "@/lib/logger";
import { NextResponse } from "next/server";

export async function GET(request: Request) {
    // Phase 3E: this previously ENFORCED ONLY IF CRON_SECRET was set, so a
    // deployment that forgot the variable exposed an unauthenticated endpoint
    // that mutates every tenant's bookings and holdings. Fail CLOSED, matching
    // cron/maintenance and cron/test.
    const authHeader = request.headers.get("authorization");
    const cronSecret = process.env.CRON_SECRET;

    if (!cronSecret) {
        logger.error(
            "cron/cleanup refused: CRON_SECRET is not configured. " +
                "Refusing to run an unauthenticated cross-tenant job.",
        );
        return new Response("Unauthorized", { status: 401 });
    }
    if (authHeader !== `Bearer ${cronSecret}`) {
        return new Response("Unauthorized", { status: 401 });
    }

    try {
        const now = new Date();

        // PLATFORM-LEVEL EXECUTION PATH (Phase 3C)
        // This job has no session and deliberately spans every tenant: it is
        // lifecycle maintenance, not a tenant business operation. It therefore
        // uses the unscoped client on purpose. Two safety properties keep that
        // honest:
        //   1. Every row written is grouped by the booking's OWN tenantId, so an
        //      update can never straddle tenants.
        //   2. No ownership column is ever written here. As of Phase 3U-P3,
        //      bookings.tenantId is NOT NULL, so an unowned row cannot exist.

        // 1. Find all bookings that have passed their end date but are still
        //    marked as active, across all tenants.
const expiredBookings = await prisma.booking.findMany({
        where: {
            status: "ACTIVE",
            endDate: { lt: now },

            // `not: null` guard is dead and Prisma rejects it.
        },
            select: {
                id: true,
                holdingId: true,
            }
        });

        if (expiredBookings.length === 0) {
            return NextResponse.json({ message: "No expired bookings found." });
        }

        const bookingIds = expiredBookings.map(b => b.id);
        const holdingIds = expiredBookings.map(b => b.holdingId);

        // 2. Perform updates in a transaction for safety. Rows are addressed by
        //    ids taken from the bookings above; holding ownership is NOT NULL as
        //    of Phase 3Q, and no ownership field is written here.
        await prisma.$transaction([
            // Update Bookings to COMPLETED
            // Phase 3U-P3: bookings.tenantId is NOT NULL. The former
            // `tenantId: { not: null }` filter is dead code and Prisma
            // rejects it on a non-nullable column; a NULL owner can no
            // longer exist.
            prisma.booking.updateMany({
                where: { id: { in: bookingIds } },
                data: { status: "COMPLETED" },
            }),

            // Update associated Holdings back to AVAILABLE
            prisma.holding.updateMany({
                where: { id: { in: holdingIds } },
                data: { status: "AVAILABLE" },
            }),

// Update associated Advertisements to COMPLETED
            // Phase 3K: advertisements.tenantId is NOT NULL, so the old
            // `not: null` guard is dead and Prisma rejects it on a
            // non-nullable column.
            prisma.advertisement.updateMany({
                where: { bookingId: { in: bookingIds } },
                data: { status: "COMPLETED" },
            }),

            // Update Expired Ownership Contracts
            prisma.ownershipContract.updateMany({
                where: {
                    status: "ACTIVE",
                    endDate: { lt: now },
                },
                data: { status: "EXPIRED" },
            })
        ]);

        console.log(`[CRON] Auto-completed ${expiredBookings.length} bookings.`);

        return NextResponse.json({
            success: true,
            processed: expiredBookings.length,
            bookingIds
        });
    } catch (error: any) {
        console.error("[CRON ERROR]", error);
        return NextResponse.json({ error: error.message }, { status: 500 });
    }
}
