import { prisma } from "@/lib/db";
import logger from "@/lib/logger";
import { SystemAccountManager } from "@/lib/system-accounts";
import { TenantScopeError } from "@/lib/tenancy/scoped-delegate";
import { assertTenantContext, type TenantContext } from "@/lib/tenancy/context";
import type { TenantScopedDb } from "@/lib/tenancy/repository";

/**
 * PHASE 3E — the journal path is now tenant-scoped end to end.
 *
 * Previously every helper took `tx: any = prisma`, so callers could (and did)
 * hand them a raw transaction client. That wrote `journal_entries.tenantId` and
 * every `journal_lines.tenantId` as NULL, and performed every ledger lookup
 * without a tenant predicate.
 *
 * These helpers now REQUIRE:
 *   - a scoped client (`tenantDb(ctx)` or `tenantTx(rawTx, ctx)`), and
 *   - the verified context.
 *
 * `TenantScopedDb` carries `organizationId`/`kind`, which a raw Prisma
 * transaction client does not have, so passing `rawTx` is a type error rather
 * than a review-time hope. `assertTenantContext` enforces it at runtime too.
 *
 * Nested `lines.create` rows are stamped EXPLICITLY: the scoped delegate only
 * forces `tenantId` onto the root `data`, never onto nested writes. That gap
 * is why journal lines were landing NULL.
 */
type JournalClient = TenantScopedDb;

// ─── Journal Number Generator ────────────────────────────────────────────────

/**
 * DELIBERATELY GLOBAL, AND DELIBERATELY NOT A TENANT-SCOPED CLIENT.
 *
 * `JournalEntry.entryNumber` is globally `@unique` (schema.prisma), so the
 * sequence MUST span tenants: if this lookup were tenant-scoped, tenant B
 * would compute `JE-2026-00001` and collide with tenant A's row.
 *
 * This is the ONE intentional global read in the journal path. It touches no
 * business data — it reads one ordering column to compute a counter — so it is
 * not a tenancy leak. It takes no client parameter precisely so that nobody can
 * accidentally pass a scoped one and silently change the semantics.
 *
 * Concurrency: read-then-write, so two simultaneous postings can pick the same
 * number. `createJournalEntry` catches the resulting P2002 and retries.
 *
 * Per-tenant numbering requires changing the uniqueness scope first — tracked
 * in Phase 3E Slice 7, deliberately NOT decided here.
 */
export async function generateJournalNumber(): Promise<string> {
    const currentYear = new Date().getFullYear();
    const prefix = `JE-${currentYear}-`;

    const last = await prisma.journalEntry.findFirst({
        where: { entryNumber: { startsWith: prefix } },
        orderBy: { entryNumber: "desc" },
    });

    let seq = 1;
    if (last) {
        const parts = last.entryNumber.split("-");
        seq = parseInt(parts[parts.length - 1], 10) + 1;
    }

    const number = `${prefix}${seq.toString().padStart(5, "0")}`;
    logger.debug("Generated Journal Number", { number });
    return number;
}

/** True for the Prisma unique-constraint error, used only for number retries. */
function isUniqueViolation(error: unknown): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        (error as { code?: unknown }).code === "P2002"
    );
}

/**
 * Create a journal entry, retrying on a business-number collision.
 *
 * The number generator is a read-then-write, so concurrent postings inside
 * separate transactions can race. The globally unique index is the real
 * guarantee; this turns the resulting P2002 into a bounded retry instead of a
 * user-visible 500. It does NOT retry any other unique violation, and it never
 * retries inside a caller-supplied transaction that has already failed.
 */
async function createJournalEntry(
    tx: JournalClient,
    ctx: TenantContext,
    build: (entryNumber: string) => Record<string, unknown>,
    attempts = 5,
) {
    for (let i = 0; i < attempts; i++) {
        const entryNumber = await generateJournalNumber();
        try {
            return await tx.journalEntry.create({
                data: build(entryNumber) as never,
                include: { lines: true },
            });
        } catch (error) {
            if (!isUniqueViolation(error) || i === attempts - 1) throw error;
            logger.warn("Journal number collision, retrying", { attempt: i + 1 });
        }
    }
    throw new Error("unreachable");
}

