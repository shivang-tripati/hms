import { NextRequest, NextResponse } from "next/server";
import { errorResponse, requireActiveTenant } from "@/lib/tenancy/route";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";
import { tenantDb } from "@/lib/tenancy/repository";
import { auth } from "@/auth";
import { locationSuggestionSchema } from "@/lib/validations";
import logger from "@/lib/logger";

export async function GET() {
    const ctx = await requireActiveTenant();
    const scoped = tenantDb(ctx);
            
    const session = await auth();
    if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    logger.info("session", session.user);
    try {
        const ctx = await requireActiveTenant();
        const scoped = tenantDb(ctx);
                const suggestions = await scoped.locationSuggestion.findMany({
            include: {
                city: true,
                photos: true,
                suggestedBy: { select: { id: true, name: true, email: true } }
            },
            orderBy: { createdAt: "desc" }
        });

        logger.info("suggestions", suggestions);
        // Phase 3J Step 2: nested tenant-owned relations are not filtered
        // by the root predicate; refuse to emit a mixed tree.
        assertTenantOwnedTree(suggestions, ctx);
        return NextResponse.json(suggestions);
    } catch (error) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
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

        const suggestion = await scoped.locationSuggestion.create({
            data: {
                address: rest.address,
                // Phase 3K: location_suggestions.tenantId is NOT NULL. This create uses
                // nested relation syntax, so it needs the CHECKED input (tenant, not tenantId).
                tenant: { connect: { id: ctx.organizationId } },
                latitude: rest.latitude,
                longitude: rest.longitude,
                landmark: rest.landmark,
                description: rest.description,
                proposedRent: rest.proposedRent,
                ownerName: rest.ownerName,
                ownerPhone: rest.ownerPhone,
                status: rest.status,
                city: {
                    connect: { id: cityId }
                },
                suggestedBy: {
                    connect: { id: session.user.id }
                },
                suggestedByName: session.user.name,

                photos: {
                    create: (photos || []).map((p: any) => {
                        const isObj = typeof p === "object" && p !== null;
                        return {
                            url: isObj ? p.url : p,
                            uploadedByUserName: session.user.name,
                            uploadedById: session.user.id,
                            latitude: (isObj ? p.latitude : null) ?? rest.latitude,
                            longitude: (isObj ? p.longitude : null) ?? rest.longitude,
                            // Phase 3I: nested writes are NOT auto-stamped by
                            // the scoped delegate, so photo rows were created
                            // with a NULL tenantId.
                            tenantId: ctx.organizationId,
                        };
                    })
                }
            },
            include: {
                photos: true,
                suggestedBy: true
            }
        });

        return NextResponse.json(suggestion, { status: 201 });
    } catch (error: any) {
        if (error?.name === "ZodError") {
            return NextResponse.json({ error: error.errors }, { status: 400 });
        }
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[POST /api/location-suggestions]", error);
        return NextResponse.json({ error: "Failed to create suggestion" }, { status: 500 });
    }
}
