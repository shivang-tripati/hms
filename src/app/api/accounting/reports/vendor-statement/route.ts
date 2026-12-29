import { NextRequest, NextResponse } from "next/server";
import { errorResponse, isTenantAdmin, requireActiveTenant } from "@/lib/tenancy/route";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";
import { tenantDb } from "@/lib/tenancy/repository";

export async function GET(request: NextRequest) {
    try {
        const ctx = await requireActiveTenant();
        if (!isTenantAdmin(ctx)) {
            return NextResponse.json({ error: "Forbidden" }, { status: 403 });
        }
        const scoped = tenantDb(ctx);
                const { searchParams } = new URL(request.url);
        const vendorId = searchParams.get("vendorId");

        if (!vendorId) {
            return NextResponse.json({ error: "vendorId is required" }, { status: 400 });
        }

        const vendor = await scoped.vendor.findUnique({
            where: { id: vendorId },
            include: { ledger: true, city: true },
        });

        if (!vendor) {
            return NextResponse.json({ error: "Vendor not found" }, { status: 404 });
        }

        const payments = await scoped.payment.findMany({
            where: { vendorId },
            orderBy: { paymentDate: "asc" },
            include: {
                cashBankLedger: { select: { name: true } },
                journalEntry: { select: { entryNumber: true } },
            },
        });

        const totalPaid = payments.reduce(
            (sum: number, p: any) => sum + Number(p.amount),
            0,
        );

    // Phase 3J Step 2: nested vendor/ledger/payment rows must be this tenant's.
    assertTenantOwnedTree({ vendor, payments }, ctx);
        return NextResponse.json({
            vendor,
            payments,
            totalPaid,
        });
    } catch (error) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[GET /api/accounting/reports/vendor-statement]", error);
        return NextResponse.json(
            { error: "Failed to generate vendor statement" },
            { status: 500 },
        );
    }
}