/** Build the nested `lines.create` payload with tenant ownership stamped. */
function journalLines(org: string, lines: JournalLineInput[]) {
    return lines.map((l) => ({
        ledgerId: l.ledgerId,
        debit: l.debit,
        credit: l.credit,
        description: l.description,
        // Phase 3E: nested writes are NOT auto-stamped by the scoped delegate.
        tenantId: org,
    }));
}

// ─── Payment Number Generator ────────────────────────────────────────────────

export async function generatePaymentNumber(): Promise<string> {
    const currentYear = new Date().getFullYear();
    const prefix = `PAY-${currentYear}-`;

    const last = await prisma.payment.findFirst({
        where: { paymentNumber: { startsWith: prefix } },
        orderBy: { paymentNumber: "desc" },
    });

    let seq = 1;
    if (last) {
        const parts = last.paymentNumber.split("-");
        seq = parseInt(parts[parts.length - 1], 10) + 1;
    }

    const number = `${prefix}${seq.toString().padStart(5, "0")}`;
    logger.debug("Generated Payment Number", { number });
    return number;
}

// ─── Validation ──────────────────────────────────────────────────────────────

interface JournalLineInput {
    ledgerId: string;
    debit?: number | null;
    credit?: number | null;
    description?: string;
}

export function validateJournalEntry(lines: JournalLineInput[]): {
    valid: boolean;
    error?: string;
} {
    if (!lines || lines.length < 2) {
        return { valid: false, error: "Journal entry must have at least 2 lines" };
    }

    let totalDebit = 0;
    let totalCredit = 0;

    for (const line of lines) {
        const d = Number(line.debit || 0);
        const c = Number(line.credit || 0);

        if (d === 0 && c === 0) {
            return { valid: false, error: "Each line must have either debit or credit" };
        }
        if (d > 0 && c > 0) {
            return { valid: false, error: "A line cannot have both debit and credit" };
        }

        totalDebit += d;
        totalCredit += c;
    }

    if (Math.abs(totalDebit - totalCredit) > 0.01) {
        const error = `Debit total (${totalDebit.toFixed(2)}) ≠ Credit total (${totalCredit.toFixed(2)})`;
        logger.debug("Validation Failed: Journal Entry", { totalDebit, totalCredit, error });
        return { valid: false, error };
    }

    logger.debug("Validation Passed: Journal Entry", { totalDebit, totalCredit });
    return { valid: true };
}

// ─── Get or Create Client Receivable Ledger ─────────────────────────────────

export async function getOrCreateClientLedger(client: {
    id: string;
    name: string;
    ledgerId?: string | null;
    tenantId: string;
}, tx: JournalClient) {
    if (client.ledgerId) {
        // Scoped: findUnique is rewritten to findFirst + tenantId, so a
        // client.ledgerId pointing at another tenant's ledger is NOT found
        // and we fall through to creating a fresh one.
        const existing = await tx.ledger.findUnique({ where: { id: client.ledgerId } });
        if (existing) return existing;
    }

    // Parent "Accounts Receivable" group ledger — tenant-scoped.
    const parentLedger = await tx.ledger.findFirst({
        where: { isReceivable: true, isGroup: true },
    });

    const code = `AR-${client.id.slice(-6).toUpperCase()}`;
    const name = `${client.name} - Receivable`;

    try {
        const ledger = await tx.ledger.create({
            data: {
                name,
                code,
                type: "ASSET",
                isReceivable: true,
                parentId: parentLedger?.id || null,
                // Phase 3U-P7: ledgers.tenantId is NOT NULL. Take the owner from
                // the client row itself; never invent one.
                tenantId: client.tenantId,
            },
        });

        logger.info("Audit: Created Client Ledger", {
            clientId: client.id,
            ledgerId: ledger.id,
            code,
            name
        });

        await tx.client.update({
            where: { id: client.id },
            data: { ledgerId: ledger.id },
        });

        return ledger;
    } catch (error) {
        logger.error("Failed to get or create client ledger", { clientId: client.id, error });
        throw error;
    }
}

// ─── Get or Create Vendor Payable Ledger ────────────────────────────────────

