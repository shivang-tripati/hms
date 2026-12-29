import { NextRequest, NextResponse } from "next/server";
import { errorResponse, isTenantAdmin, requireActiveTenant } from "@/lib/tenancy/route";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";
import { tenantDb } from "@/lib/tenancy/repository";
import { assertTenantReferences } from "@/lib/tenancy/relations";

export async function GET() {
    try {
        const ctx = await requireActiveTenant();
        const scoped = tenantDb(ctx);
                const records = await scoped.maintenanceRecord.findMany({
            include: { holding: { include: { city: true } } },
            orderBy: { performedDate: "desc" },
        });
        // Phase 3J Step 2: nested tenant-owned relations are not filtered
        // by the root predicate; refuse to emit a mixed tree.
        assertTenantOwnedTree(records, ctx);
        return NextResponse.json(records);
    } catch (error) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[GET /api/maintenance]", error);
        return NextResponse.json({ error: "Failed to fetch maintenance records" }, { status: 500 });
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
        if (body.performedDate) body.performedDate = new Date(body.performedDate);

        await assertTenantReferences(ctx, [
            { model: "holding", id: body.holdingId, label: "Holding" },
        ], scoped);

        const record = await scoped.maintenanceRecord.create({ data: body });
        return NextResponse.json(record, { status: 201 });
    } catch (error: any) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[POST /api/maintenance]", error);
        return NextResponse.json({ error: "Failed to create maintenance record" }, { status: 500 });
    }
}
