/**
 * Organization lifecycle (Phase 3F, Slice 1).
 *
 * Deactivate / suspend / reactivate a tenant WITHOUT deleting anything.
 *
 * WHY THIS EXISTS
 *   Phase 3E found every `tenantId` FK declared `ON DELETE SET NULL`, so
 *   deleting an organization silently stripped tenant ownership from every row
 *   it owned. Slice 2 of this phase changes those to RESTRICT, which means the
 *   supported way to "switch a tenant off" must be a STATUS change, not a
 *   delete. This module is that supported path.
 *
 * LIFECYCLE SEMANTICS (uses the EXISTING OrganizationStatus enum â€” no new value
 * was needed, and no soft-delete column was introduced)
 *
 *   ACTIVE     Members may use the tenant's APIs, subject to their roles.
 *   SUSPENDED  Ordinary tenant access is blocked. The organization, its
 *              memberships, its roles and ALL of its business records are
 *              preserved untouched. Access is restored by setting ACTIVE again.
 *
 * ENFORCEMENT IS PER REQUEST, NOT PER SESSION
 *   `resolveTenantContext` re-reads `Organization.status` from the database on
 *   every call and refuses anything that is not ACTIVE. A JWT minted before a
 *   suspension therefore loses tenant access immediately; no token revocation
 *   or logout is required. This module does not and cannot weaken that.
 *
 * AUTHORIZATION
 *   There is NO platform-superadmin role in this codebase. `UserRole` is
 *   ADMIN | STAFF and `MembershipRole` is OWNER | ADMIN | STAFF; neither is a
 *   platform operator. Rather than invent one or hand this to ordinary tenant
 *   admins (which would let a tenant suspend a competitor), these functions
 *   REQUIRE an explicit caller-supplied authorization decision and document the
 *   assumption loudly. No HTTP route exposes them until a platform-admin role
 *   is established â€” see docs/tenancy-isolation-3f.md.
 */

import type { PrismaClient } from "@prisma/client";

export type OrganizationLifecycleStatus = "ACTIVE" | "SUSPENDED";

export class OrganizationLifecycleError extends Error {
    readonly status: number;
    constructor(message: string, status = 400) {
        super(message);
        this.name = "OrganizationLifecycleError";
        this.status = status;
    }
}

/**
 * Proof that the caller may manage organization lifecycle.
 *
 * Deliberately a caller-supplied object rather than a role check inside this
 * module: this codebase has no platform-admin concept, so encoding one here
 * would be inventing policy. Whoever wires the HTTP route must construct this
 * from a real, verified authorization decision.
 */
export type LifecycleAuthorization = {
    /** True only when the platform has verified the caller may manage tenants. */
    platformAdmin: boolean;
    /** Reseller acting within its own subtree, if that is how the caller is authorized. */
    resellerId?: string | null;
};

export function assertLifecycleAuthorization(
    authz: LifecycleAuthorization | null | undefined,
): void {
    if (!authz) {
        throw new OrganizationLifecycleError(
            "Organization lifecycle changes require explicit platform authorization.",
            403,
        );
    }
    if (authz.platformAdmin) return;
    if (authz.resellerId) return; // scoped below by the caller
    throw new OrganizationLifecycleError(
        "Only a platform administrator (or a reseller within its own scope) may " +
            "change an organization's lifecycle status.",
        403,
    );
}

/**
 * Organizations a reseller may act on: its own subtree only, excluding itself.
 * A reseller must never control an unrelated tenant.
 */
async function assertWithinResellerScope(
    organizationId: string,
    resellerId: string,
    client: PrismaClient,
): Promise<void> {
    if (organizationId === resellerId) {
        throw new OrganizationLifecycleError(
            "A reseller cannot change its own lifecycle status; that is a platform operation.",
            403,
        );
    }
    const org = await client.organization.findUnique({
        where: { id: organizationId },
        select: { id: true, parentId: true, type: true },
    });
    if (!org) {
        throw new OrganizationLifecycleError(`Organization "${organizationId}" does not exist.`, 404);
    }
    if (org.parentId !== resellerId) {
        throw new OrganizationLifecycleError(
            `Organization "${organizationId}" is not managed by reseller "${resellerId}".`,
            403,
        );
    }
}

export type LifecycleResult = {
    id: string;
    previousStatus: OrganizationLifecycleStatus;
    status: OrganizationLifecycleStatus;
    changed: boolean;
};

/**
 * Suspend or reactivate an organization. Idempotent.
 *
 * Suspending preserves EVERYTHING: memberships, membership roles, and all
 * business records. This function writes exactly one column.
 */
export async function setOrganizationStatus(
    params: {
        organizationId: string;
        status: OrganizationLifecycleStatus;
        authz: LifecycleAuthorization;
        /** Optional audit hook; receives the before/after pair. */
        onChange?: (result: LifecycleResult) => void | Promise<void>;
    },
    client: PrismaClient,
): Promise<LifecycleResult> {
    const { organizationId, status, authz, onChange } = params;
    assertLifecycleAuthorization(authz);

    if (!authz.platformAdmin) {
        await assertWithinResellerScope(organizationId, authz.resellerId!, client);
    }

    const org = await client.organization.findUnique({
        where: { id: organizationId },
        select: { id: true, status: true, type: true },
    });
    if (!org) {
        throw new OrganizationLifecycleError(
            `Organization "${organizationId}" does not exist.`,
            404,
        );
    }

    if (org.status === status) {
        return { id: org.id, previousStatus: org.status, status, changed: false };
    }

    // Only the status column is written. Records and memberships are untouched.
    const updated = await client.organization.update({
        where: { id: org.id },
        data: { status },
        select: { id: true, status: true },
    });

    const result: LifecycleResult = {
        id: updated.id,
        previousStatus: org.status,
        status: updated.status as OrganizationLifecycleStatus,
        changed: true,
    };
    await onChange?.(result);
    return result;
}

export const suspendOrganization = (
    p: Omit<Parameters<typeof setOrganizationStatus>[0], "status">,
    client: PrismaClient,
) => setOrganizationStatus({ ...p, status: "SUSPENDED" }, client);

export const reactivateOrganization = (
    p: Omit<Parameters<typeof setOrganizationStatus>[0], "status">,
    client: PrismaClient,
) => setOrganizationStatus({ ...p, status: "ACTIVE" }, client);

/**
 * Preconditions for converting a tenant's `tenantId` FKs to ON DELETE RESTRICT
 * (Phase 3F Slice 2). Read-only.
 *
 * RESTRICT only blocks DELETION of an organization; it has no effect on
 * suspension, which is why the lifecycle path above is the supported way to
 * switch a tenant off.
 */
export async function assertDeletableOrganization(
    organizationId: string,
    client: PrismaClient,
): Promise<{ ownedRows: Array<{ table: string; count: number }>; total: number }> {
    const rows = await client.$queryRawUnsafe<
        Array<{ table: string; count: number }>
    >(
        `SELECT 'invoices' AS table, count(*)::int AS count FROM invoices WHERE "tenantId" = $1
         UNION ALL SELECT 'invoice_items', count(*)::int FROM invoice_items WHERE "tenantId" = $1
         UNION ALL SELECT 'clients', count(*)::int FROM clients WHERE "tenantId" = $1
         UNION ALL SELECT 'bookings', count(*)::int FROM bookings WHERE "tenantId" = $1`,
        organizationId,
    );
    const owned = rows.filter((r) => r.count > 0);
    return { ownedRows: owned, total: owned.reduce((n, r) => n + r.count, 0) };
}