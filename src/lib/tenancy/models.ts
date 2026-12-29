/**
 * Model tenancy classification (Phase 3A).
 *
 * Single source of truth for "is this row tenant-owned or platform-shared?".
 * The classification mirrors docs/tenancy-model-inventory.md.
 *
 * This module makes the distinction EXPLICIT so that future tenant-scoped
 * repositories can refuse to tenant-filter shared reference data (which would
 * silently hide rows) and refuse to leave tenant-owned models unscoped.
 */

/**
 * Tenant-owned models, named exactly as their Prisma delegate keys
 * (lowerCamelCase singular). This is the identifier used by tenantDb(ctx) and
 * by classifyModel.
 *
 * Model -> table mapping is in docs/tenancy-model-inventory.md.
 */
export const TENANT_OWNED_MODELS = [
    "companySettings",
    "holding",
    "holdingPhoto",
    "ownershipContract",
    "client",
    "booking",
    "advertisement",
    "task",
    "taskExecution",
    "taskExecutionPhoto",
    "inspection",
    "inspectionPhoto",
    "maintenanceRecord",
    "invoice",
    "invoiceItem",
    "receipt",
    "ledger",
    "journalEntry",
    "journalLine",
    "vendor",
    "payment",
    "locationSuggestion",
    "suggestionPhoto",
] as const;

/**
 * Tenant-owned CHILD relations, so a nested Prisma write can be enforced.
 *
 * Keyed by the PARENT delegate, then the relation FIELD name exactly as it
 * appears in Prisma payloads (e.g. Holding -> `holdingPhotos`, not
 * `holdingPhoto`), valued by the CHILD delegate.
 *
 * WHY THIS EXISTS: the scoped delegate only ever sees the ROOT `data`. Prisma
 * applies nested writes itself, so `journalEntry.create({ data: { lines:
 * { create: [...] } } })` wrote journal lines straight through the delegate -
 * the single bypass Phase 3K flagged for `invoiceItem` and `journalLine`.
 *
 * Shared (`city`, `holdingType`, `hsnCode`) and identity (`user`) relations are
 * deliberately ABSENT: they carry no tenant and must stay connectable across
 * tenants.
 */
export const NESTED_TENANT_CHILDREN: Readonly<
    Record<string, Readonly<Record<string, string>>>
> = {
    holding: {
        bookings: "booking",
        inspections: "inspection",
        maintenanceRecords: "maintenanceRecord",
        ownershipContracts: "ownershipContract",
        tasks: "task",
        holdingPhotos: "holdingPhoto",
    },
    client: { bookings: "booking", invoices: "invoice", receipts: "receipt" },
    booking: {
        advertisements: "advertisement",
        invoices: "invoice",
        invoiceItems: "invoiceItem",
        tasks: "task",
    },
    advertisement: { tasks: "task" },
    task: { executions: "taskExecution" },
    taskExecution: { photos: "taskExecutionPhoto" },
    inspection: { photos: "inspectionPhoto" },
    invoice: { items: "invoiceItem", receipts: "receipt" },
    journalEntry: {
        invoices: "invoice",
        lines: "journalLine",
        payments: "payment",
        receipts: "receipt",
    },
    ledger: { clients: "client", journalLines: "journalLine" },
    vendor: { payments: "payment" },
    locationSuggestion: { photos: "suggestionPhoto" },
};

/**
 * Platform-shared reference data. These have NO tenantId column and must be
 * queried without a tenant filter.
 */
export const SHARED_MODELS = ["city", "holdingType", "hsnCode"] as const;

/**
 * Tenant-owned parent references that must resolve INSIDE the same tenant.
 *
 * Named by Prisma delegate key (child) and data field (column), pointing at the
 * parent delegate key. The scoped delegate checks these before a create, so a
 * caller cannot attach its own row to another tenant's parent.
 *
 * Kept in step with TENANT_RELATIONS in scripts/tenancy-integrity.ts, which
 * checks the same pairs as data. A missing entry here means the WRITE is
 * unchecked; a missing entry there means the DATA is unverified.
 *
 * Not listed (deliberately): nested `create` payloads, whose parent row does not
 * exist yet, and shared/identity columns (cityId, hsnCodeId, assignedToId), which
 * legitimately span tenants.
 */
export const TENANT_PARENT_REFS: Readonly<
    Record<string, Readonly<Record<string, string>>>
> = {
    booking: { clientId: "client", holdingId: "holding" },
    advertisement: { bookingId: "booking" },
    invoice: { clientId: "client", bookingId: "booking", journalEntryId: "journalEntry" },
    invoiceItem: { invoiceId: "invoice", bookingId: "booking" },
    receipt: {
        clientId: "client",
        invoiceId: "invoice",
        cashBankLedgerId: "ledger",
        journalEntryId: "journalEntry",
    },
    payment: {
        vendorId: "vendor",
        cashBankLedgerId: "ledger",
        liabilityLedgerId: "ledger",
        journalEntryId: "journalEntry",
    },
    journalLine: { journalId: "journalEntry", ledgerId: "ledger" },
    taskExecution: { taskId: "task" },
    task: {
        bookingId: "booking",
        holdingId: "holding",
        advertisementId: "advertisement",
    },
    inspection: { holdingId: "holding" },
    maintenanceRecord: { holdingId: "holding" },
    ownershipContract: { holdingId: "holding", vendorId: "vendor" },
    client: { ledgerId: "ledger" },
    vendor: { ledgerId: "ledger" },
    ledger: { parentId: "ledger" },
    holding: { vendorId: "vendor" },
    locationSuggestion: { holdingId: "holding" },
    holdingPhoto: { holdingId: "holding" },
    inspectionPhoto: { inspectionId: "inspection" },
    taskExecutionPhoto: { executionId: "taskExecution" },
    suggestionPhoto: { suggestionId: "locationSuggestion" },
};

/** Platform identity. Linked to tenants via OrganizationMembership, not tenantId. */
export const IDENTITY_MODELS = ["user"] as const;

export type TenantOwnedModel = (typeof TENANT_OWNED_MODELS)[number];
export type SharedModel = (typeof SHARED_MODELS)[number];
export type IdentityModel = (typeof IDENTITY_MODELS)[number];

const TENANT_OWNED = new Set<string>(TENANT_OWNED_MODELS);
const SHARED = new Set<string>(SHARED_MODELS);
const IDENTITY = new Set<string>(IDENTITY_MODELS);

export type ModelClassification = "tenant-owned" | "shared" | "identity" | "unknown";

export function classifyModel(model: string): ModelClassification {
    if (TENANT_OWNED.has(model)) return "tenant-owned";
    if (SHARED.has(model)) return "shared";
    if (IDENTITY.has(model)) return "identity";
    return "unknown";
}

export function isTenantOwned(model: string): boolean {
    return classifyModel(model) === "tenant-owned";
}

export function isShared(model: string): boolean {
    return classifyModel(model) === "shared";
}

export function isIdentity(model: string): boolean {
    return classifyModel(model) === "identity";
}

/**
 * True when a model carries a `tenantId` column. Kept as an explicit list
 * check rather than a convention so an unclassified model fails loudly instead
 * of being silently treated as shared.
 */
export function supportsTenantScope(model: string): boolean {
    return isTenantOwned(model);
}