import { NextResponse } from "next/server";
import { errorResponse, isTenantAdmin, requireActiveTenant } from "@/lib/tenancy/route";
import { tenantDb } from "@/lib/tenancy/repository";

export async function GET() {
    try {
        const ctx = await requireActiveTenant();
        if (!isTenantAdmin(ctx)) {
            return NextResponse.json({ error: "Forbidden" }, { status: 403 });
        }
        const scoped = tenantDb(ctx);
        const invoices = await scoped.invoice.findMany({
            select: { totalAmount: true, paidAmount: true, status: true },
        });

        const totalBilled = invoices.reduce((sum: number, inv: any) => sum + Number(inv.totalAmount), 0);
        const totalCollected = invoices.reduce((sum: number, inv: any) => sum + Number(inv.paidAmount), 0);
        const outstanding = totalBilled - totalCollected;
        const overdueCount = invoices.filter((inv: any) => inv.status === "OVERDUE").length;

        return NextResponse.json({ totalBilled, totalCollected, outstanding, overdueCount });
    } catch (error) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[GET /api/billing/stats]", error);
        return NextResponse.json({ error: "Failed to fetch billing stats" }, { status: 500 });
    }
}
