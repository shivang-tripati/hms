import { NextRequest, NextResponse } from "next/server";
import { errorResponse, isTenantAdmin, requireActiveTenant } from "@/lib/tenancy/route";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";
import { tenantDb } from "@/lib/tenancy/repository";

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const ctx = await requireActiveTenant();
        const scoped = tenantDb(ctx);
                        const { id } = await params;
        const suggestion = await scoped.locationSuggestion.findUnique({
            where: { id },
            include: { 
                city: true, 
                photos: true,
                suggestedBy: { select: { name: true, email: true } }
            }
        });
        if (!suggestion) return NextResponse.json({ error: "Not found" }, { status: 404 });
        // Phase 3J Step 2: nested tenant-owned relations are not filtered
        // by the root predicate; refuse to emit a mixed tree.
        assertTenantOwnedTree(suggestion, ctx);
        return NextResponse.json(suggestion);
    } catch (error) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[GET /api/location-suggestions/[id]]", error);
        return NextResponse.json({ error: "Failed to fetch suggestion" }, { status: 500 });
    }
}

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const ctx = await requireActiveTenant();
        if (!isTenantAdmin(ctx)) {
            return NextResponse.json({ error: "Forbidden" }, { status: 403 });
        }
        const scoped = tenantDb(ctx);

        const { id } = await params;
        const body = await request.json();
        const { status } = body;

        if (!["PENDING", "ACCEPTED", "REJECTED"].includes(status)) {
            return NextResponse.json({ error: "Invalid status" }, { status: 400 });
        }

        const suggestion = await scoped.locationSuggestion.update({
            where: { id },
            data: { status }
        });

        return NextResponse.json(suggestion);
    } catch (error) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[PATCH /api/location-suggestions/[id]]", error);
        return NextResponse.json({ error: "Failed to update suggestion" }, { status: 500 });
    }
}