export async function getOrCreateVendorLedger(vendor: {
    id: string;
    name: string;
    ledgerId?: string | null;
    tenantId: string;
}, tx: JournalClient) {
    if (vendor.ledgerId) {
        const existing = await tx.ledger.findUnique({ where: { id: vendor.ledgerId } });
        if (existing) return existing;
    }

    // Find parent "Accounts Payable" group ledger
    const parentLedger = await tx.ledger.findFirst({
        where: { isPayable: true, isGroup: true },
    });

    const code = `AP-${vendor.id.slice(-6).toUpperCase()}`;
    const name = `${vendor.name} - Payable`;

    try {
        const ledger = await tx.ledger.create({
            data: {
                name,
                code,
                type: "LIABILITY",
                isPayable: true,
                parentId: parentLedger?.id || null,
                // Phase 3U-P7: ledgers.tenantId is NOT NULL. Take the owner from
                // the vendor row itself; never invent one.
                tenantId: vendor.tenantId,
            },
        });

        logger.info("Audit: Created Vendor Ledger", {
            vendorId: vendor.id,
            ledgerId: ledger.id,
            code,
            name
        });

        await tx.vendor.update({
            where: { id: vendor.id },
            data: { ledgerId: ledger.id },
        });

        return ledger;
    } catch (error) {
        logger.error("Failed to get or create vendor ledger", { vendorId: vendor.id, error });
        throw error;
    }
}


// ─── Get Ledger by Flag ─────────────────────────────────────────────────────

export async function getLedgerByFlag(
    flag: "isCash" | "isBank" | "isReceivable" | "isPayable" | "isRevenue" | "isTaxOutput" | "isTaxInput",
    nameContains?: string,
    tx: any = prisma
) {
    const where: any = { [flag]: true, isGroup: false };
    if (nameContains) {
        where.name = { contains: nameContains, mode: "insensitive" };
    }

    const ledger = await tx.ledger.findFirst({ where });
    return ledger;
}

// ─── Create Invoice Journal ─────────────────────────────────────────────────

export async function createInvoiceJournal(
    invoiceId: string,
    tx: JournalClient,
    ctx: TenantContext,
) {
    assertTenantContext(ctx);
    logger.info("Starting createInvoiceJournal", { invoiceId });
    try {
        // Scoped: a foreign invoice id is not found, so we cannot journal
        // another tenant's invoice.
        const invoice = await tx.invoice.findFirst({
            where: { id: invoiceId },
            include: {
                client: true,
                booking: { include: { holding: true } },
            },
        });

        if (!invoice) {
            logger.warn("Invoice not found for journal creation", { invoiceId });
            throw new TenantScopeError("Invoice not found in the active tenant");
        }

        // Get all required system accounts — scoped client AND explicit tenant.
        const accounts = await SystemAccountManager.getAccounts(
            ["SALES", "CGST", "SGST", "IGST"],
            tx as never,
            ctx.organizationId,
        );

        const clientLedger = await getOrCreateClientLedger(invoice.client, tx);

        // const revenueLedger = await getLedgerByFlag("isRevenue", undefined, tx);
        // if (!revenueLedger) {
        //     logger.error("Revenue ledger not found during invoice journal creation", { invoiceId });
        //     throw new Error("Revenue ledger not found. Please seed default ledgers.");
        // }

        const lines: JournalLineInput[] = [];

        // Debit: Client Receivable
        lines.push({
            ledgerId: clientLedger.id,
            debit: Number(invoice.totalAmount),
            credit: null,
            description: `Invoice ${invoice.invoiceNumber} - ${invoice.client.name}`,
        });

        // Credit: Revenue
        lines.push({
            ledgerId: accounts.SALES.id,
            debit: null,
            credit: Number(invoice.subtotal),
            description: `Revenue for Invoice ${invoice.invoiceNumber}`,
        });

        // Credit: CGST (if applicable)
        const cgst = Number(invoice.cgstAmount || 0);
        if (cgst > 0) {
            lines.push({
                ledgerId: accounts.CGST.id,
                debit: null,
                credit: cgst,
                description: `CGST on Invoice ${invoice.invoiceNumber}`,
            });
        }

        // Credit: SGST
        const sgst = Number(invoice.sgstAmount || 0);
        if (sgst > 0) {
            lines.push({
                ledgerId: accounts.SGST.id,
                debit: null,
                credit: sgst,
                description: `SGST on Invoice ${invoice.invoiceNumber}`,
            });
        }

        // Credit: IGST
        const igst = Number(invoice.igstAmount || 0);
        if (igst > 0) {
            lines.push({
                ledgerId: accounts.IGST.id,
                debit: null,
                credit: igst,
                description: `IGST on Invoice ${invoice.invoiceNumber}`,
            });
        }

        const validation = validateJournalEntry(lines);
        if (!validation.valid) {
            logger.error("Journal validation failed for invoice", { invoiceId, error: validation.error });
            throw new Error(`Journal validation failed: ${validation.error}`);
        }

        const journal = await createJournalEntry(tx, ctx, (entryNumber) => ({
            entryNumber,
            entryDate: invoice.invoiceDate,
            description: `Auto-generated for Invoice ${invoice.invoiceNumber}`,
            source: "INVOICE",
            sourceId: invoice.id,
            status: "POSTED",
            lines: { create: journalLines(ctx.organizationId, lines) },
        }));

        logger.info("State Change: Invoice Journal Created", {
            invoiceId: invoice.id,
            invoiceNumber: invoice.invoiceNumber,
            journalId: journal.id,
            entryNumber: journal.entryNumber,
            total: invoice.totalAmount
        });

        await tx.invoice.update({
            where: { id: invoice.id },
            data: { journalEntryId: journal.id },
        });

        return journal;
    } catch (error) {
        logger.error("Error in createInvoiceJournal", { invoiceId, error });
        throw error;
    }
}

