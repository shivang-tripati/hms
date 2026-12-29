import { NextRequest, NextResponse } from "next/server";
import { requireActiveTenant } from "@/lib/tenancy/route";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";
import { tenantDb, type TenantScopedDb } from "@/lib/tenancy/repository";
import { assertTenantReferences } from "@/lib/tenancy/relations";
import { bookingSchema } from "@/lib/validations";
import { withErrorHandling } from "@/lib/api-wrapper";

export async function checkAvailability(
    scoped: Pick<TenantScopedDb, "booking">,
    holdingId: string,
    startDate: Date,
    endDate: Date,
    excludeBookingId?: string,
): Promise<boolean> {
    const collisions = await scoped.booking.count({
        where: {
            holdingId,
            status: { in: ["CONFIRMED", "ACTIVE"] },
            id: excludeBookingId ? { not: excludeBookingId } : undefined,
            AND: [{ startDate: { lte: endDate } }, { endDate: { gte: startDate } }],
        },
    });
    return collisions === 0;
}

export const GET = withErrorHandling(async () => {
    const ctx = await requireActiveTenant();
    const scoped = tenantDb(ctx);
    const bookings = await scoped.booking.findMany({
        orderBy: { createdAt: "desc" },
        include: {
            client: {
                include: {
                    city: true,
                },
            },
            holding: {
                include: {
                    city: true,
                    hsnCode: true,
                },
            },
            advertisements: { select: { id: true, campaignName: true, brandName: true, status: true, removalDate: true } },
        },
    });
    // Phase 3J Step 2: nested tenant-owned relations are not filtered
    // by the root predicate; refuse to emit a mixed tree.
    assertTenantOwnedTree(bookings, ctx);
    return NextResponse.json(bookings);
});

export const POST = withErrorHandling(async (request: NextRequest) => {
    const ctx = await requireActiveTenant();
    const scoped = tenantDb(ctx);
        const body = await request.json();
    const parsed = bookingSchema.parse(body);

    const holding = await scoped.holding.findUnique({
        where: { id: parsed.holdingId },
        select: { status: true }
    });

    if (!holding || holding.status !== "AVAILABLE") {
        return NextResponse.json(
            { error: "Booking is only allowed for AVAILABLE hoardings." },
            { status: 400 }
        );
    }

    const isAvailable = await checkAvailability(scoped, parsed.holdingId, parsed.startDate, parsed.endDate);
    if (!isAvailable) {
        return NextResponse.json(
            { error: "Holding has overlapping bookings for the selected dates." },
            { status: 409 },
        );
    }

    const booking = await scoped.booking.create({
        data: {
            ...parsed,
            status: "CONFIRMED",

            tenantId: ctx.organizationId,
        }
    });

    await scoped.holding.update({
        where: { id: parsed.holdingId },
        data: { status: "BOOKED" },
    });

    return NextResponse.json(booking, { status: 201 });
}, { allowedTenantRoles: ["OWNER", "ADMIN"] });
