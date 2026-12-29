import { NextRequest, NextResponse } from "next/server";
import { errorResponse, isTenantAdmin, requireActiveTenant } from "@/lib/tenancy/route";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";
import { tenantDb } from "@/lib/tenancy/repository";

export async function GET(
    _request: NextRequest,
    { params }: { params: Promise<{ id: string }> },
) {
    try {
        const ctx = await requireActiveTenant();
        if (!isTenantAdmin(ctx)) {
            return NextResponse.json({ error: "Forbidden" }, { status: 403 });
        }
        const scoped = tenantDb(ctx);
                const { id } = await params;
        const payment = await scoped.payment.findUnique({
            where: { id },
            include: {
                vendor: true,
                cashBankLedger: true,
                journalEntry: {
                    include: {
                        lines: {
                            include: {
                                ledger: { select: { id: true, name: true, code: true } },
                            },
                        },
                    },
                },
            },
        });
        if (!payment) return NextResponse.json({ error: "Payment not found" }, { status: 404 });
        // Phase 3J Step 2: nested tenant-owned relations are not filtered
        // by the root predicate; refuse to emit a mixed tree.
        assertTenantOwnedTree(payment, ctx);
        return NextResponse.json(payment);
    } catch (error) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[GET /api/accounting/payments/[id]]", error);
        return NextResponse.json({ error: "Failed to fetch payment" }, { status: 500 });
    }
}
