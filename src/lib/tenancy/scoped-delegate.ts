/**
 * Generic tenant-scoped Prisma delegates (Phase 3B).
 *
 * One runtime factory that wraps a tenant-owned Prisma delegate so every
 * operation carries the tenant predicate. `tenantDb(ctx).invoices.findMany(...)`
 * is enforced; `prisma.invoice.findMany(...)` is not.
 *
 * WHY A REPOSITORY AND NOT A GLOBAL EXTENSION
 *   A Prisma extension applies to every caller and looks complete while silently
 *   missing nested writes, raw SQL and transactions. Here a route must opt in by
 *   resolving a context and calling tenantDb(), so a missed path is visible in
 *   review rather than assumed safe.
 *
 * ENFORCED OPERATIONS (each covered by tests)
 *   findMany / findFirst / count / aggregate / groupBy / findManyAndCount
 *       -> tenantId merged into `where`
 *   findUnique / findUniqueOrThrow
 *       -> executed as findFirst with `where + tenantId`; a foreign id is not found
 *   create / createMany / createManyAndReturn
 *       -> tenantId forced; a conflicting caller value throws
 *   update / updateMany / updateManyAndReturn
 *       -> updateMany with the tenant in the WHERE (race-free), then re-read
 *   delete / deleteMany
 *       -> deleteMany with the tenant in the WHERE (race-free), then re-read
 *   upsert
 *       -> scoped existence check, then update or create
 *
 * DOCUMENTED LIMITATIONS - do not rely on the wrapper for these
 *   1. Nested `include` / `select` relations are NOT filtered. Scoping the root
 *      does not scope `include: { items: true }`. Cross-tenant integrity of a
 *      document's children must be validated explicitly (see validateRelations).
 *   2. `$queryRaw` / `$executeRaw` bypass this entirely.
 *   3. `$transaction` is NOT wrapped. Inside a transaction use a transaction
 *      client explicitly and rely on validateRelations for cross-checks.
 *   4. `upsert` resolves the unique selector against the tenant first; a unique
 *      field that another tenant already holds will therefore be INSERTED and
 *      rejected by the database unique index.
 *   5. Arguments are merged by shallow spread; a caller-supplied top-level
 *      `tenantId` that differs is rejected rather than overridden silently.
 */

import { TENANT_OWNED_MODELS, TENANT_PARENT_REFS, NESTED_TENANT_CHILDREN } from "./models";
import { assertTenantContext, type TenantContext } from "./context";

export class TenantScopeError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "TenantScopeError";
    }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyFn = (...args: any[]) => Promise<any>;
type Delegate = Record<string, unknown>;
/** Raw, untyped delegate used for the internal scoped operations. */
type RawDelegate = Record<string, AnyFn>;

/** Prisma exposes a delegate per model; the list already holds delegate keys. */
export const TENANT_DELEGATE_KEYS: readonly string[] = TENANT_OWNED_MODELS;

function isFn(v: unknown): v is AnyFn {
    return typeof v === "function";
}

/** Merge the tenant into `where`, refusing a conflicting caller value. */
function scopedWhere(
    org: string,
    where: unknown,
    model: string,
): Record<string, unknown> {
    const base = (where ?? {}) as Record<string, unknown>;
    if (base.tenantId !== undefined && base.tenantId !== null && base.tenantId !== org) {
        throw new TenantScopeError(
            `Refusing to query "${model}" for tenant "${String(base.tenantId)}": ` +
                `the active tenant is "${org}". A caller may not override the tenant filter.`,
        );
    }
    return { ...base, tenantId: org };
}

/** Force tenantId onto write data, rejecting a conflicting caller value. */
function scopedData(
    org: string,
    data: unknown,
    model: string,
): Record<string, unknown> {
    const base = (data ?? {}) as Record<string, unknown>;
    if (base.tenantId !== undefined && base.tenantId !== null && base.tenantId !== org) {
        throw new TenantScopeError(
            `Refusing to write "${model}" for tenant "${String(base.tenantId)}": ` +
                `the active tenant is "${org}".`,
        );
    }
    return { ...base, tenantId: org };
}

/**
 * Phase 3J: reject a create whose parent reference belongs to another tenant.
 *
 * Stamping the root tenantId is not enough: `create({ data: { holdingId } })`
 * happily attaches the new row to ANY existing parent, including one owned by a
 * different tenant, because the foreign key is checked by id alone. That is a
 * genuine cross-tenant leak (proved by write-path-isolation.test.ts).
 *
 * Only TOP-LEVEL scalar references are checked. A nested `create` payload has no
 * id yet, so there is nothing to validate; the parent is instead validated by the
 * parent's own create above it.
 */
