import { NextRequest, NextResponse } from "next/server";
import { errorResponse, requireActiveTenant } from "@/lib/tenancy/route";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";
import { tenantDb } from "@/lib/tenancy/repository";
import { auth } from "@/auth";
import { locationSuggestionSchema } from "@/lib/validations";

export async function GET(request: NextRequest) {
    try {
        const ctx = await requireActiveTenant();
        const scoped = tenantDb(ctx);
                        const { searchParams } = new URL(request.url);
        const available = searchParams.get("available") === "true";

        const suggestions = await scoped.locationSuggestion.findMany({
            where: available ? { holdingId: null } : {},
            orderBy: { createdAt: "desc" },
            include: {
                city: true,
                suggestedBy: { select: { id: true, name: true, email: true } },
                photos: true
            },
        });
        // Phase 3J Step 2: nested tenant-owned relations are not filtered
        // by the root predicate; refuse to emit a mixed tree.
        assertTenantOwnedTree(suggestions, ctx);
        return NextResponse.json(suggestions);
    } catch (error) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[GET /api/suggestions]", error);
        return NextResponse.json({ error: "Failed to fetch suggestions" }, { status: 500 });
    }
}

export async function POST(request: NextRequest) {
    try {
        const ctx = await requireActiveTenant();
        const scoped = tenantDb(ctx);
                        const session = await auth();
        if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

        const body = await request.json();
        const parsed = locationSuggestionSchema.parse(body);

        const { photos, cityId, ...rest } = parsed;

        const suggestionPhotosData = (photos || []).map((img: any) => {
            const isObj = typeof img === "object" && img !== null;
            return {
                url: isObj ? img.url : img,
                latitude: (isObj ? img.latitude : null) ?? rest.latitude,
                longitude: (isObj ? img.longitude : null) ?? rest.longitude,
                uploadedByUserName: session?.user?.name || "System",
                uploadedById: session?.user?.id || null,
                // Phase 3I: nested photo rows are not auto-stamped by the
                // scoped delegate, so they were created with a NULL tenantId.
                tenantId: ctx.organizationId,
            };
        });

const suggestion = await scoped.locationSuggestion.create({
        data: {
            ...rest,
            // Phase 3K: location_suggestions.tenantId is NOT NULL. This create uses
            // nested relation syntax, so it needs the CHECKED input.
            tenant: { connect: { id: ctx.organizationId } },
            city: {
                connect: { id: cityId }
            },
                suggestedBy: {
                    connect: { id: session.user.id }
                },
                suggestedByName: session.user.name,
                photos: {
                    create: suggestionPhotosData
                },
            },
            include: {
                photos: true,
                suggestedBy: { select: { id: true, name: true, email: true } }
            }
        });

        return NextResponse.json(suggestion, { status: 201 });
    } catch (error: any) {
        if (error?.name === "ZodError") {
            return NextResponse.json({ error: error.errors }, { status: 400 });
        }
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[POST /api/suggestions]", error);
        return NextResponse.json({ error: "Failed to create suggestion" }, { status: 500 });
    }
}
