/**
 * Tenant-aware database access foundation (Phase 3A).
 *
 * WHAT THIS IS
 *   A small, explicit repository that requires a VERIFIED tenant context and
 *   ANDs the tenant predicate into every query. Callers cannot supply or weaken
 *   that predicate: they pass their own `where`/`data`, which is merged under a
 *   predicate this module controls.
 *
 * WHAT THIS IS NOT - read before relying on it
 *   This is NOT a complete authorization boundary. Known limits:
 *
 *   1. Only `companySettings` is covered. Everything else still needs the
 *      unscoped client (Phase 3B).
 *   2. Nested relations are NOT filtered. A `where` on the root model does not
 *      constrain `include: { items: ... }`. Each route must be verified.
 *   3. `$queryRaw` / `$executeRaw` are intentionally not exposed.
 *   4. Interactive transactions are NOT wrapped - use the unscoped client
 *      inside `$transaction` and re-apply the predicate yourself.
 *   5. Scoping is data isolation, not authorization.
 *
 * Implementation notes
 *   * Mutating operations use `updateMany` / `deleteMany` with the tenant in
 *     the WHERE clause rather than delete-by-id, so a guessed id from another
 *     tenant can never be touched even under a race.
 *   * `findUnique` is implemented over `findFirst` because Prisma only accepts
 *     genuinely unique fields in a `findUnique` where clause.
 *
 * See docs/tenancy-migration.md for the complete bypass list.
 */

import type { PrismaClient } from "@prisma/client";
import { prisma } from "@/lib/db";
import { assertTenantContext, type TenantContext, type VerifiedTenantContext, type RecordTenantContext } from "./context";
import { TENANT_DELEGATE_KEYS, TenantScopeError, tenantScopedDelegate } from "./scoped-delegate";

export { TenantScopeError };


/** The tenant-scoped surface. Only tenant-owned models are reachable. */
export type TenantScopedDb = PrismaClient & {
    readonly organizationId: string;
    readonly kind: TenantContext["kind"];
};


/**
 * Build a tenant-scoped database handle.
 *
 * Every tenant-owned delegate is wrapped so that the tenant predicate is always
 * applied. Shared reference data (city, holdingType, hsnCode) is returned
 * UNWRAPPED - those tables have no tenantId and must stay globally readable.
 *
 * @param ctx must be a VERIFIED context from src/lib/tenancy/context.ts.
 *             Passing a raw string is a compile error and a runtime error.
 */
export function tenantDb(ctx: TenantContext, db?: PrismaClient): TenantScopedDb {
    assertTenantContext(ctx);

    const base = (db ?? prisma) as unknown as Record<string, unknown>;

    // Phase 3J: a create must not attach itself to another tenant's parent.
    const resolves = async (model: string, id: string) => {
        const d = base[model] as { findFirst?: (a: unknown) => Promise<unknown> } | undefined;
        if (!d?.findFirst) return false;
        return (await d.findFirst({ where: { id, tenantId: ctx.organizationId } })) != null;
    };

    // Phase 3L: needed by nested connectOrCreate, which must tell"x belongs
    // to nobody" apart from "x belongs to someone else" - the latter is an
    // attack, the former is a legitimate create.
    const locates = async (model: string, id: string): Promise<"tenant" | "other" | "none"> => {
        const d = base[model] as { findFirst?: (a: unknown) => Promise<unknown> } | undefined;
        if (!d?.findFirst) return "none";
        const row = (await d.findFirst({ where: { id } })) as { tenantId?: string | null } | null;
        if (!row) return "none";
        return row.tenantId === ctx.organizationId ? "tenant" : "other";
    };

    const wrapper: Record<string, unknown> = {};
    for (const key of TENANT_DELEGATE_KEYS) {
        const delegate = base[key];
        if (!delegate) {
            throw new TenantScopeError(
                `Prisma client has no delegate "${key}". Regenerate the client.`,
            );
        }
        wrapper[key] = tenantScopedDelegate(
            delegate as Record<string, unknown>,
            ctx,
            key,
            resolves,
            locates,
        );
    }

    // Non-delegate surface ($transaction, $connect, ...) passes through and is
    // NOT tenant-scoped. See the limitations list in scoped-delegate.ts.
    return new Proxy(base, {
        get(target, prop) {
            if (prop === "organizationId") return ctx.organizationId;
            if (prop === "kind") return ctx.kind;
            if (typeof prop === "string" && prop in wrapper) {
                return wrapper[prop];
            }
            const value = (target as Record<string, unknown>)[prop as string];
            return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        },
    }) as unknown as TenantScopedDb;
}

/** Narrowing helper for callers that specifically require a user membership. */
export function assertUserContext(ctx: TenantContext): asserts ctx is VerifiedTenantContext {
    assertTenantContext(ctx);
    if (ctx.kind !== "user-membership") {
        throw new TenantScopeError(
            "This operation requires a user-membership tenant context, not a record-derived one.",
        );
    }
}

/** Narrowing helper for callers that require a record-derived context. */
export function assertRecordContext(ctx: TenantContext): asserts ctx is RecordTenantContext {
    assertTenantContext(ctx);
    if (ctx.kind !== "record-derived") {
        throw new TenantScopeError(
            "This operation requires a record-derived tenant context, not a user membership.",
        );
    }
}

