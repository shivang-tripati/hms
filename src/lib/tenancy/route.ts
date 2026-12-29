/**
 * Tenant route helpers (Phase 3B, Slice 0).
 *
 * Shared, consistent request handling for routes that operate on a single
 * tenant-owned parent record (documents, invoices, receipts...).
 *
 * CONVENTIONS
 *   401  no session
 *   403  session without a usable tenant membership, or a membership that
 *        cannot operate on this tenant
 *   404  the record does not exist FOR THIS TENANT
 *
 * A caller that guesses another tenant's id receives 404, not 403, so the
 * response never reveals whether the record exists elsewhere.
 */

import { auth } from "@/auth";
import {
    resolveTenantContextFromSession,
    TenantContextError,
    type VerifiedTenantContext,
} from "./context";

export class RouteTenantError extends Error {
    readonly status: number;
    constructor(message: string, status: number) {
        super(message);
        this.name = "RouteTenantError";
        this.status = status;
    }
}

/** OWNER and ADMIN may mutate tenant-wide configuration and finance. */
export function isTenantAdmin(ctx: VerifiedTenantContext): boolean {
    return ctx.role === "OWNER" || ctx.role === "ADMIN";
}

/**
 * Shared catalogs (cities, holding types, HSN codes) are global rows, not
 * tenant-owned. No platform authority model exists yet, so every tenant user
 * is denied. Reads remain available to authenticated tenant members.
 */
export function sharedMasterDataWriteForbidden(): Response {
    return Response.json(
        { error: "Shared master data is managed by the platform" },
        { status: 403 },
    );
}

/** Require a session AND a single, verified active tenant. */
export async function requireActiveTenant(): Promise<VerifiedTenantContext> {
    const session = await auth();
    if (!session?.user?.id) {
        throw new RouteTenantError("Unauthorized", 401);
    }
    try {
        return await resolveTenantContextFromSession(session);
    } catch (error) {
        if (error instanceof TenantContextError) {
            throw new RouteTenantError(error.message, 403);
        }
        throw error;
    }
}

export function errorResponse(error: unknown): Response {
    if (error instanceof RouteTenantError) {
        return Response.json({ error: error.message }, { status: error.status });
    }
    const status = (error as { status?: unknown })?.status;
    if (typeof status === "number" && status >= 400 && status < 600) {
        const message = error instanceof Error ? error.message : "Request failed";
        return Response.json({ error: message }, { status });
    }
    if ((error as { code?: unknown })?.code === "P2025") {
        return Response.json({ error: "Not found" }, { status: 404 });
    }
    const message = error instanceof Error ? error.message : "Unexpected error";
    return Response.json({ error: message }, { status: 500 });
}

/**
 * Assert that a record belongs to the tenant.
 *
 * Returns the record narrowed, or throws a 404. Deliberately indistinguishable
 * from "no such record".
 */
export function assertBelongsToTenant<T extends { tenantId: string | null }>(
    record: T | null | undefined,
    ctx: VerifiedTenantContext,
    label: string,
): T {
    if (!record || record.tenantId !== ctx.organizationId) {
        throw new RouteTenantError(`${label} not found`, 404);
    }
    return record;
}

/**
 * Assert that every id in `refs` belongs to the tenant.
 *
 * Used before multi-record writes so a caller cannot attach Tenant B's client,
 * booking, vendor or ledger to Tenant A's document. The lookup itself is
 * tenant-scoped, so a foreign id simply is not found.
 */
export async function assertReferencesInTenant(
    ctx: VerifiedTenantContext,
    refs: Array<{ model: keyof TenantLookupMap; id: string; label: string }>,
    load: <M extends keyof TenantLookupMap>(model: M, id: string) => Promise<unknown>,
): Promise<void> {
    for (const ref of refs) {
        if (!ref.id) continue;
        const found = await load(ref.model, ref.id);
        if (!found) {
            throw new RouteTenantError(`${ref.label} not found`, 404);
        }
    }
    void ctx;
}

/**
 * Models that can be referenced by a tenant-owned record. Kept structural so a
 * caller supplies the actual, tenant-scoped loader.
 */
export type TenantLookupMap = Record<string, { id: string; tenantId: string | null }>;