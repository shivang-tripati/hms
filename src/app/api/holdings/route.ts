import { NextRequest, NextResponse } from "next/server";
import { requireActiveTenant } from "@/lib/tenancy/route";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";
import { tenantDb, tenantTransaction } from "@/lib/tenancy/repository";
import { assertTenantReferences } from "@/lib/tenancy/relations";
import { holdingSchema } from "@/lib/validations";
import { withErrorHandling } from "@/lib/api-wrapper";
import { HoldingStatus } from "@prisma/client";

export const GET = withErrorHandling(async () => {
    const ctx = await requireActiveTenant();
    const scoped = tenantDb(ctx);
        
    const holdings = await scoped.holding.findMany({
        include: {
            city: true,
            holdingType: true,
            hsnCode: true,
            vendor: { select: { id: true, name: true, phone: true, vendorType: true } },
            inspections: true,
            holdingPhotos: {
                take: 3,
                orderBy: { createdAt: "desc" }
            },
            ownershipContracts: {
                select: {
                    id: true,
                    status: true,
                    startDate: true,
                    endDate: true,
                    rentAmount: true,
                    contractType: true,
                    vendorId: true
                },
                orderBy: { startDate: "desc" }
            },
        } as any,
        orderBy: { createdAt: "desc" },
    });

    const response = holdings.map(h => ({
        ...h,
        images: [
            ...(h as any).legacyImages || [],
            ...((h as any).holdingPhotos || []).map((p: any) => p.url)
        ]
    }));

    // Phase 3J Step 2: nested inspections/photos/contracts must be this tenant's.
    assertTenantOwnedTree(holdings, ctx);
    return NextResponse.json(response);
});

export const POST = withErrorHandling(async (request: NextRequest) => {
    const ctx = await requireActiveTenant();
            
    const body = await request.json();
    const parsed = holdingSchema.parse(body);
    const suggestionId = body.suggestionId as string | undefined;

    const session = (request as any).session; // withErrorHandling provides this

    const { images, ...rest } = parsed;
    const derivedStatus: any = parsed.status === "AVAILABLE" ? "AVAILABLE" : "UNINSTALLED";

    const nextDue = new Date();
    nextDue.setDate(nextDue.getDate() + (parsed.maintenanceCycle || 90));

    const holding = await tenantTransaction(ctx, async (tx) => {
        // Phase 3D Slice 3: the suggestion lookup was UNSCOPED and could
        const newHolding = await tx.holding.create({
            data: {
                ...rest,
                status: derivedStatus,
                nextMaintenanceDue: nextDue,
                // Phase 3Q: holdings.tenantId is NOT NULL. The scoped delegate
                // stamps it; stating it keeps the requirement type-enforced.
                tenantId: ctx.organizationId,
            },
        });

        if (images && images.length > 0) {
            await tx.holdingPhoto.createMany({
                data: images.map((img: any) => ({
                    url: typeof img === "string" ? img : img.url,
                    holdingId: newHolding.id,
                    uploadedByUserName: session.user?.name || "System",
                    uploadedById: session.user?.id || null,
                    latitude: typeof img === "object" ? img.latitude : null,
                    longitude: typeof img === "object" ? img.longitude : null,
                    // Phase 3J: holding_photos.tenantId is NOT NULL, and the
                    // scoped delegate would stamp it anyway — stating it here
                    // makes the requirement explicit and type-enforced.
                    tenantId: ctx.organizationId,
                }))
            });
        }

        if (suggestionId) {
            const existingSuggestion = await tx.locationSuggestion.findUnique({ where: { id: suggestionId } });
            if (!existingSuggestion) throw new Error("Suggestion not found");
            if (existingSuggestion.holdingId) throw new Error("Suggestion already converted");

            await tx.locationSuggestion.update({
                where: { id: suggestionId },
                data: {
                    holdingId: newHolding.id,
                    convertedAt: new Date(),
                }
            });
        }

        return await tx.holding.findUnique({
            where: { id: newHolding.id },
            include: { holdingPhotos: true }
        });
    });

    return NextResponse.json(holding, { status: 201 });
}, { allowedTenantRoles: ["OWNER", "ADMIN"] });