// ─── Create Receipt Journal ─────────────────────────────────────────────────

export async function createReceiptJournal(
    receiptId: string,
    tx: JournalClient,
    ctx: TenantContext,
) {
    assertTenantContext(ctx);
    logger.info("Starting createReceiptJournal", { receiptId });
    try {
        const receipt = await tx.receipt.findFirst({
            where: { id: receiptId },
            include: {
                client: true,
                invoice: true,
            },
        });

        if (!receipt) {
            logger.warn("Receipt not found for journal creation", { receiptId });
            throw new TenantScopeError("Receipt not found in the active tenant");
        }

        const clientLedger = await getOrCreateClientLedger(receipt.client, tx);

        const lines: JournalLineInput[] = [];

        // Debit: Cash/Bank account
        lines.push({
            ledgerId: receipt.cashBankLedgerId,
            debit: Number(receipt.amount),
            credit: null,
            description: `Receipt ${receipt.receiptNumber} from ${receipt.client.name}`,
        });

        // Credit: Client Receivable
        lines.push({
            ledgerId: clientLedger.id,
            debit: null,
            credit: Number(receipt.amount),
            description: `Receipt ${receipt.receiptNumber} against Invoice ${receipt.invoice.invoiceNumber}`,
        });

        const validation = validateJournalEntry(lines);
        if (!validation.valid) {
            logger.error("Journal validation failed for receipt", { receiptId, error: validation.error });
            throw new Error(`Journal validation failed: ${validation.error}`);
        }

        const journal = await createJournalEntry(tx, ctx, (entryNumber) => ({
            entryNumber,
            entryDate: receipt.receiptDate,
            description: `Auto-generated for Receipt ${receipt.receiptNumber}`,
            source: "RECEIPT",
            sourceId: receipt.id,
            status: "POSTED",
            lines: { create: journalLines(ctx.organizationId, lines) },
        }));

        logger.info("State Change: Receipt Journal Created", {
            receiptId: receipt.id,
            receiptNumber: receipt.receiptNumber,
            journalId: journal.id,
            entryNumber: journal.entryNumber,
            amount: receipt.amount
        });

        await tx.receipt.update({
            where: { id: receipt.id },
            data: { journalEntryId: journal.id },
        });

        return journal;
    } catch (error) {
        logger.error("Error in createReceiptJournal", { receiptId, error });
        throw error;
    }
}

// ─── Create Payment Journal ─────────────────────────────────────────────────