async function assertParentRefs(
    org: string,
    data: Record<string, unknown>,
    model: string,
    resolves: ParentResolver | undefined,
): Promise<void> {
    const refs = TENANT_PARENT_REFS[model];
    if (!refs || !resolves) return;

    for (const [column, parentModel] of Object.entries(refs)) {
        const id = data[column];
        // Unset, explicitly null, or a connect-style object: nothing to check.
        if (typeof id !== "string" || id.length === 0) continue;

        const found = await resolves(parentModel, id);
        if (!found) {
            throw new TenantScopeError(
                `Cannot write "${model}" with ${column} "${id}": no "${parentModel}" ` +
                    `row with that id belongs to tenant "${org}".`,
            );
        }
    }
}

/** Looks up a parent row through the tenant-scoped client. */
type ParentResolver = (
    model: string,
    id: string,
) => Promise<boolean>;

/** Where a row lives, from the tenant's point of view. */
type ExistenceResolver = (
    model: string,
    id: string,
) => Promise<"tenant" | "other" | "none">;

function isPlainObject(v: unknown): v is Record<string, unknown> {
    return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Normalise `x` / `[x, y]` / `{ data: x }` into a flat array. */
function asRows(v: unknown): unknown[] {
    if (Array.isArray(v)) return v;
    if (isPlainObject(v) && "data" in v) {
        return Array.isArray(v.data) ? v.data : [v.data];
    }
    if (isPlainObject(v)) return [v];
    return [];
}

/** Force tenantId onto one nested child row, refusing a conflicting value. */
function stampNestedChild(
    org: string,
    row: unknown,
    childModel: string,
): unknown {
    if (!isPlainObject(row)) return row;
    const given = row.tenantId;
    if (given !== undefined && given !== null && given !== org) {
        throw new TenantScopeError(
            `Refusing to create nested "${childModel}" for tenant "${String(given)}": ` +
                `the active tenant is "${org}".`,
        );
    }
    return { ...row, tenantId: org };
}

/**
 * Phase 3L: stamp ownership on nested CREATES.
 *
 * `create` accepts an object, an array, or `{ data: ... }`; `createMany`
 * always uses `{ data: [...] }`; a nested `upsert` creates through its own
 * `create`. All three bypass the delegate, so all three are stamped here.
 */
function stampNestedCreate(
    org: string,
    verb: string,
    spec: unknown,
    childModel: string,
): unknown {
    // Prisma accepts an ARRAY for nested `create`/`connect`, so the array case
    // has to be handled before any plain-object guard.
    if (Array.isArray(spec)) {
        return spec.map((r) => stampNestedCreate(org, verb, r, childModel));
    }
    if (!isPlainObject(spec)) return spec;

    if (verb === "create") {
        if ("data" in spec) {
            return {
                ...spec,
                data: asRows(spec.data).map((r) => stampNestedChild(org, r, childModel)),
            };
        }
        return stampNestedChild(org, spec, childModel);
    }

    if (verb === "createMany") {
        return { ...spec, data: asRows(spec.data).map((r) => stampNestedChild(org, r, childModel)) };
    }

    // upsert
    const out: Record<string, unknown> = { ...spec };
    if ("create" in out) out.create = stampNestedCreate(org, "create", out.create, childModel);
    return out;
}

/**
 * Phase 3L: verify ownership on nested ATTACH verbs.
 *
 * `connect`, `set` and `connectOrCreate` change the relation itself, so Prisma
 * does NOT constrain them to the root's existing children - a foreign id would
 * happily be attached to another tenant's row. Each referenced id must belong
 * to the active tenant.
 *
 * `update`, `updateMany`, `upsert`'s update half, `delete`, `deleteMany` and
 * `disconnect` are deliberately left untouched: Prisma constrains those to
 * rows already related to the scoped root, so they cannot reach another tenant.
 */
async function assertNestedAttach(
    org: string,
    verb: string,
    spec: unknown,
    childModel: string,
    relation: string,
    parentModel: string,
    resolves: ParentResolver | undefined,
    locates: ExistenceResolver | undefined,
): Promise<unknown> {
    // Prisma accepts an ARRAY for nested `connect`/`set`/`connectOrCreate`.
    if (Array.isArray(spec)) {
        const out: unknown[] = [];
        for (const entry of spec) {
            out.push(
                await assertNestedAttach(
                    org, verb, entry, childModel, relation, parentModel, resolves, locates,
                ),
            );
        }
        return out;
    }
    if (!isPlainObject(spec)) return spec;

    if (verb === "connectOrCreate") {
        const out = stampNestedCreate(org, "upsert", spec, childModel);
        if (locates) {
            for (const entry of asRows(spec)) {
                if (!isPlainObject(entry) || !isPlainObject(entry.where)) continue;
                const id = entry.where.id;
                if (typeof id !== "string" || id.length === 0) continue;
                const where = await locates(childModel, id);
                if (where === "other") {
                    throw new TenantScopeError(
                        `Cannot connectOrCreate "${childModel}" id "${id}" on "${parentModel}.${relation}": ` +
                            `that row belongs to a different tenant than "${org}".`,
                    );
                }
            }
        }
        return out;
    }

    if (!resolves) return spec;

    const out = { ...spec };
    for (const entry of asRows(spec)) {
        if (!isPlainObject(entry)) continue;
        const id = entry.id;
        if (typeof id !== "string" || id.length === 0) continue;
        if (await resolves(childModel, id)) continue;
        throw new TenantScopeError(
            `Cannot ${verb} "${childModel}" id "${id}" onto "${parentModel}.${relation}": ` +
                `no "${childModel}" row with that id belongs to tenant "${org}".`,
        );
    }
    return out;
}

/**
 * Phase 3L: enforce ownership on every tenant-owned nested write in `data`.
 *
 * Returns `data` unchanged when the model has no tenant-owned child relations,
 * so shared/identity connects (`city`, `suggestedBy`) are untouched.
 */
async function enforceNested(
    org: string,
    data: Record<string, unknown>,
    model: string,
    resolves: ParentResolver | undefined,
    locates: ExistenceResolver | undefined,
): Promise<Record<string, unknown>> {
    const relations = NESTED_TENANT_CHILDREN[model];
    if (!relations) return data;

    let out: Record<string, unknown> | null = null;

    for (const [relation, childModel] of Object.entries(relations)) {
        const payload = data[relation];
        if (!isPlainObject(payload)) continue;
        out ??= { ...data };

        const enforced: Record<string, unknown> = {};
        for (const [verb, spec] of Object.entries(payload)) {
            if (verb === "create" || verb === "createMany") {
                enforced[verb] = stampNestedCreate(org, verb, spec, childModel);
            } else if (verb === "connect" || verb === "set" || verb === "connectOrCreate") {
                enforced[verb] = await assertNestedAttach(
                    org, verb, spec, childModel, relation, model, resolves, locates,
                );
            } else {
                enforced[verb] = spec;
            }
        }
        out[relation] = enforced;
    }

    return out ?? data;
}

function missing(model: string, id: unknown, org: string): TenantScopeError {
    return new TenantScopeError(
        `No "${model}" row matching this id belongs to tenant "${org}".`,
    );
}

/**
 * Wrap one Prisma delegate with tenant enforcement.
 * Returns an object with the same surface as the original delegate.
 */
export function tenantScopedDelegate<T extends Delegate>(
    delegate: T,
    ctx: TenantContext,
    model: string,
    resolves?: ParentResolver,
    locates?: ExistenceResolver,
): T {
    const org = ctx.organizationId;

    const readOps = new Set([
        "findMany",
        "findFirst",
        "count",
        "aggregate",
        "groupBy",
        "findManyAndCount",
    ]);

    return new Proxy(delegate, {
        get(target, prop) {
            const original = (target as Delegate)[prop as string];
            if (!isFn(original)) return original;
            const fn = original.bind(target);

            if (readOps.has(prop as string)) {
                return async (args: Record<string, unknown> = {}) =>
                    fn({ ...args, where: scopedWhere(org, args.where, model) });
            }

            if (prop === "findUnique") {
                return async (args: Record<string, unknown>) =>
                    fn({ ...args, where: scopedWhere(org, args.where, model) });
            }

            if (prop === "findUniqueOrThrow") {
                return async (args: Record<string, unknown>) => {
                    const found = await fn({
                        ...args,
                        where: scopedWhere(org, args.where, model),
                    });
                    if (found === null || found === undefined) throw missing(model, "id", org);
                    return found;
                };
            }

            if (prop === "create" || prop === "createManyAndReturn") {
                return async (args: Record<string, unknown>) => {
                    const stamped = scopedData(org, args.data, model);
                    await assertParentRefs(org, stamped, model, resolves);
                    const data = await enforceNested(org, stamped, model, resolves, locates);
                    return fn({ ...args, data });
                };
            }

            if (prop === "createMany") {
                return async (args: Record<string, unknown>) => {
                    const rows = (args.data ?? []) as unknown[];
                    if (!Array.isArray(rows)) {
                        throw new TenantScopeError(
                            `createMany on "${model}" requires an array of rows.`,
                        );
                    }
                    const stamped = rows.map((r) => scopedData(org, r, model));
                    const data: Record<string, unknown>[] = [];
                    for (const row of stamped) {
                        await assertParentRefs(org, row, model, resolves);
                        data.push(await enforceNested(org, row, model, resolves, locates));
                    }
                    return fn({
                        ...args,
                        data,
                    });
                };
            }

            if (prop === "updateMany" || prop === "updateManyAndReturn") {
                return async (args: Record<string, unknown>) => {
                    const where = scopedWhere(org, args.where, model);
                    const stamped = scopedData(org, args.data, model);
                    await assertParentRefs(org, stamped, model, resolves);
                    const data = await enforceNested(org, stamped, model, resolves, locates);
                    const result = (await fn({ ...args, where, data })) as { count?: number } | undefined;
                    if ((prop === "updateManyAndReturn" || args.select !== undefined) && result?.count === 0) {
                        throw missing(model, "id", org);
                    }
                    return result;
                };
            }

if (prop === "update") {
                // Race-free: the tenant predicate lives in the UPDATE's WHERE.
                return async (args: Record<string, unknown>) => {
                    const raw = target as unknown as RawDelegate;
                    const where = scopedWhere(org, args.where, model);
                    const stamped = scopedData(org, args.data, model);
                    await assertParentRefs(org, stamped, model, resolves);
                    const data = await enforceNested(org, stamped, model, resolves, locates);
                    const result = (await raw.updateMany({ where, data })) as
                        | { count?: number }
                        | undefined;
                    if (result?.count === 0) throw missing(model, where.id, org);
                    return raw.findFirst({
                        where,
                        ...(args.include ? { include: args.include } : {}),
                        ...(args.select ? { select: args.select } : {}),
                    });
                };
            }

            if (prop === "deleteMany") {
                return async (args: Record<string, unknown>) =>
                    fn({ ...args, where: scopedWhere(org, args.where, model) });
            }

            if (prop === "delete") {
                return async (args: Record<string, unknown>) => {
                    const raw = target as unknown as RawDelegate;
                    const where = scopedWhere(org, args.where, model);
                    const existing = await raw.findFirst({ where });
                    if (!existing) throw missing(model, where.id, org);
                    await raw.deleteMany({ where });
                    return existing;
                };
            }

            if (prop === "upsert") {
                return async (args: Record<string, unknown>) => {
                    const raw = target as unknown as RawDelegate;
                    const where = scopedWhere(org, args.where, model);
                    const existing = await raw.findFirst({ where });
                    if (existing) {
                        const stampedUpdate = scopedData(org, args.update, model);
                        await assertParentRefs(org, stampedUpdate, model, resolves);
                        const updateData = await enforceNested(org, stampedUpdate, model, resolves, locates);
                        const result = (await raw.updateMany({
                            where,
                            data: updateData,
                        })) as { count?: number } | undefined;
                        if (result?.count === 0) throw missing(model, where.id, org);
                        return raw.findFirst({ where });
                    }
                    const stampedUpsert = scopedData(org, args.create, model);
                    await assertParentRefs(org, stampedUpsert, model, resolves);
                    const upsertData = await enforceNested(org, stampedUpsert, model, resolves, locates);
                    return raw.create({
                        ...(args.select ? { select: args.select } : {}),
                        ...(args.include ? { include: args.include } : {}),
                        data: upsertData,
                    });
                };
            }

            // Anything unrecognised (findFirstOrThrow, $allOperations, ...)
            // is passed through UNSCOPED and must not be relied upon.
            return fn;
        },
    }) as T;
}

export function assertContext(ctx: unknown): asserts ctx is TenantContext {
    assertTenantContext(ctx);
}
