import { NextRequest, NextResponse } from "next/server";
import { errorResponse, isTenantAdmin, requireActiveTenant } from "@/lib/tenancy/route";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";
import { tenantDb } from "@/lib/tenancy/repository";
import { ownershipContractSchema } from "@/lib/validations";

export async function GET() {
    try {
        const ctx = await requireActiveTenant();
        const scoped = tenantDb(ctx);
                const contracts = await scoped.ownershipContract.findMany({
            include: {
                holding: { include: { city: true } },
                vendor: { select: { id: true, name: true, phone: true } },
            },
            orderBy: { createdAt: "desc" },
        });
        // Phase 3J Step 2: nested tenant-owned relations are not filtered
        // by the root predicate; refuse to emit a mixed tree.
        assertTenantOwnedTree(contracts, ctx);
        return NextResponse.json(contracts);
    } catch (error) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[GET /api/contracts]", error);
        return NextResponse.json({ error: "Failed to fetch contracts" }, { status: 500 });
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
        const parsed = ownershipContractSchema.parse(body);
        const holding = await scoped.holding.findUnique({
            where: { id: parsed.holdingId },
            select: { id: true, vendorId: true },
        });
        if (!holding) return NextResponse.json({ error: "Holding not found" }, { status: 404 });
        if (holding.vendorId && holding.vendorId !== parsed.vendorId) {
            // Check if there's an active contract
            const activeContract = await scoped.ownershipContract.findFirst({
                where: { holdingId: parsed.holdingId, status: "ACTIVE" },
            });
            if (activeContract) {
                return NextResponse.json({ error: "Holding is already linked to an active contract with a different vendor" }, { status: 400 });
            }
        }
        if (parsed.status === "ACTIVE") {
            const existingActive = await scoped.ownershipContract.findFirst({
                where: { holdingId: parsed.holdingId, status: "ACTIVE" },
                select: { id: true },
            });
            if (existingActive) {
                return NextResponse.json({ error: "An active contract already exists for this hoarding" }, { status: 409 });
            }
        }
const contract = await scoped.ownershipContract.create({
        data: {
            ...parsed,
            // Phase 3K: ownership_contracts.tenantId is NOT NULL.
            tenantId: ctx.organizationId,
        },
        });

        // Update holding status based on contract type
        await scoped.holding.update({
            where: { id: parsed.holdingId },
            data: { 
                vendorId: parsed.vendorId, 
                assetType: parsed.contractType === "SPACE_RENTING" ? "OWNED" : "RENTED" 
            },
        });
        return NextResponse.json(contract, { status: 201 });
    } catch (error: any) {
        if (error?.name === "ZodError") {
            return NextResponse.json({ error: error.errors }, { status: 400 });
        }
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[POST /api/contracts]", error);
        return NextResponse.json({ error: "Failed to create contract" }, { status: 500 });
    }
}