/**
 * Tenant-scoped TRANSACTION client (Phase 3D, Slice 3).
 *
 * Same enforcement as `tenantDb`, but over a Prisma transaction client, so the
 * tenant predicate is applied INSIDE the transaction rather than in a
 * pre-flight check that could go stale before the write.
 *
 * Supported: every operation `tenantScopedDelegate` wraps, on every
 * tenant-owned delegate present on the transaction client.
 *
 * NOT supported (documented, not silently ignored):
 *   - nested `include` / `select` relations  -> use assertTenantOwnedTree
 *   - `$queryRaw` / `$executeRaw`             -> the transaction client is raw
 *   - raw `tx.<model>` calls made by the caller instead of `tenantTx(ctx).<model>`
 *
 * The underlying `tx` is still passed in, so a caller CAN bypass this helper.
 * That is deliberate: removing it would break legitimate platform-level work.
 */
function tenantTx(
    tx: unknown,
    ctx: TenantContext,
): TenantScopedDb {
    assertTenantContext(ctx);

const base = tx as Record<string, unknown>;

    // Phase 3J: same parent check as tenantDb, resolved INSIDE the transaction so
    // a parent created earlier in the same tx is visible.
    const resolves = async (model: string, id: string) => {
        const d = base[model] as { findFirst?: (a: unknown) => Promise<unknown> } | undefined;
        if (!d?.findFirst) return false;
        return (await d.findFirst({ where: { id, tenantId: ctx.organizationId } })) != null;
    };

    // Phase 3L: needed by nested connectOrCreate, which must tell"x belongs
    // to nobody" apart from "x belongs to someone else" - the latter is an
    // attack, the former is a legitimate create.
    const locates = async (model: string, id: string): Promise<"tenant" | "other" | "none"> => {
        const d = base[model] as { findFirst?: (a: unknown) => Promise<unknown> } | undefined;
        if (!d?.findFirst) return "none";
        const row = (await d.findFirst({ where: { id } })) as { tenantId?: string | null } | null;
        if (!row) return "none";
        return row.tenantId === ctx.organizationId ? "tenant" : "other";
    };

    const wrapper: Record<string, unknown> = {};

    for (const key of TENANT_DELEGATE_KEYS) {
        const delegate = base[key];
        if (!delegate) {
            throw new TenantScopeError(
                `Transaction client has no delegate "${key}". ` +
                    `Use the interactive-transaction callback form.`,
            );
        }
        wrapper[key] = tenantScopedDelegate(
            delegate as Record<string, unknown>,
            ctx,
            key,
            resolves,
            locates,
        );
    }

    return new Proxy(base, {
        get(target, prop) {
            if (prop === "organizationId") return ctx.organizationId;
            if (prop === "kind") return ctx.kind;
            if (typeof prop === "string" && prop in wrapper) return wrapper[prop];
            const value = (target as Record<string, unknown>)[prop as string];
            return typeof value === "function"
                ? (value as (...a: unknown[]) => unknown).bind(target)
                : value;
        },
    }) as unknown as TenantScopedDb;
}

/**
 * Run a callback inside a transaction that exposes ONLY the tenant-scoped
 * client (Phase 3L).
 *
 * `tenantTx(rawTx, ctx)` hands business logic the raw Prisma transaction client,
 * which is an escape hatch: anything that reaches past the proxy writes without
 * a tenant predicate. This helper keeps the raw client private to this module,
 * so the callback physically cannot obtain it.
 *
 * `tenantTx` remains exported for the accounting helpers, which receive an
 * already-open transaction from a route. Those call sites are the residual
 * bypass and are tracked as such - see docs/tenancy-isolation-3l.md.
 *
 * Rollback, isolation and nested operations are unchanged: this is the same
 * `db.$transaction`, with the scoped wrapper applied to the client.
 */
export function tenantTransaction<T>(
    ctx: TenantContext,
    callback: (tx: TenantScopedDb) => Promise<T>,
    db?: PrismaClient,
): Promise<T> {
    assertTenantContext(ctx);
    const base = (db ?? prisma) as unknown as {
        $transaction: <R>(
            fn: (tx: unknown) => Promise<R>,
            options?: Record<string, unknown>,
        ) => Promise<R>;
    };
    if (typeof base.$transaction !== "function") {
        throw new TenantScopeError(
            "tenantTransaction requires a client with $transaction " +
                "(use the interactive-transaction callback form).",
        );
    }
    // The raw `tx` is captured here and never handed to the caller.
    return base.$transaction((rawTx) => callback(tenantTx(rawTx, ctx)));
}

/**
 * Assert that every referenced record exists inside the transaction's tenant.
 * Runs INSIDE the transaction so it cannot go stale before the write.
 */
export async function assertTenantReferencesInTx(
    ctx: TenantContext,
    refs: Array<{ model: string; id: string; label: string }>,
    tx: TenantScopedDb,
): Promise<void> {
    const table = await import("./relations");
    await table.assertTenantReferences(ctx as never, refs as never, tx);
}
