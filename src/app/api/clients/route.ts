import { NextRequest, NextResponse } from "next/server";
import { requireActiveTenant } from "@/lib/tenancy/route";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";
import { tenantDb, tenantTransaction } from "@/lib/tenancy/repository";
import { assertTenantReferences } from "@/lib/tenancy/relations";
import { clientSchema } from "@/lib/validations";
import { withErrorHandling } from "@/lib/api-wrapper";

export const GET = withErrorHandling(async () => {
    const ctx = await requireActiveTenant();
    const scoped = tenantDb(ctx);
        
    const clients = await scoped.client.findMany({
        orderBy: { createdAt: "desc" },
        include: {
            city: true,
            _count: { select: { bookings: true, invoices: true } },
        },
    });
    // Phase 3J Step 2: nested tenant-owned relations are not filtered
    // by the root predicate; refuse to emit a mixed tree.
    assertTenantOwnedTree(clients, ctx);
    return NextResponse.json(clients);
});

export const POST = withErrorHandling(async (request: NextRequest) => {
    const ctx = await requireActiveTenant();
    const scoped = tenantDb(ctx);
            
    const body = await request.json();
    const parsed = clientSchema.parse(body);

    // 1. Duplicate checks for PAN and GSTIN
    if (parsed.panNumber) {
        const existingPan = await scoped.client.findFirst({
            where: { panNumber: parsed.panNumber },
            select: { id: true }
        });
        if (existingPan) return NextResponse.json({ error: "Client with this PAN already exists" }, { status: 409 });
    }

    if (parsed.gstNumber && parsed.gstNumber.trim() !== "") {
        const existingGst = await scoped.client.findFirst({
            where: { gstNumber: parsed.gstNumber },
            select: { id: true }
        });
        if (existingGst) return NextResponse.json({ error: "Client with this GSTIN already exists" }, { status: 409 });
    }

    // 2. Atomic Transaction: Create Ledger + Create Client
    const client = await tenantTransaction(ctx, async (tx) => {
        // Phase 3D Slice 3: this lookup was UNSCOPED and could adopt another

        // Find or create "Sundry Debtors" group
        let debtorsGroup = await tx.ledger.findFirst({
            where: { name: "Sundry Debtors", isGroup: true }
        });
        
        if (!debtorsGroup) {
            debtorsGroup = await tx.ledger.create({
                data: {
                    name: "Sundry Debtors",
                    code: `SD-GROUP-${ctx.organizationId.slice(0, 6)}`,
                    type: "ASSET",
                    isGroup: true,
                    isReceivable: true,
                    // Phase 3U-P7: ledgers.tenantId is NOT NULL.
                    tenantId: ctx.organizationId,
                }
            });
        }

        // Create personal AR Ledger for the client
        const newLedger = await tx.ledger.create({
            data: {
                name: `${parsed.name} - A/c`,
                code: `CLI-${Date.now().toString().slice(-4)}`,
                type: "ASSET",
                isGroup: false,
                isReceivable: true,
                parentId: debtorsGroup.id,
                // Phase 3U-P7: ledgers.tenantId is NOT NULL.
                tenantId: ctx.organizationId,
            }
        });

        // Create Client and link to Ledger
        return await tx.client.create({
            data: {
                ...parsed,
                ledgerId: newLedger.id,
                // Phase 3U-P4: clients.tenantId is NOT NULL. The scoped
                // transaction client stamps the same value; it is stated
                // explicitly so the create is type- and review-visible.
                tenantId: ctx.organizationId,
            }
        });
    });

    return NextResponse.json(client, { status: 201 });
}, { allowedTenantRoles: ["OWNER", "ADMIN"] });