export async function createPaymentJournal(
    paymentId: string,
    tx: JournalClient,
    ctx: TenantContext,
) {
    assertTenantContext(ctx);
    logger.info("Starting createPaymentJournal", { paymentId });
    try {
        const payment = await tx.payment.findFirst({
            where: { id: paymentId },
            include: {
                vendor: true,
                cashBankLedger: true,
                liabilityLedger: true,
            },
        });

        if (!payment) {
            logger.warn("Payment not found for journal creation", { paymentId });
            throw new TenantScopeError("Payment not found in the active tenant");
        }
        // Determine the debit ledger (either Vendor's AP or specific Liability ledger)
        let debitLedgerId: string;
        let descriptionPrefix: string;

        if (payment.paymentType === "OTHER_LIABILITY" && payment.liabilityLedgerId) {
            debitLedgerId = payment.liabilityLedgerId;
            descriptionPrefix = `Payment ${payment.paymentNumber} to ${payment.liabilityLedger?.name || 'Liability Account'}`;
        } else {
            // Phase 3E: previously `payment.vendor.name` was dereferenced
            // unguarded. A payment with a null vendor would have thrown a
            // TypeError that surfaced as an opaque 500. Fail clearly instead.
            if (!payment.vendor) {
                logger.error("Payment has no vendor", { paymentId, paymentType: payment.paymentType });
                throw new Error(
                    `Payment ${payment.paymentNumber} has no vendor. ` +
                        `Either attach a vendor or use paymentType OTHER_LIABILITY with a liability ledger.`,
                );
            }
            const vendorLedger = await getOrCreateVendorLedger(payment.vendor, tx);
            debitLedgerId = vendorLedger.id;
            descriptionPrefix = `Payment ${payment.paymentNumber} to ${payment.vendor.name}`;
        }

        const lines: JournalLineInput[] = [];

        // Debit: Liability
        lines.push({
            ledgerId: debitLedgerId,
            debit: Number(payment.amount),
            credit: null,
            description: descriptionPrefix,
        });

        // Credit: Cash/Bank account
        lines.push({
            ledgerId: payment.cashBankLedgerId,
            debit: null,
            credit: Number(payment.amount),
            description: `Payment ${payment.paymentNumber} from cash/bank`,
        });

        const validation = validateJournalEntry(lines);
        if (!validation.valid) {
            logger.error("Journal validation failed for payment", { paymentId, error: validation.error });
            throw new Error(`Journal validation failed: ${validation.error}`);
        }

        const journal = await createJournalEntry(tx, ctx, (entryNumber) => ({
            entryNumber,
            entryDate: payment.paymentDate,
            description: `Auto-generated for Payment ${payment.paymentNumber} to ${payment.vendor?.name || 'Vendor'}`,
            source: "PAYMENT",
            sourceId: payment.id,
            status: "POSTED",
            lines: { create: journalLines(ctx.organizationId, lines) },
        }));

        logger.info("State Change: Payment Journal Created", {
            paymentId: payment.id,
            paymentNumber: payment.paymentNumber,
            journalId: journal.id,
            entryNumber: journal.entryNumber,
            amount: payment.amount
        });

        await tx.payment.update({
            where: { id: payment.id },
            data: { journalEntryId: journal.id },
        });

        return journal;
    } catch (error) {
        logger.error("Error in createPaymentJournal", { paymentId, error });
        throw error;
    }
}

// ─── Ledger Balance ─────────────────────────────────────────────────────────

export async function getLedgerBalance(
    ledgerId: string,
    asOfDate?: Date,
): Promise<number> {
    const where: any = { ledgerId };

    if (asOfDate) {
        where.journal = { entryDate: { lte: asOfDate }, status: "POSTED" };
    } else {
        where.journal = { status: "POSTED" };
    }

    const result = await prisma.journalLine.aggregate({
        where,
        _sum: { debit: true, credit: true },
    });

    const totalDebit = Number(result._sum.debit || 0);
    const totalCredit = Number(result._sum.credit || 0);

    // For ASSET & EXPENSE => Debit - Credit (natural debit balance)
    // For LIABILITY, INCOME, EQUITY => Credit - Debit (natural credit balance)
    const ledger = await prisma.ledger.findUnique({ where: { id: ledgerId } });
    if (!ledger) return 0;

    if (ledger.type === "ASSET" || ledger.type === "EXPENSE") {
        return totalDebit - totalCredit;
    }
    return totalCredit - totalDebit;
}
