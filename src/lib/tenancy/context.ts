/**
 * Tenant context resolution (Phase 3A).
 *
 * LIMITATIONS - read before relying on this:
 *   * This RESOLVES a tenant. It does NOT enforce tenant scoping. Only the code
 *     paths migrated in Phase 3A (CompanySettings) actually filter by it.
 *   * The session/JWT contract is unchanged. There is no tenant selector and no
 *     multi-tenant session flow, so "active tenant" == "the user's only active
 *     tenant membership". A user with two memberships is an ERROR, not a guess.
 *   * A user belonging to several tenants is an error, not an automatic pick.
 *
 * SECURITY DESIGN
 *   A context is only ever produced by this module and carries a non-exportable
 *   brand. Passing a bare string where a context is expected is a compile-time
 *   error, so a client-supplied tenant id cannot be used as authorization.
 *   Nothing here reads headers, query parameters, cookies or request bodies.
 */

import type { PrismaClient } from "@prisma/client";
import { prisma } from "@/lib/db";

export class TenantContextError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "TenantContextError";
    }
}

export class NotAuthenticatedError extends TenantContextError {
    constructor() {
        super("Not authenticated: no user in session.");
        this.name = "NotAuthenticatedError";
    }
}

export class NoTenantMembershipError extends TenantContextError {
    constructor(userId: string) {
        super(`User "${userId}" has no membership in an active TENANT organization.`);
        this.name = "NoTenantMembershipError";
    }
}

export class AmbiguousTenantMembershipError extends TenantContextError {
    constructor(userId: string, count: number) {
        super(
            `User "${userId}" belongs to ${count} active tenants. ` +
                `Refusing to guess. Tenant selection is not implemented yet.`,
        );
        this.name = "AmbiguousTenantMembershipError";
    }
}

export class NotATenantError extends TenantContextError {
    constructor(organizationId: string, type: string) {
        super(`Organization "${organizationId}" is a ${type}, not a TENANT.`);
        this.name = "NotATenantError";
    }
}

export class OrganizationNotActiveError extends TenantContextError {
    constructor(organizationId: string, status: string) {
        super(`Organization "${organizationId}" is ${status} and cannot be used.`);
        this.name = "OrganizationNotActiveError";
    }
}

/**
 * Brand. Not exported: code outside this module cannot construct a context by
 * hand, so `tenantDb(rawString)` is a type error rather than a silent breach.
 */
const VERIFIED = Symbol.for("hms.verifiedTenantContext");

export type MembershipRole = "OWNER" | "ADMIN" | "STAFF";

/** A tenant proven to belong to a specific authenticated user. */
export type VerifiedTenantContext = {
    readonly [VERIFIED]: true;
    readonly kind: "user-membership";
    userId: string;
    organizationId: string;
    role: MembershipRole;
    organizationName: string;
    slug: string;
    resellerId: string | null;
};

/**
 * A tenant derived from an existing record rather than from a session. Used by
 * document routes (invoice print, receipt print, annexure) that render a
 * specific business document. This scopes DATA; it is not authorization - those
 * routes remain unauthenticated pending Phase 0 hardening.
 */
export type RecordTenantContext = {
    readonly [VERIFIED]: true;
    readonly kind: "record-derived";
    organizationId: string;
};

export type TenantContext = VerifiedTenantContext | RecordTenantContext;

type TenantContextClient = Pick<PrismaClient, "organization" | "organizationMembership">;

const DEFAULT_CLIENT = prisma as unknown as TenantContextClient;

/** Runtime guard for callers coming from plain JS. */
export function isTenantContext(value: unknown): value is TenantContext {
    return (
        typeof value === "object" &&
        value !== null &&
        (value as Record<symbol, unknown>)[VERIFIED] === true
    );
}

