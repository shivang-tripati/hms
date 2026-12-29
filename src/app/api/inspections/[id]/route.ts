import { NextRequest, NextResponse } from "next/server";
import { errorResponse, isTenantAdmin, requireActiveTenant } from "@/lib/tenancy/route";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";
import { tenantDb } from "@/lib/tenancy/repository";

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const ctx = await requireActiveTenant();
        const scoped = tenantDb(ctx);
                        const { id } = await params;
        const inspection = await scoped.inspection.findUnique({
            where: { id },
            include: {
                holding: { include: { city: true, holdingType: true } },
                photos: true,
            },
        });
        if (!inspection) return NextResponse.json({ error: "Not found" }, { status: 404 });
        // Phase 3J Step 2: nested tenant-owned relations are not filtered
        // by the root predicate; refuse to emit a mixed tree.
        assertTenantOwnedTree(inspection, ctx);
        return NextResponse.json(inspection);
    } catch (error) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[GET /api/inspections/[id]]", error);
        return NextResponse.json({ error: "Failed to fetch inspection" }, { status: 500 });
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
        await scoped.inspection.delete({ where: { id } });
        return new NextResponse(null, { status: 204 });
    } catch (error) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[DELETE /api/inspections/[id]]", error);
        return NextResponse.json({ error: "Failed to delete inspection" }, { status: 500 });
    }
}
