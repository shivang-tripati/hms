import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { invoiceUpsertPayloadSchema } from "@/lib/validations";
import { createInvoiceJournal } from "@/lib/accounting";
import { buildPersistedLineItems, computeInvoiceHeaderTotals } from "@/lib/invoice-service";
import logger from "@/lib/logger";

import {
    assertBookingsBelongToClient,
    assertBookingsNotAlreadyBilled,
} from "@/app/api/invoices/_invoice-helpers";
import { withErrorHandling } from "@/lib/api-wrapper";
import { requireActiveTenant } from "@/lib/tenancy/route";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";
import { tenantDb, tenantTransaction } from "@/lib/tenancy/repository";
import { assertTenantReferences, invoiceRelations } from "@/lib/tenancy/relations";

export const GET = withErrorHandling(async (request: NextRequest) => {
    // Phase 3B: the list was global, so one tenant could read another's
    // invoices. tenantDb injects the tenant predicate.
        void request;
    const ctx = await requireActiveTenant();
    const scoped = tenantDb(ctx);
    const invoices = await scoped.invoice.findMany({
        orderBy: { invoiceDate: "desc" },
        include: {
            client: true,
            booking: { include: { holding: true } },
            hsnCode: true,
            items: { include: { hsnCode: true } },
            _count: { select: { receipts: true } },
        },
});
// Phase 3D Slice 2: root rows are scoped, but `include` relations are not.
assertTenantOwnedTree(invoices, ctx);
return NextResponse.json(invoices);
}, { allowedTenantRoles: ["OWNER", "ADMIN"] });

export const POST = withErrorHandling(async (request: NextRequest) => {
    const ctx = await requireActiveTenant();
    const session = await auth();
    // Phase 3M: the duplicate-booking guard runs against a tenant-scoped
    // client. It previously received the raw singleton, which made it read
    // every tenant's invoices and leak the matching invoiceNumber in its error.
    const scoped = tenantDb(ctx);
    const userId = (session as any).user?.id;
            const body = await request.json();
        const parsed = invoiceUpsertPayloadSchema.parse(body);
        const { items, ...rest } = parsed;

        // ── Slice 4: every referenced record must belong to this tenant ──────
        await assertTenantReferences(
            ctx,
            invoiceRelations({
                clientId: parsed.clientId,
                bookingId: parsed.bookingId,
                itemBookingIds: items?.map((row) => row.bookingId),
            }),
        );

        const bookingIdsToValidate = [
            parsed.bookingId,
            ...(items?.map((row) => row.bookingId).filter(Boolean) as string[]),
        ];
        await assertBookingsNotAlreadyBilled(scoped, bookingIdsToValidate);

        // ── Slice 3: stamp tenantId on the invoice AND its nested items ─────
        const invoice = await tenantTransaction(ctx, async (tx) => {
// Phase 3L: `tx` is the tenant-scoped transaction client; the raw Prisma
    // client is no longer reachable from here. Nested writes (invoice.items)
    // are enforced centrally by the delegate.
            let inv;
            if (items && items.length > 0) {
                await assertBookingsBelongToClient(tx, parsed.clientId, items);
                const rates = {
                    cgstRate: parsed.cgstRate,
                    sgstRate: parsed.sgstRate,
                    igstRate: parsed.igstRate,
                };
                const persistedLines = buildPersistedLineItems(items, rates);
                const totals = computeInvoiceHeaderTotals(
                    persistedLines.map((l) => l.amount),
                    rates,
                );
                inv = await tx.invoice.create({
                    data: {
                        invoiceNumber: rest.invoiceNumber,
                        invoiceDate: rest.invoiceDate,
                        dueDate: rest.dueDate,
                        cgstRate: rest.cgstRate,
                        sgstRate: rest.sgstRate,
                        igstRate: rest.igstRate,
                        ...totals,
                        paidAmount: rest.paidAmount,
                        status: rest.status,
                        notes: rest.notes,
                        clientId: rest.clientId,
                        bookingId: rest.bookingId,
                        hsnCodeId: rest.hsnCodeId,
                        // Phase 3U-P5: invoices.tenantId is NOT NULL. The
                        // wrapper stamps the invoice; items are nested, so
                        // they are stamped explicitly.
                        tenantId: ctx.organizationId,
                        items: {
                            createMany: {
                                data: persistedLines.map((l) => ({
                                    ...l,
                                    tenantId: ctx.organizationId,
                                })),
                            },
                        },
                    },
                    include: {
                        items: { include: { hsnCode: true } },
                        booking: { include: { holding: true } },
                        client: true,
                        hsnCode: true,
                    },
                });
            } else {
                inv = await tx.invoice.create({
                    data: rest as never,
                    include: {
                        items: { include: { hsnCode: true } },
                        booking: { include: { holding: true } },
                        client: true,
                        hsnCode: true,
                    },
                });
            }

            logger.info("Action Performed: Invoice Created", { 
                userId, 
                invoiceId: inv.id, 
                invoiceNumber: inv.invoiceNumber,
                total: inv.totalAmount,
                clientId: inv.clientId,
                itemsCount: items?.length || 0
            });

            // Auto-create journal entry only when invoice is sent.
            // Phase 3E: the scoped client, not rawTx.
            if (parsed.status === "SENT") {
                await createInvoiceJournal(inv.id, tx, ctx);
            }

            return inv;
        });

        return NextResponse.json(invoice, { status: 201 });
}, { allowedTenantRoles: ["OWNER", "ADMIN"] });
