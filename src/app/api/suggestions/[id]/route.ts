import { NextRequest, NextResponse } from "next/server";
import { errorResponse, isTenantAdmin, requireActiveTenant } from "@/lib/tenancy/route";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";
import { tenantDb } from "@/lib/tenancy/repository";
import { auth } from "@/auth";
import { locationSuggestionSchema } from "@/lib/validations";

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const ctx = await requireActiveTenant();
        const scoped = tenantDb(ctx);
                        const { id } = await params;
        const suggestion = await scoped.locationSuggestion.findUnique({
            where: { id },
            include: { 
                city: true,
                suggestedBy: { select: { id: true, name: true, email: true } },
                photos: true
            },
        });
        if (!suggestion) return NextResponse.json({ error: "Not found" }, { status: 404 });
        // Phase 3J Step 2: nested tenant-owned relations are not filtered
        // by the root predicate; refuse to emit a mixed tree.
        assertTenantOwnedTree(suggestion, ctx);
        return NextResponse.json(suggestion);
    } catch (error) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[GET /api/suggestions/[id]]", error);
        return NextResponse.json({ error: "Failed to fetch suggestion" }, { status: 500 });
    }
}

export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const ctx = await requireActiveTenant();
        const scoped = tenantDb(ctx);
                        const session = await auth();
        if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

        const { id } = await params;
        const body = await request.json();
        const parsed = locationSuggestionSchema.parse(body);

        const suggestion = await scoped.locationSuggestion.update({
            where: { id },
            data: {
                address: parsed.address,
                cityId: parsed.cityId,
                latitude: parsed.latitude,
                longitude: parsed.longitude,
                status: parsed.status,

                landmark: parsed.landmark,
                description: parsed.description,
                proposedRent: parsed.proposedRent,
                ownerName: parsed.ownerName,
                ownerPhone: parsed.ownerPhone,

                // 🔥 THIS IS THE FIX
                photos: parsed.photos
                    ? {
                        deleteMany: {}, // clear old
                        create: parsed.photos.map((p) => ({
                            url: p.url,
                            uploadedById: session?.user?.id,
                     // Phase 3I: nested photo rows are not auto-stamped by the scoped delegate.
                     tenantId: ctx.organizationId,
                            uploadedByUserName: session?.user?.name,
                        })),
                    }
                    : undefined,
            },
        });

        return NextResponse.json(suggestion);
    } catch (error: any) {
        if (error?.name === "ZodError") {
            return NextResponse.json({ error: error.errors }, { status: 400 });
        }
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[PUT /api/suggestions/[id]]", error);
        return NextResponse.json({ error: "Failed to update suggestion" }, { status: 500 });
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
        await scoped.locationSuggestion.delete({ where: { id } });
        return new NextResponse(null, { status: 204 });
    } catch (error) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[DELETE /api/suggestions/[id]]", error);
        return NextResponse.json({ error: "Failed to delete suggestion" }, { status: 500 });
    }
}