export function assertTenantContext(ctx: unknown): asserts ctx is TenantContext {
    if (!isTenantContext(ctx)) {
        throw new TenantContextError(
            "A verified tenant context is required. Obtain one from " +
                "resolveTenantContext / resolveTenantContextFromSession / " +
                "tenantContextFromRecord. Raw tenant ids are not accepted.",
        );
    }
}

/**
 * Resolve the tenant for an authenticated user.
 *
 * @param userId MUST come from the server-side session, never from the request.
 */
export async function resolveTenantContext(
    userId: string,
    client: TenantContextClient = DEFAULT_CLIENT,
): Promise<VerifiedTenantContext> {
    if (!userId) throw new NotAuthenticatedError();

    const memberships = await client.organizationMembership.findMany({
        where: { userId, organization: { type: "TENANT", status: "ACTIVE" } },
        select: {
            role: true,
            organization: {
                select: { id: true, name: true, slug: true, type: true, status: true, parentId: true },
            },
        },
    });

    if (memberships.length === 0) throw new NoTenantMembershipError(userId);

    for (const m of memberships) {
        // Defence in depth: the query filters on type, but corrupt data must
        // still fail loudly rather than silently produce a context.
        if (m.organization.type !== "TENANT") {
            throw new NotATenantError(m.organization.id, m.organization.type);
        }
        if (m.organization.status !== "ACTIVE") {
            throw new OrganizationNotActiveError(m.organization.id, m.organization.status);
        }
    }

    if (memberships.length > 1) {
        throw new AmbiguousTenantMembershipError(userId, memberships.length);
    }

    const { role, organization } = memberships[0];
    return {
        [VERIFIED]: true,
        kind: "user-membership",
        userId,
        organizationId: organization.id,
        role,
        organizationName: organization.name,
        slug: organization.slug,
        resellerId: organization.parentId,
    };
}

/**
 * Resolve from a NextAuth session. Only `session.user.id` is read; any other
 * session field (including a client-injected `tenantId`) is ignored.
 */
export async function resolveTenantContextFromSession(
    session: { user?: { id?: string | null } | null } | null | undefined,
    client: TenantContextClient = DEFAULT_CLIENT,
): Promise<VerifiedTenantContext> {
    const userId = session?.user?.id;
    if (!userId) throw new NotAuthenticatedError();
    return resolveTenantContext(userId, client);
}

/**
 * Derive a tenant from an existing record's own tenantId.
 *
 * The record id itself comes from the request, so this is DATA scoping, not
 * authorization: it guarantees the settings shown belong to the same tenant as
 * the document, and nothing more.
 *
 * @throws when the record has no tenantId yet (pre-tenancy data).
 */
export async function tenantContextFromRecord(
    recordTenantId: string | null | undefined,
    recordLabel: string,
    client: TenantContextClient = DEFAULT_CLIENT,
): Promise<RecordTenantContext> {
    if (!recordTenantId) {
        throw new TenantContextError(
            `${recordLabel} has no tenantId, so its settings cannot be resolved. ` +
                `This record predates tenancy or was written without a tenant.`,
        );
    }

    const org = await client.organization.findUnique({
        where: { id: recordTenantId },
        select: { id: true, type: true, status: true },
    });
    if (!org) {
        throw new TenantContextError(
            `${recordLabel} references unknown organization "${recordTenantId}".`,
        );
    }
    if (org.type !== "TENANT") {
        throw new NotATenantError(org.id, org.type);
    }
    if (org.status !== "ACTIVE") {
        throw new OrganizationNotActiveError(org.id, org.status);
    }

    return { [VERIFIED]: true, kind: "record-derived", organizationId: org.id };
}

/** Membership list for a user - does not throw on zero or many. */
export async function listUserTenantMemberships(
    userId: string,
    client: TenantContextClient = DEFAULT_CLIENT,
) {
    return client.organizationMembership.findMany({
        where: { userId, organization: { type: "TENANT" } },
        select: {
            role: true,
            organization: { select: { id: true, name: true, slug: true, status: true } },
        },
    });
}