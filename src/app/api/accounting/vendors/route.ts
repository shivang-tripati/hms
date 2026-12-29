import { NextRequest, NextResponse } from "next/server";
import { errorResponse, isTenantAdmin, requireActiveTenant } from "@/lib/tenancy/route";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";
import { tenantDb } from "@/lib/tenancy/repository";
import { vendorSchema } from "@/lib/validations";

export async function GET(request: NextRequest) {
    try {
        const ctx = await requireActiveTenant();
        if (!isTenantAdmin(ctx)) {
            return NextResponse.json({ error: "Forbidden" }, { status: 403 });
        }
        const scoped = tenantDb(ctx);
                const { searchParams } = new URL(request.url);
        const activeOnly = searchParams.get("activeOnly") === "true";
        const all = searchParams.get("all") === "true";

        const where: any = {};
        if (activeOnly) {
            where.isActive = true;
        } else if (!all) {
            // Default behavior if not explicitly asking for all
            where.isActive = true;
        }

        const vendors = await scoped.vendor.findMany({
            where,
            orderBy: { name: "asc" },
            include: {
                city: true,
                ledger: { 
                    include: {
                        _count: {
                            select: { journalLines: true }
                        }
                    }
                },
                contracts: { select: { id: true, contractNumber: true, holdingId: true, status: true } },
                holdings: { select: { id: true, code: true, name: true, assetType: true } },
                _count: { select: { payments: true, holdings: true, contracts: true } },
            },
        });
        // Phase 3J Step 2: nested tenant-owned relations are not filtered
        // by the root predicate; refuse to emit a mixed tree.
        assertTenantOwnedTree(vendors, ctx);
        return NextResponse.json(vendors);
    } catch (error) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[GET /api/accounting/vendors]", error);
        return NextResponse.json({ error: "Failed to fetch vendors" }, { status: 500 });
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
        const parsed = vendorSchema.parse(body);

        // Duplicate Check: PAN
        const existingPan = await scoped.vendor.findFirst({
            where: { panNumber: parsed.panNumber },
        });
        if (existingPan) {
            return NextResponse.json({ error: "Vendor with this PAN already exists" }, { status: 400 });
        }

        // Duplicate Check: GSTIN (if present)
        if (parsed.gstNumber) {
            const existingGst = await scoped.vendor.findFirst({
                where: { gstNumber: parsed.gstNumber },
            });
            if (existingGst) {
                return NextResponse.json({ error: "Vendor with this GSTIN already exists" }, { status: 400 });
            }
        }

        let targetLedgerId = parsed.ledgerId;

        if (!targetLedgerId || targetLedgerId.trim() === "") {
            // Auto-create Ledger under "Sundry Creditors"
            let creditorsGroup = await scoped.ledger.findFirst({
                where: { name: "Sundry Creditors", isGroup: true }
            });
            if (!creditorsGroup) {
                // Fallback: Create the parent group if missing
                creditorsGroup = await scoped.ledger.create({
                    data: {
                        name: "Sundry Creditors",
                        code: "SC-GROUP",
                        type: "LIABILITY",
                        isGroup: true,
                        isPayable: true,
                        // Phase 3U-P7: ledgers.tenantId is NOT NULL.
                        tenantId: ctx.organizationId,
                    }
                });
            }

            const newLedger = await scoped.ledger.create({
                data: {
                    name: `${parsed.name} - A/c`,
                    code: `VND-${Date.now().toString().slice(-4)}`,
                    type: "LIABILITY",
                    tenantId: ctx.organizationId,
                    isGroup: false,
                    isPayable: true,
                    parentId: creditorsGroup.id
                }
            });
            targetLedgerId = newLedger.id;
        }

        const vendor = await scoped.vendor.create({
            data: {
                ...parsed,
                ledgerId: targetLedgerId,
                // Phase 3M: vendors.tenantId is NOT NULL.
                tenantId: ctx.organizationId
            },
            include: { ledger: true },
        });
        return NextResponse.json(vendor, { status: 201 });
    } catch (error: any) {
        if (error?.name === "ZodError") {
            return NextResponse.json({ error: error.errors }, { status: 400 });
        }
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[POST /api/accounting/vendors]", error);
        return NextResponse.json({ error: "Failed to create vendor" }, { status: 500 });
    }
}
