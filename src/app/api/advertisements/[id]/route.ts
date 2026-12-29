import { NextRequest, NextResponse } from "next/server";
import { errorResponse, isTenantAdmin, requireActiveTenant } from "@/lib/tenancy/route";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";
import { tenantDb } from "@/lib/tenancy/repository";
import { advertisementSchema } from "@/lib/validations";

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const ctx = await requireActiveTenant();
        const scoped = tenantDb(ctx);
                        const { id } = await params;
        const advertisement = await scoped.advertisement.findUnique({
            where: { id },
            include: {
                booking: {
                    include: {
                        client: true,
                        holding: true,
                    },
                },
                tasks: { orderBy: { createdAt: "desc" } },
            },
        });

        if (!advertisement) return NextResponse.json({ error: "Not found" }, { status: 404 });
        // Phase 3J Step 2: nested tenant-owned relations are not filtered
        // by the root predicate; refuse to emit a mixed tree.
        assertTenantOwnedTree(advertisement, ctx);
        return NextResponse.json(advertisement);
    } catch (error) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[GET /api/advertisements/[id]]", error);
        return NextResponse.json({ error: "Failed to fetch advertisement" }, { status: 500 });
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
        const parsed = advertisementSchema.parse(body);

        const advertisement = await scoped.advertisement.update({ where: { id }, data: parsed });
        return NextResponse.json(advertisement);
    } catch (error: any) {
        if (error?.name === "ZodError") {
            return NextResponse.json({ error: error.errors }, { status: 400 });
        }
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[PUT /api/advertisements/[id]]", error);
        return NextResponse.json({ error: "Failed to update advertisement" }, { status: 500 });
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
        await scoped.advertisement.delete({ where: { id } });
        return new NextResponse(null, { status: 204 });
    } catch (error) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[DELETE /api/advertisements/[id]]", error);
        return NextResponse.json({ error: "Failed to delete advertisement" }, { status: 500 });
    }
}
