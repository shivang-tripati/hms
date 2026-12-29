import { NextRequest, NextResponse } from "next/server";
import { errorResponse, isTenantAdmin, requireActiveTenant } from "@/lib/tenancy/route";
import { tenantDb } from "@/lib/tenancy/repository";

export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const ctx = await requireActiveTenant();
        if (!isTenantAdmin(ctx)) {
            return NextResponse.json({ error: "Forbidden" }, { status: 403 });
        }
        const scoped = tenantDb(ctx);

        const { id } = await params;
        const body = await request.json();
        const { status } = body;

        if (!["ACCEPTED", "REJECTED"].includes(status)) {
            return NextResponse.json({ error: "Invalid status" }, { status: 400 });
        }

        const suggestion = await scoped.locationSuggestion.update({
            where: { id },
            data: { status },
        });

        return NextResponse.json(suggestion);
    } catch (error) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[PUT /api/suggestions/[id]/status]", error);
        return NextResponse.json({ error: "Failed to update suggestion status" }, { status: 500 });
    }
}
