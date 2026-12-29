import { NextRequest, NextResponse } from "next/server";
import { errorResponse, isTenantAdmin, requireActiveTenant } from "@/lib/tenancy/route";
import { tenantDb } from "@/lib/tenancy/repository";

export async function POST(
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
        });

        if (!entry) return NextResponse.json({ error: "Journal entry not found" }, { status: 404 });
        if (entry.status === "VOID") {
            return NextResponse.json({ error: "Entry is already void" }, { status: 400 });
        }

        const updated = await scoped.journalEntry.update({
            where: { id },
            data: { status: "VOID" },
            include: { lines: { include: { ledger: true } } },
        });

        return NextResponse.json(updated);
    } catch (error) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[POST /api/accounting/journal-entries/[id]/void]", error);
        return NextResponse.json({ error: "Failed to void journal entry" }, { status: 500 });
    }
}
