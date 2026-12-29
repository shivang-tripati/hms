/**
 * Tenant-scoped user administration (Phase 3U-P10).
 *
 * Users are platform identities, but WHO may administer them is a tenant
 * decision. All checks here use the active tenant's OrganizationMembership;
 * the legacy global User.role is not consulted for authorization.
 */

import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import type { MembershipRole, VerifiedTenantContext } from "./context";
import { RouteTenantError } from "./route";

/** The only user fields that may leave the server. Never add password fields. */
export const TENANT_USER_SELECT = {
    id: true,
    name: true,
    email: true,
    isActive: true,
    createdAt: true,
} satisfies Prisma.UserSelect;

export type TenantUserRecord = Prisma.UserGetPayload<{ select: typeof TENANT_USER_SELECT }>;

export type TenantUser = TenantUserRecord & { role: MembershipRole };

/** OWNER and ADMIN may administer users; STAFF may not. */
export function assertUserAdmin(ctx: VerifiedTenantContext): void {
    if (ctx.role !== "OWNER" && ctx.role !== "ADMIN") {
        throw new RouteTenantError("Forbidden", 403);
    }
}

/**
 * Delete an identity row. The membership cascade is enforced by the schema FK,
 * so this stays a single atomic statement.
 */
export async function deleteTenantUser(userId: string): Promise<void> {
    await prisma.user.delete({ where: { id: userId } });
}

/** Return the target's membership in this tenant, or null if it is not a member. */
export async function findTenantUser(userId: string, organizationId: string) {
    return prisma.organizationMembership.findUnique({
        where: { userId_organizationId: { userId, organizationId } },
        select: {
            role: true,
            user: { select: TENANT_USER_SELECT },
        },
    });
}

/**
 * A user shared with another organization is visible here only if they are a
 * member, but global profile/password/deactivation changes would affect the
 * other tenant. Refuse those mutations rather than silently crossing tenants.
 */
export async function assertUserHasNoOtherMemberships(
    userId: string,
    organizationId: string,
): Promise<void> {
    const other = await prisma.organizationMembership.findFirst({
        where: { userId, organizationId: { not: organizationId } },
        select: { id: true },
    });
    if (other) {
        throw new RouteTenantError(
            "User belongs to another organization and cannot be modified from this tenant",
            409,
        );
    }
}

export function toTenantUser(user: TenantUserRecord, role: MembershipRole): TenantUser {
    return { ...user, role };
}
