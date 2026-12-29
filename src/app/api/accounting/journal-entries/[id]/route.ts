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
        const entry = await scoped.journalEntry.findUnique({
            where: { id },
            include: {
                lines: {
                    include: {
                        ledger: { select: { id: true, name: true, code: true, type: true } },
                    },
                },
            },
        });
        if (!entry) return NextResponse.json({ error: "Journal entry not found" }, { status: 404 });
        // Phase 3J Step 2: nested tenant-owned relations are not filtered
        // by the root predicate; refuse to emit a mixed tree.
        assertTenantOwnedTree(entry, ctx);
        return NextResponse.json(entry);
    } catch (error) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[GET /api/accounting/journal-entries/[id]]", error);
        return NextResponse.json({ error: "Failed to fetch journal entry" }, { status: 500 });
    }
}
