import { NextRequest, NextResponse } from "next/server";
import { errorResponse, isTenantAdmin, requireActiveTenant } from "@/lib/tenancy/route";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";
import { tenantDb } from "@/lib/tenancy/repository";
import { assertTenantReferences } from "@/lib/tenancy/relations";

export async function GET() {
    try {
        const ctx = await requireActiveTenant();
        const scoped = tenantDb(ctx);
                const inspections = await scoped.inspection.findMany({
            include: {
                holding: { include: { city: true } },
                photos: true,
            },
            orderBy: { inspectionDate: "desc" },
        });
        // Phase 3J Step 2: nested tenant-owned relations are not filtered
        // by the root predicate; refuse to emit a mixed tree.
        assertTenantOwnedTree(inspections, ctx);
        return NextResponse.json(inspections);
    } catch (error) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[GET /api/inspections]", error);
        return NextResponse.json({ error: "Failed to fetch inspections" }, { status: 500 });
    }
}

export async function POST(request: NextRequest) {
    try {
        const ctx = await requireActiveTenant();
        if (!isTenantAdmin(ctx)) {
            return NextResponse.json({ error: "Forbidden" }, { status: 403 });
        }
        const scoped = tenantDb(ctx);

        const body = await request.json();
        if (!body?.holdingId) {
            return NextResponse.json({ error: "holdingId is required" }, { status: 400 });
        }
        // Parse date field
        if (body.inspectionDate) body.inspectionDate = new Date(body.inspectionDate);

        await assertTenantReferences(ctx, [
            { model: "holding", id: body.holdingId, label: "Holding" },
        ], scoped);

        const inspection = await scoped.inspection.create({ data: body });
        return NextResponse.json(inspection, { status: 201 });
    } catch (error: any) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[POST /api/inspections]", error);
        return NextResponse.json({ error: "Failed to create inspection" }, { status: 500 });
    }
}
