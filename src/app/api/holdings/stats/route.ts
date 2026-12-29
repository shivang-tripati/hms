import { NextResponse } from "next/server";
import { errorResponse, requireActiveTenant } from "@/lib/tenancy/route";
import { tenantDb } from "@/lib/tenancy/repository";
import { assertTenantReferences } from "@/lib/tenancy/relations";

export async function GET() {
    try {
        const ctx = await requireActiveTenant();
        const scoped = tenantDb(ctx);
                const [total, available, booked, maintenance] = await Promise.all([
            scoped.holding.count(),
            scoped.holding.count({ where: { status: "AVAILABLE" } }),
            scoped.holding.count({ where: { status: "BOOKED" } }),
            scoped.holding.count({ where: { status: "UNDER_MAINTENANCE" } }),
        ]);
        return NextResponse.json({ total, available, booked, maintenance });
    } catch (error) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[GET /api/holdings/stats]", error);
        return NextResponse.json({ error: "Failed to fetch holding stats" }, { status: 500 });
    }
}
