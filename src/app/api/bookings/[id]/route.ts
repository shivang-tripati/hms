import { NextRequest, NextResponse } from "next/server";
import { errorResponse, isTenantAdmin, requireActiveTenant } from "@/lib/tenancy/route";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";
import { tenantDb, type TenantScopedDb } from "@/lib/tenancy/repository";
import { bookingSchema } from "@/lib/validations";

// Exported (unchanged logic) so the conflict rules can be regression-tested.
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

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const ctx = await requireActiveTenant();
        const scoped = tenantDb(ctx);
                const { id } = await params;
        const booking = await scoped.booking.findUnique({
            where: { id },
            include: {
                client: true,
                holding: true,
                advertisements: true,
                invoices: true,
            },
        });


        // Phase 3H: nested tenant-owned relations must belong to this tenant.
        assertTenantOwnedTree(booking, ctx);
        return NextResponse.json(booking);
    } catch (error) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[GET /api/bookings/[id]]", error);
        return NextResponse.json({ error: "Failed to fetch booking" }, { status: 500 });
    }
}

export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const ctx = await requireActiveTenant();
        if (!isTenantAdmin(ctx)) {
            return NextResponse.json({ error: "Forbidden" }, { status: 403 });
        }
        const scoped = tenantDb(ctx);

        const { id } = await params;
        const body = await request.json();
        const parsed = bookingSchema.parse(body);

        const isAvailable = await checkAvailability(
            scoped,
            parsed.holdingId,
            parsed.startDate,
            parsed.endDate,
            id,
        );
        if (!isAvailable) {
            return NextResponse.json(
                { error: "Holding is not available for the selected dates." },
                { status: 409 },
            );
        }

        const booking = await scoped.booking.update({ where: { id }, data: parsed });

        if (parsed.status === "ACTIVE" || parsed.status === "CONFIRMED") {
            await scoped.holding.update({ where: { id: parsed.holdingId }, data: { status: "BOOKED" } });

        } else if (parsed.status === "CANCELLED" || parsed.status === "COMPLETED") {
            await scoped.holding.update({ where: { id: parsed.holdingId }, data: { status: "AVAILABLE" } });
            const advertisement = await scoped.advertisement.findFirst({ where: { bookingId: id } });
            if (advertisement) {
                await scoped.advertisement.update({ where: { id: advertisement.id }, data: { status: parsed.status === "CANCELLED" ? "REMOVED" : "COMPLETED" } });
            }
        }
        return NextResponse.json(booking);
    } catch (error: any) {
        if (error?.name === "ZodError") {
            return NextResponse.json({ error: error.errors }, { status: 400 });
        }
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[PUT /api/bookings/[id]]", error);
        return NextResponse.json({ error: "Failed to update booking" }, { status: 500 });
    }
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const ctx = await requireActiveTenant();
        if (!isTenantAdmin(ctx)) {
            return NextResponse.json({ error: "Forbidden" }, { status: 403 });
        }
        const scoped = tenantDb(ctx);

        const { id } = await params;
        await scoped.booking.delete({ where: { id } });
        return new NextResponse(null, { status: 204 });
    } catch (error) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[DELETE /api/bookings/[id]]", error);
        return NextResponse.json({ error: "Failed to delete booking" }, { status: 500 });
    }
}
