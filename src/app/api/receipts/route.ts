import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { receiptSchema } from "@/lib/validations";
import { createReceiptJournal } from "@/lib/accounting";
import logger from "@/lib/logger";
import { withErrorHandling } from "@/lib/api-wrapper";
import { requireActiveTenant } from "@/lib/tenancy/route";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";
import { tenantDb, tenantTransaction } from "@/lib/tenancy/repository";
import { assertTenantReferences, receiptRelations } from "@/lib/tenancy/relations";

export const GET = withErrorHandling(async () => {
    // Phase 3B: tenant-scoped list.
        const ctx = await requireActiveTenant();
        const scoped = tenantDb(ctx);
        const receipts = await scoped.receipt.findMany({
        orderBy: { receiptDate: "desc" },
        include: {
            client: true,
            invoice: true,
            cashBankLedger: { select: { id: true, name: true } },
            journalEntry: { select: { id: true, entryNumber: true, status: true } },
        },
    });
    // Phase 3D Slice 2: verify nested client/invoice rows before returning.
    assertTenantOwnedTree(receipts, ctx);
    return NextResponse.json(receipts);
}, { allowedTenantRoles: ["OWNER", "ADMIN"] });

export const POST = withErrorHandling(async (request: NextRequest) => {
    const ctx = await requireActiveTenant();
    const session = await auth();
    const userId = (session as any).user?.id;
        const body = await request.json();
    const parsed = receiptSchema.parse(body);

        // ── Slice 4: client, invoice and ledger must all be in this tenant ──
        await assertTenantReferences(ctx, receiptRelations({
            clientId: parsed.clientId,
            invoiceId: parsed.invoiceId,
            cashBankLedgerId: parsed.cashBankLedgerId,
        }));

        // Validate that the selected ledger is a cash or bank ledger
        const cashBankLedger = await tenantDb(ctx).ledger.findUnique({
            where: { id: parsed.cashBankLedgerId },
        });

        if (!cashBankLedger) {
            return NextResponse.json({ error: "Cash/Bank ledger not found" }, { status: 400 });
        }

        if (!cashBankLedger.isCash && !cashBankLedger.isBank) {
            return NextResponse.json(
                { error: "Selected ledger must be a Cash or Bank account" },
                { status: 400 },
            );
        }

        const receipt = await tenantTransaction(ctx, async (tx) => {
// Phase 3L: `tx` is the tenant-scoped transaction client; the raw Prisma
    // client is no longer reachable from here.

            // 1. Create Receipt (tenantId stamped by the wrapper)
            const newReceipt = await tx.receipt.create({
                data: parsed as never,
            });

            // 2. Update Invoice Paid Amount & Status (tenant-scoped)
            const invoice = await tx.invoice.findFirst({
                where: { id: parsed.invoiceId },
            });
            if (!invoice) throw new Error("Invoice not found");

            const newPaidAmount = Number(invoice.paidAmount) + parsed.amount;
            const totalAmount = Number(invoice.totalAmount);

            let newStatus = invoice.status;
            if (newPaidAmount >= totalAmount) {
                newStatus = "PAID";
            } else if (newPaidAmount > 0) {
                newStatus = "PARTIALLY_PAID";
            }

            await tx.invoice.update({
                where: { id: parsed.invoiceId },
                data: {
                    paidAmount: newPaidAmount,
                    status: newStatus,
                },
            });

            logger.info("Action Performed: Receipt Created", { 
                userId,
                receiptId: newReceipt.id, 
                receiptNumber: newReceipt.receiptNumber,
                amount: parsed.amount,
                invoiceId: parsed.invoiceId,
                invoiceStatusBefore: invoice.status,
                invoiceStatusAfter: newStatus
            });

            // Auto-create journal entry (mandatory for receipts)
            await createReceiptJournal(newReceipt.id, tx, ctx);

            return newReceipt;
        });

    return NextResponse.json(receipt, { status: 201 });
}, { allowedTenantRoles: ["OWNER", "ADMIN"] });
