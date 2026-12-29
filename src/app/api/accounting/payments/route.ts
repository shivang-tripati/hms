import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { paymentSchema } from "@/lib/validations";
import { createPaymentJournal } from "@/lib/accounting";
import logger from "@/lib/logger";
import { withErrorHandling } from "@/lib/api-wrapper";
import { requireActiveTenant } from "@/lib/tenancy/route";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";
import { tenantDb, tenantTransaction } from "@/lib/tenancy/repository";
import { assertTenantReferences, paymentRelations } from "@/lib/tenancy/relations";


export const GET = withErrorHandling(async () => {
    // Phase 3B: tenant-scoped list.
        const ctx = await requireActiveTenant();
        const payments = await tenantDb(ctx).payment.findMany({
        orderBy: { paymentDate: "desc" },
        include: {
            vendor: { select: { id: true, name: true } },
            cashBankLedger: { select: { id: true, name: true } },
            liabilityLedger: { select: { id: true, name: true } },
            journalEntry: { select: { id: true, entryNumber: true, status: true } },
        },
    });
    // Phase 3J Step 2: nested tenant-owned relations are not filtered
    // by the root predicate; refuse to emit a mixed tree.
    assertTenantOwnedTree(payments, ctx);
    return NextResponse.json(payments);
}, { allowedTenantRoles: ["OWNER", "ADMIN"] });

export const POST = withErrorHandling(async (request: NextRequest) => {
    const ctx = await requireActiveTenant();
    const session = await auth();
    const userId = (session as any).user?.id;
        const body = await request.json();
    const parsed = paymentSchema.parse(body);

        // ── Slice 4: vendor and ledgers must belong to this tenant ───────────
        await assertTenantReferences(ctx, paymentRelations({
            vendorId: parsed.vendorId,
            cashBankLedgerId: parsed.cashBankLedgerId,
            liabilityLedgerId: parsed.liabilityLedgerId,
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

        const payment = await tenantTransaction(ctx, async (tx) => {
        // Phase 3L: tx is the tenant-scoped transaction client; the raw
        // Prisma client is no longer reachable from here.
            const newPayment = await tx.payment.create({
                data: parsed as never,
                include: {
                    vendor: true,
                    cashBankLedger: true,
                },
            });

            // Auto-create journal entry and ensure it's part of transaction
            await createPaymentJournal(newPayment.id, tx, ctx);
            
            logger.info("Action Performed: Payment Created", { 
                userId,
                paymentId: newPayment.id, 
                paymentNumber: newPayment.paymentNumber,
                amount: parsed.amount,
                vendorId: parsed.vendorId,
                paymentType: parsed.paymentType
            });

            return newPayment;
        });

    return NextResponse.json(payment, { status: 201 });
}, { allowedTenantRoles: ["OWNER", "ADMIN"] });
