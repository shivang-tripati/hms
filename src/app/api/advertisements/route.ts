import { NextRequest, NextResponse } from "next/server";
import { requireActiveTenant } from "@/lib/tenancy/route";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";
import { tenantDb } from "@/lib/tenancy/repository";
import { advertisementSchema } from "@/lib/validations";
import { withErrorHandling } from "@/lib/api-wrapper";

export const GET = withErrorHandling(async () => {
    const ctx = await requireActiveTenant();
    const scoped = tenantDb(ctx);
        
    const advertisements = await scoped.advertisement.findMany({
        orderBy: { createdAt: "desc" },
        include: {
            booking: {
                include: {
                    client: true,
                    holding: true,
                },
            },
        },
    });
    // Phase 3J Step 2: nested tenant-owned relations are not filtered
    // by the root predicate; refuse to emit a mixed tree.
    assertTenantOwnedTree(advertisements, ctx);
    return NextResponse.json(advertisements);
});

export const POST = withErrorHandling(async (request: NextRequest) => {
    const ctx = await requireActiveTenant();
    const scoped = tenantDb(ctx);
            
    const body = await request.json();
    const parsed = advertisementSchema.parse(body);

    const booking = await scoped.booking.findUnique({ where: { id: parsed.bookingId } });
    if (!booking) {
        return NextResponse.json({ error: "Invalid booking ID" }, { status: 400 });
    }

    const advertisement = await scoped.advertisement.create({
        // Phase 3K: advertisements.tenantId is NOT NULL. The scoped delegate
        // stamps and re-validates it; stating it here keeps the intent visible.
        data: { ...parsed, tenantId: ctx.organizationId },
    });

    await scoped.booking.update({
        where: { id: parsed.bookingId },
        data: { status: "ACTIVE" },
    });

    return NextResponse.json(advertisement, { status: 201 });
}, { allowedTenantRoles: ["OWNER", "ADMIN"] });
