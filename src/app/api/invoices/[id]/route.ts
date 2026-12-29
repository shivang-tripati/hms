import { NextRequest, NextResponse } from "next/server";
import { invoiceUpsertPayloadSchema } from "@/lib/validations";
import { buildPersistedLineItems, computeInvoiceHeaderTotals } from "@/lib/invoice-service";
import { createInvoiceJournal } from "@/lib/accounting";
import {
    assertBookingsBelongToClient,
    assertBookingsNotAlreadyBilled,
} from "@/app/api/invoices/_invoice-helpers";
import { withErrorHandling } from "@/lib/api-wrapper";
import { requireActiveTenant } from "@/lib/tenancy/route";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";
import { tenantDb, tenantTransaction } from "@/lib/tenancy/repository";
import { assertTenantReferences, invoiceRelations } from "@/lib/tenancy/relations";

export const GET = withErrorHandling(async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
    const ctx = await requireActiveTenant();
    const { id } = await params;
        // Phase 3B: tenant-scoped read; a foreign id returns null -> 404.
    const invoice = await tenantDb(ctx).invoice.findUnique({
        where: { id },
        include: {
            client: true,
            booking: { include: { holding: { include: { city: true } } } },
            hsnCode: true,
            items: { include: { hsnCode: true } },
            receipts: { orderBy: { receiptDate: "desc" } },
        },
    });
    if (!invoice) return NextResponse.json({ error: "Not found" }, { status: 404 });
    // Phase 3D Slice 2: the root is tenant-scoped, but Prisma does NOT filter
    // `include` relations. Verify every nested row before returning.
    assertTenantOwnedTree(invoice, ctx);
    return NextResponse.json(invoice);
}, { allowedTenantRoles: ["OWNER", "ADMIN"] });

export const PUT = withErrorHandling(async (request: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params;
    const ctx = await requireActiveTenant();
    const scoped = tenantDb(ctx);
            const body = await request.json();
    const parsed = invoiceUpsertPayloadSchema.parse(body);
    const { items, ...rest } = parsed;
    const itemsProvided = Object.prototype.hasOwnProperty.call(body as object, "items");

    // Phase 3B: ownership is verified through the tenant-scoped client, so an
    // id belonging to another tenant is simply "Not found".
    const existingInvoice = await scoped.invoice.findUnique({
        where: { id },
        select: { status: true, journalEntryId: true },
    });

    if (!existingInvoice) {
        return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    if (existingInvoice.status === "SENT") {
        return NextResponse.json(
            { error: "Sent invoices are locked and cannot be edited" },
            { status: 400 },
        );
    }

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
    await assertBookingsNotAlreadyBilled(scoped, bookingIdsToValidate, id);

    const invoice = await tenantTransaction(ctx, async (tx) => {
        // Phase 3L: tx is the tenant-scoped transaction client; the raw
        // Prisma client is no longer reachable from here.
        let updatedInvoice;
        
        if (itemsProvided && items && items.length > 0) {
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
            
            await tx.invoiceItem.deleteMany({ where: { invoiceId: id } });
            updatedInvoice = await tx.invoice.update({
                where: { id },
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
                    // Nested write: stamp tenantId per line (the wrapper
                    // only forces it on the root data).
                    items: {
                        createMany: {
                            data: persistedLines.map((l) => ({ ...l, tenantId: ctx.organizationId })),
                        },
                    },
                },
                include: {
                    items: { include: { hsnCode: true } },
                    booking: { include: { holding: true } },
                    client: true,
                    hsnCode: true,
                    receipts: { orderBy: { receiptDate: "desc" } },
                },
            });
        } else if (itemsProvided && (!items || items.length === 0)) {
            await tx.invoiceItem.deleteMany({ where: { invoiceId: id } });
            updatedInvoice = await tx.invoice.update({
                where: { id },
                data: rest,
                include: {
                    items: { include: { hsnCode: true } },
                    booking: { include: { holding: true } },
                    client: true,
                    hsnCode: true,
                    receipts: { orderBy: { receiptDate: "desc" } },
                },
            });
        } else {
            updatedInvoice = await tx.invoice.update({
                where: { id },
                data: rest,
                include: {
                    items: { include: { hsnCode: true } },
                    booking: { include: { holding: true } },
                    client: true,
                    hsnCode: true,
                    receipts: { orderBy: { receiptDate: "desc" } },
                },
            });
        }

        // Atomic Journal Creation
        if (parsed.status === "SENT" && !existingInvoice.journalEntryId) {
            await createInvoiceJournal(id, tx, ctx);
        }

        return updatedInvoice;
    });

    return NextResponse.json(invoice);
}, { allowedTenantRoles: ["OWNER", "ADMIN"] });

export const DELETE = withErrorHandling(async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
    const ctx = await requireActiveTenant();
    const { id } = await params;
        // Phase 3B: ownership verified through the tenant-scoped client.
    const invoice = await tenantDb(ctx).invoice.findUnique({
        where: { id },
        select: {
            id: true,
            journalEntryId: true,
            receipts: { select: { id: true, journalEntryId: true } },
        },
    });
    if (!invoice) return NextResponse.json({ error: "Not found" }, { status: 404 });

    await tenantTransaction(ctx, async (tx) => {
        // Phase 3L: tx is the tenant-scoped transaction client; the raw
        // Prisma client is no longer reachable from here.
        const receiptJournalIds = invoice.receipts
            .map((r) => r.journalEntryId)
            .filter((v): v is string => Boolean(v));

        if (invoice.receipts.length > 0) {
            await tx.receipt.deleteMany({
                where: { id: { in: invoice.receipts.map((r) => r.id) } },
            });
        }

        if (receiptJournalIds.length > 0) {
            await tx.journalLine.deleteMany({ where: { journalId: { in: receiptJournalIds } } });
            await tx.journalEntry.deleteMany({ where: { id: { in: receiptJournalIds } } });
        }

        if (invoice.journalEntryId) {
            await tx.journalLine.deleteMany({ where: { journalId: invoice.journalEntryId } });
            await tx.journalEntry.delete({ where: { id: invoice.journalEntryId } });
        }

        await tx.invoice.delete({ where: { id } });
    });
    return new NextResponse(null, { status: 204 });
}, { allowedTenantRoles: ["OWNER", "ADMIN"] });
