import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { isTenantAdmin, requireActiveTenant, RouteTenantError } from "@/lib/tenancy/route";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";
import { tenantDb, TenantScopeError } from "@/lib/tenancy/repository";
import { assertValidLedgerParent } from "@/lib/tenancy/ledger-hierarchy";
import { ledgerSchema } from "@/lib/validations";

export async function GET(request: NextRequest) {
    try {
        const ctx = await requireActiveTenant();
        if (!isTenantAdmin(ctx)) {
            return NextResponse.json({ error: "Forbidden" }, { status: 403 });
        }
        const scoped = tenantDb(ctx);
                const { searchParams } = new URL(request.url);
        const status = searchParams.get("status"); // "all" = include inactive

        const where = status === "all" ? {} : { isActive: true };

        const ledgers = await scoped.ledger.findMany({
            where,
            orderBy: { name: "asc" },
            include: {
                parent: { select: { id: true, name: true, code: true, isActive: true, tenantId: true } },
                children: { select: { id: true, name: true, code: true, type: true, isGroup: true, isActive: true, tenantId: true } },
                clients: { select: { phone: true, tenantId: true } },
                vendors: { select: { phone: true, tenantId: true } },
                _count: { select: { journalLines: true, children: true } },
            },
        });
        // Phase 3J Step 2: nested tenant-owned relations are not filtered
        // by the root predicate; refuse to emit a mixed tree.
        assertTenantOwnedTree(ledgers, ctx);
        return NextResponse.json(ledgers);
    } catch (error) {
        if (error instanceof RouteTenantError) {
            return NextResponse.json({ error: error.message }, { status: error.status });
        }
        console.error("[GET /api/accounting/ledgers]", error);
        return NextResponse.json({ error: "Failed to fetch ledgers" }, { status: 500 });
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
        const parsed = ledgerSchema.parse(body);

        // Phase 3U-P10: never attach a ledger to another tenant's parent.
        await assertValidLedgerParent(scoped, null, parsed.parentId);

        // Phase 3U-P7: ledgers.tenantId is NOT NULL; stamp the verified context.
        const ledger = await scoped.ledger.create({
            data: { ...parsed, tenantId: ctx.organizationId },
        });
        return NextResponse.json(ledger, { status: 201 });
    } catch (error) {
        if (error instanceof RouteTenantError) {
            return NextResponse.json({ error: error.message }, { status: error.status });
        }
        if (error instanceof TenantScopeError) {
            return NextResponse.json({ error: "Parent ledger not found" }, { status: 404 });
        }
        if (error instanceof z.ZodError) {
            return NextResponse.json({ error: error.issues }, { status: 400 });
        }
        if (error instanceof Error && error.message.includes("Unique constraint")) {
            return NextResponse.json({ error: "A ledger with this name or code already exists" }, { status: 409 });
        }
        console.error("[POST /api/accounting/ledgers]", error);
        return NextResponse.json({ error: "Failed to create ledger" }, { status: 500 });
    }
}
