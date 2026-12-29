import { NextRequest, NextResponse } from "next/server";
import { errorResponse, isTenantAdmin, requireActiveTenant } from "@/lib/tenancy/route";
import { tenantDb, tenantTransaction } from "@/lib/tenancy/repository";

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const ctx = await requireActiveTenant();
        if (!isTenantAdmin(ctx)) {
            return NextResponse.json({ error: "Forbidden" }, { status: 403 });
        }
        const scoped = tenantDb(ctx);

        const { id } = await params;

        const receipt = await scoped.receipt.findUnique({ where: { id } });
        if (!receipt) return NextResponse.json({ error: "Not found" }, { status: 404 });

        await tenantTransaction(ctx, async (tx) => {
        // Phase 3L: tx is the tenant-scoped transaction client; the raw
        // Prisma client is no longer reachable from here.
            const invoice = await tx.invoice.findFirst({ where: { id: receipt.invoiceId } });
            if (invoice) {
                let newPaidAmount = Number(invoice.paidAmount) - Number(receipt.amount);
                const totalAmount = Number(invoice.totalAmount);

                let newStatus = invoice.status;
                if (newPaidAmount <= 0) {
                    newStatus = "SENT";
                    if (newPaidAmount < 0) newPaidAmount = 0;
                } else if (newPaidAmount < totalAmount) {
                    newStatus = "PARTIALLY_PAID";
                }

                await tx.invoice.update({
                    where: { id: receipt.invoiceId },
                    data: { paidAmount: newPaidAmount, status: newStatus },
                });
            }
            
            const journalEntryId = receipt.journalEntryId;
            await tx.receipt.delete({ where: { id } });
            
            if (journalEntryId) {
                await tx.journalLine.deleteMany({ where: { journalId: journalEntryId } });
                await tx.journalEntry.delete({ where: { id: journalEntryId } });
            }
        });

        return new NextResponse(null, { status: 204 });
    } catch (error) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[DELETE /api/receipts/[id]]", error);
        return NextResponse.json({ error: "Failed to delete receipt" }, { status: 500 });
    }
}
