/**
 * Nested-relation tenant assertions (Phase 3D, Slice 2).
 *
 * PROBLEM
 *   `tenantDb(ctx).invoice.findUnique({ where: { id, tenantId } })` constrains
 *   the ROOT row only. Prisma then follows `include`/`select` relations
 *   unconstrained, so a document whose child row belongs to another tenant (or
 *   to no tenant) would still be returned.
 *
 * APPROACH
 *   Deliberately NOT a silent filter. Dropping foreign children would hide a
 *   real data-integrity defect. Instead every nested `tenantId` found in the
 *   result must equal the active tenant; anything else is a hard error that is
 *   reported.
 *
 *   This complements - it does not replace - the database-level checks in
 *   scripts/tenancy-integrity.ts.
 */

import { TenantScopeError } from "./scoped-delegate";

const MAX_DEPTH = 12;

/**
 * Walk a Prisma result and verify every nested `tenantId` matches the context.
 *
 * @throws TenantScopeError on the first foreign or missing nested tenantId.
 */
export function assertTenantOwnedTree<T>(
    value: T,
    ctx: { organizationId: string },
    path = "$",
    depth = 0,
): T {
    if (value === null || value === undefined || depth > MAX_DEPTH) return value;

    if (Array.isArray(value)) {
        value.forEach((item, i) => assertTenantOwnedTree(item, ctx, `${path}[${i}]`, depth + 1));
        return value;
    }

    if (typeof value !== "object") return value;

    const obj = value as Record<string, unknown>;

    if ("tenantId" in obj) {
        const tenantId = obj.tenantId as string | null;
        if (tenantId !== ctx.organizationId) {
            throw new TenantScopeError(
                `Nested record at ${path} belongs to tenant ` +
                    `"${tenantId ?? "(none)"}" but the active tenant is ` +
                    `"${ctx.organizationId}". Refusing to return mixed-tenant data.`,
            );
        }
    }

    for (const [key, child] of Object.entries(obj)) {
        if (key === "tenantId") continue;
        if (typeof child === "function") continue;
        assertTenantOwnedTree(child, ctx, `${path}.${key}`, depth + 1);
    }

    return value;
}

/**
 * Variant that returns a report instead of throwing. Useful for diagnostics and
 * for callers that must not lose an already-fetched payload.
 */
export type NestedViolation = { path: string; tenantId: string | null };

export function findTenantOwnedTreeViolations(
    value: unknown,
    ctx: { organizationId: string },
    path = "$",
    depth = 0,
    out: NestedViolation[] = [],
): NestedViolation[] {
    if (value === null || value === undefined || depth > MAX_DEPTH) return out;

    if (Array.isArray(value)) {
        value.forEach((item, i) =>
            findTenantOwnedTreeViolations(item, ctx, `${path}[${i}]`, depth + 1, out),
        );
        return out;
    }
    if (typeof value !== "object") return out;

    const obj = value as Record<string, unknown>;
    if ("tenantId" in obj && obj.tenantId !== ctx.organizationId) {
        out.push({ path, tenantId: (obj.tenantId as string | null) ?? null });
    }
    for (const [key, child] of Object.entries(obj)) {
        if (key === "tenantId" || typeof child === "function") continue;
        findTenantOwnedTreeViolations(child, ctx, `${path}.${key}`, depth + 1, out);
    }
    return out;
}

/**
 * Verify Prisma `_count` relation totals against a tenant-scoped recount.
 *
 * Prisma's `_count` is NOT filtered by the root `where`, so a count can include
 * another tenant's rows whenever a relation is corrupt. An integer carries no
 * `tenantId`, so it cannot be checked by walking the response tree — the count
 * has to be recomputed.
 *
 * This REQUIRES the caller to supply, per counted relation, a function that
 * performs a tenant-scoped `count` for that relation on that parent row. The
 * helper compares the reported total to the recomputed total and throws on any
 * difference. It is therefore a real assertion, not a no-op: a mismatched count
 * fails the request rather than leaking a foreign total.
 *
 * A relation that is shared/platform data (City, HoldingType, HsnCode) must NOT
 * be passed here — those have no tenantId by design and are not counted.
 *
 * @param declared relations the handler requested, with a tenant-scoped recount
 * @param actual the `_count` object Prisma returned on the parent row
 */
export async function assertRelationCountsTenantOwned(
    ctx: { organizationId: string },
    actual: Record<string, unknown> | null | undefined,
    declared: Array<{
        relation: string;
        /** Tenant-scoped count for this parent + relation. MUST filter by tenant. */
        recount: () => Promise<number>;
    }>,
): Promise<void> {
    if (!actual) return;
    for (const { relation, recount } of declared) {
        const reported = actual[relation];
        if (typeof reported !== "number") continue;
        const expected = await recount();
        if (reported !== expected) {
            throw new TenantScopeError(
                `Relation count "${relation}" reported ${reported} but ${expected} rows ` +
                    `belong to this tenant. Refusing to return a count that may include ` +
                    `another tenant's records.`,
            );
        }
    }
}