/**
 * Cross-tenant relationship validation (Phase 3B, Slice 4).
 *
 * A tenant-scoped write can still ATTACH another tenant's record, because the
 * referenced id is looked up with its own predicate. These helpers close that
 * gap: every referenced record must be visible through the caller's
 * tenant-scoped client, so a foreign id is simply "not found".
 *
 * Deliberately application-level rather than composite foreign keys: composite
 * FKs across nullable tenantId columns would change deletion semantics and
 * break existing writes. These run inside the caller's transaction where the
 * route uses one.
 */

import { tenantDb, type TenantScopedDb } from "./repository";
import type { VerifiedTenantContext } from "./context";

export class CrossTenantReferenceError extends Error {
    readonly status = 400;
    constructor(message: string) {
        super(message);
        this.name = "CrossTenantReferenceError";
    }
}

export type TenantRef = {
    /** Tenant-owned model delegate name, e.g. "client", "booking". */
    model: string;
    id: string;
    /** Human label used in the error, e.g. "Client". */
    label: string;
    /** Shared reference models (city, holdingType, hsnCode) are skipped. */
    shared?: boolean;
};

/**
 * Assert that every reference resolves inside the caller's tenant.
 *
 * @throws CrossTenantReferenceError when a referenced record is missing OR
 *         belongs to a different tenant. The two are deliberately
 *         indistinguishable so a caller cannot probe other tenants.
 */
export async function assertTenantReferences(
    ctx: VerifiedTenantContext,
    refs: TenantRef[],
    db?: TenantScopedDb,
): Promise<void> {
    const scoped: TenantScopedDb = db ?? tenantDb(ctx);
type TenantModelDelegate = { findFirst: (args: { where: { id: string } }) => Promise<unknown> };

    for (const ref of refs) {
        if (!ref.id) continue;
        if (ref.shared) continue;

        const delegate = (scoped as unknown as Record<string, TenantModelDelegate>)[ref.model];
        if (!delegate) {
            throw new CrossTenantReferenceError(
                `Unknown tenant-owned model "${ref.model}".`,
            );
        }

        const found = await delegate.findFirst({ where: { id: ref.id } });
        if (!found) {
            throw new CrossTenantReferenceError(`${ref.label} not found.`);
        }
    }
}

/**
 * Collect the invoice relationships that must share one tenant.
 * hsnCode is shared platform reference data and is intentionally excluded.
 */
export function invoiceRelations(input: {
    clientId?: string | null;
    bookingId?: string | null;
    itemBookingIds?: Array<string | null | undefined>;
}): TenantRef[] {
    const refs: TenantRef[] = [];
    if (input.clientId) refs.push({ model: "client", id: input.clientId, label: "Client" });
    if (input.bookingId) refs.push({ model: "booking", id: input.bookingId, label: "Booking" });
    for (const id of input.itemBookingIds ?? []) {
        if (id) refs.push({ model: "booking", id, label: "Booking" });
    }
    return refs;
}

export function receiptRelations(input: {
    clientId?: string | null;
    invoiceId?: string | null;
    cashBankLedgerId?: string | null;
}): TenantRef[] {
    const refs: TenantRef[] = [];
    if (input.clientId) refs.push({ model: "client", id: input.clientId, label: "Client" });
    if (input.invoiceId) refs.push({ model: "invoice", id: input.invoiceId, label: "Invoice" });
    if (input.cashBankLedgerId) {
        refs.push({ model: "ledger", id: input.cashBankLedgerId, label: "Ledger" });
    }
    return refs;
}

export function paymentRelations(input: {
    vendorId?: string | null;
    cashBankLedgerId?: string | null;
    liabilityLedgerId?: string | null;
}): TenantRef[] {
    const refs: TenantRef[] = [];
    if (input.vendorId) refs.push({ model: "vendor", id: input.vendorId, label: "Vendor" });
    if (input.cashBankLedgerId) {
        refs.push({ model: "ledger", id: input.cashBankLedgerId, label: "Ledger" });
    }
    if (input.liabilityLedgerId) {
        refs.push({ model: "ledger", id: input.liabilityLedgerId, label: "Liability ledger" });
    }
    return refs;
}