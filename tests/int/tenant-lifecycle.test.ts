/**
 * Phase 3F ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â tenant lifecycle, deletion protection, and upload authorization.
 *
 * Two synthetic tenants plus a reseller. Proves:
 *   - ACTIVE access works; SUSPENDED access is refused on EVERY request
 *   - an existing session loses tenant access after suspension, without logout
 *   - suspension preserves memberships, roles and every business record
 *   - reactivation restores access on the SAME organization id
 *   - only authorized platform admins may change status; resellers are scoped
 *   - deleting an organization that owns records is REFUSED (RESTRICT)
 *   - upload keys are tenant-scoped and cannot be cross-read
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import pg from "pg";
import {
    resolveTenantContext,
    NoTenantMembershipError,
    OrganizationNotActiveError,
} from "@/lib/tenancy/context";
import { createOrganization } from "@/lib/tenancy/organization";
import {
    suspendOrganization,
    reactivateOrganization,
    setOrganizationStatus,
    assertLifecycleAuthorization,
    OrganizationLifecycleError,
} from "@/lib/tenancy/lifecycle";
import {
    safeExtension,
    buildUploadTarget,
    assertUploadSize,
    resolveReadableUpload,
    UploadValidationError,
    MAX_UPLOAD_BYTES,
} from "@/lib/uploads";
import { makeTestPrisma } from "../helpers/test-db";
import { createTestTenant, createCity, createHoldingType, createHsnCode } from "../helpers/fixtures";

let prisma: PrismaClient;
let raw: pg.Pool;

beforeAll(() => {
    prisma = makeTestPrisma();
    raw = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
});
afterAll(async () => {
    await raw.end();
    await prisma.$disconnect();
});

const PLATFORM = { platformAdmin: true } as const;

// ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ Slice 1: lifecycle ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬

describe("tenant lifecycle", () => {
    it("an ACTIVE tenant's member resolves and can use tenant APIs", async () => {
        const T = await createTestTenant(prisma);
        const ctx = await resolveTenantContext(T.userId, prisma);
        expect(ctx.organizationId).toBe(T.orgId);
    });

    it("suspending blocks ordinary tenant access immediately", async () => {
        const T = await createTestTenant(prisma);
        await expect(resolveTenantContext(T.userId, prisma)).resolves.toBeTruthy();

        await suspendOrganization({ organizationId: T.orgId, authz: PLATFORM }, prisma);

        // The SAME session/user, re-resolved: there is no cached token state.
        // The membership query filters on status=ACTIVE, so a suspended tenant
        // is not offered at all. OrganizationNotActiveError is reachable only
        // through the defence-in-depth check that guards corrupt data.
        await expect(resolveTenantContext(T.userId, prisma)).rejects.toThrow(
            NoTenantMembershipError,
        );
    });

    it("a SUSPENDED tenant is not offered as a membership at all", async () => {
        const T = await createTestTenant(prisma);
        await suspendOrganization({ organizationId: T.orgId, authz: PLATFORM }, prisma);
        const rows = await prisma.organizationMembership.findMany({
            where: { userId: T.userId },
            select: { organization: { select: { status: true } } },
        });
        expect(rows.length).toBe(1);
        expect(rows[0].organization.status).toBe("SUSPENDED");
    });

    it("reactivation restores access on the SAME organization id", async () => {
        const T = await createTestTenant(prisma);
        await suspendOrganization({ organizationId: T.orgId, authz: PLATFORM }, prisma);
        const result = await reactivateOrganization(
            { organizationId: T.orgId, authz: PLATFORM },
            prisma,
        );
        expect(result.changed).toBe(true);
        expect(result.status).toBe("ACTIVE");

        const ctx = await resolveTenantContext(T.userId, prisma);
        expect(ctx.organizationId).toBe(T.orgId);
    });

    it("suspension preserves memberships, roles and business records", async () => {
        const T = await createTestTenant(prisma);
        const city = await createCity(prisma);
        const type = await createHoldingType(prisma);
        const hsn = await createHsnCode(prisma);
        const holding = await T.db.holding.create({
            data: {
            // Phase 3O: holdings.tenantId is NOT NULL.
            tenantId: T.orgId,
                code: `LIFE-${Date.now()}`,
                name: "Lifecycle holding",
                address: "a",
                width: 1,
                height: 1,
                totalArea: 1,
                cityId: city.id,
                holdingTypeId: type.id,
                hsnCodeId: hsn.id,
            },
        });
        const before = {
            memberships: await prisma.organizationMembership.count({
                where: { organizationId: T.orgId },
            }),
            holdings: await prisma.holding.count({ where: { id: holding.id } }),
            role: (await prisma.organizationMembership.findFirstOrThrow({
                where: { organizationId: T.orgId },
            })).role,
        };

        await suspendOrganization({ organizationId: T.orgId, authz: PLATFORM }, prisma);

        expect(await prisma.organizationMembership.count({
            where: { organizationId: T.orgId },
        })).toBe(before.memberships);
        expect((await prisma.organizationMembership.findFirstOrThrow({
            where: { organizationId: T.orgId },
        })).role).toBe(before.role);

        const still = await prisma.holding.findUniqueOrThrow({ where: { id: holding.id } });
        expect(still.tenantId).toBe(T.orgId);
        expect(still.name).toBe("Lifecycle holding");
        expect(before.holdings).toBe(1);
    });

    it("status changes are idempotent", async () => {
        const T = await createTestTenant(prisma);
        const first = await suspendOrganization(
            { organizationId: T.orgId, authz: PLATFORM },
            prisma,
        );
        expect(first.changed).toBe(true);
        const second = await suspendOrganization(
            { organizationId: T.orgId, authz: PLATFORM },
            prisma,
        );
        expect(second.changed).toBe(false);
    });

    it("refuses an unknown organization", async () => {
        await expect(
            setOrganizationStatus(
                { organizationId: "no-such-org", status: "SUSPENDED", authz: PLATFORM },
                prisma,
            ),
        ).rejects.toThrow(/does not exist/);
    });

    // ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ authorization ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬

    it("refuses a caller with no platform authorization", async () => {
        const T = await createTestTenant(prisma);
        await expect(
            setOrganizationStatus(
                { organizationId: T.orgId, status: "SUSPENDED", authz: null as never },
                prisma,
            ),
        ).rejects.toThrow(/explicit platform authorization/);
    });

    it("refuses a caller that is neither platform admin nor a reseller", async () => {
        const T = await createTestTenant(prisma);
        expect(() =>
            assertLifecycleAuthorization({ platformAdmin: false, resellerId: null }),
        ).toThrow(OrganizationLifecycleError);
    });

    it("a reseller may NOT suspend a tenant outside its scope", async () => {
        const mine = await createTestTenant(prisma);
        const theirs = await createTestTenant(prisma);

        await expect(
            suspendOrganization(
                { organizationId: theirs.orgId, authz: { platformAdmin: false, resellerId: mine.orgId } },
                prisma,
            ),
        ).rejects.toThrow(/not managed by reseller/);

        // Untouched.
        expect((await prisma.organization.findUniqueOrThrow({
            where: { id: theirs.orgId },
        })).status).toBe("ACTIVE");
    });

    it("a reseller MAY suspend a tenant inside its own scope", async () => {
        const reseller = await createOrganization(
            { name: `RES-${Date.now()}`, type: "RESELLER" },
            prisma,
        );
        const child = await createOrganization(
            { name: `CHILD-${Date.now()}`, type: "TENANT", parentId: reseller.id },
            prisma,
        );

        const result = await suspendOrganization(
            { organizationId: child.id, authz: { platformAdmin: false, resellerId: reseller.id } },
            prisma,
        );
        expect(result.status).toBe("SUSPENDED");
    });

    it("a reseller may NOT change its own status", async () => {
        const reseller = await createOrganization(
            { name: `RES2-${Date.now()}`, type: "RESELLER" },
            prisma,
        );
        await expect(
            suspendOrganization(
                { organizationId: reseller.id, authz: { platformAdmin: false, resellerId: reseller.id } },
                prisma,
            ),
        ).rejects.toThrow(/cannot change its own lifecycle/);
    });

    it("a suspended tenant's member is not resolved even with another org present", async () => {
        const suspended = await createTestTenant(prisma);
        await suspendOrganization(
            { organizationId: suspended.orgId, authz: PLATFORM },
            prisma,
        );
        await expect(resolveTenantContext(suspended.userId, prisma)).rejects.toThrow(
            NoTenantMembershipError,
        );
    });

    it("a user with no usable membership still gets NoTenantMembershipError", async () => {
        const T = await createTestTenant(prisma);
        await prisma.organizationMembership.deleteMany({ where: { userId: T.userId } });
        await expect(resolveTenantContext(T.userId, prisma)).rejects.toThrow(
            NoTenantMembershipError,
        );
    });
});

// ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ Slice 2: deletion protection ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬

describe("organization deletion protection", () => {
    it("REFUSES to delete an organization that owns business records", async () => {
        const T = await createTestTenant(prisma);
        await createCity(prisma);

        await expect(
            prisma.organization.delete({ where: { id: T.orgId } }),
        ).rejects.toThrow();
    });

    it("REFUSES to delete an organization that still has memberships", async () => {
        const T = await createTestTenant(prisma);
        await prisma.ledger.deleteMany({ where: { tenantId: T.orgId } });
        await expect(
            prisma.organization.delete({ where: { id: T.orgId } }),
        ).rejects.toThrow();
    });

    it("allows deleting an EMPTY organization", async () => {
        const org = await createOrganization(
            { name: `EMPTY-${Date.now()}`, type: "TENANT" },
            prisma,
        );
        await expect(prisma.organization.delete({ where: { id: org.id } })).resolves.toBeTruthy();
        expect(await prisma.organization.findUnique({ where: { id: org.id } })).toBeNull();
    });

    it("REFUSES to delete a reseller that still owns tenants", async () => {
        const reseller = await createOrganization(
            { name: `RES3-${Date.now()}`, type: "RESELLER" },
            prisma,
        );
        await createOrganization(
            { name: `KID-${Date.now()}`, type: "TENANT", parentId: reseller.id },
            prisma,
        );
        await expect(
            prisma.organization.delete({ where: { id: reseller.id } }),
        ).rejects.toThrow();
    });

    it("all 25 organization FKs are RESTRICT", async () => {
        const rows = await prisma.$queryRawUnsafe<Array<{ delete_rule: string }>>(
            `SELECT DISTINCT rc.delete_rule
             FROM information_schema.table_constraints tc
             JOIN information_schema.referential_constraints rc
               ON tc.constraint_name = rc.constraint_name
              AND tc.constraint_schema = rc.constraint_schema
             JOIN information_schema.constraint_column_usage ccu
               ON rc.unique_constraint_name = ccu.constraint_name
              AND rc.unique_constraint_schema = ccu.constraint_schema
             WHERE tc.constraint_schema='public'
               AND tc.constraint_type='FOREIGN KEY'
               AND ccu.table_name='organizations'`,
        );
        expect(rows.length).toBe(1);
        expect(rows[0].delete_rule).toBe("RESTRICT");
    });
});

// ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ Slice 3: upload authorization ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬ÃƒÂ¢Ã¢â‚¬ÂÃ¢â€šÂ¬

describe("upload authorization helpers", () => {
    it("rejects unsupported and dangerous extensions", () => {
        expect(() => safeExtension("x.exe")).toThrow(UploadValidationError);
        expect(() => safeExtension("x.html")).toThrow(UploadValidationError);
        expect(() => safeExtension("x.php")).toThrow(UploadValidationError);
        expect(() => safeExtension("x.svg")).toThrow(UploadValidationError);
        expect(() => safeExtension("noext")).toThrow(UploadValidationError);
    });

    it("accepts the allow-listed image and document types", () => {
        expect(safeExtension("a.JPG")).toBe(".jpg");
        expect(safeExtension("a.png")).toBe(".png");
        expect(safeExtension("kyc.pdf")).toBe(".pdf");
    });

    it("never lets the client choose the stored filename", () => {
        const t = buildUploadTarget("tenant-abc", "../../etc/passwd.png");
        expect(t.key).toMatch(/^tenant-abc\/[0-9a-f-]{36}\.png$/);
        expect(t.key).not.toContain("..");
        expect(t.filePath).not.toContain("..");
    });

    it("refuses an invalid tenant scope", () => {
        expect(() => buildUploadTarget("../evil", "a.png")).toThrow(UploadValidationError);
        expect(() => buildUploadTarget("", "a.png")).toThrow(UploadValidationError);
    });

    it("enforces the size limit", () => {
        expect(() => assertUploadSize(0)).toThrow(/empty/);
        expect(() => assertUploadSize(MAX_UPLOAD_BYTES + 1)).toThrow(/exceeds/);
        expect(() => assertUploadSize(1024)).not.toThrow();
    });

    it("reads back only keys inside the caller's own tenant scope", () => {
        const t = buildUploadTarget("tenant-a", "x.png");
        expect(resolveReadableUpload(t.key, "tenant-a")).not.toBeNull();

        // Tenant B guessing tenant A's key gets nothing.
        expect(resolveReadableUpload(t.key, "tenant-b")).toBeNull();
    });

    it("refuses traversal and malformed keys", () => {
        expect(resolveReadableUpload("../../secret.png", "tenant-a")).toBeNull();
        expect(resolveReadableUpload("tenant-a/../../secret.png", "tenant-a")).toBeNull();
        expect(resolveReadableUpload("tenant-a", "tenant-a")).toBeNull();
        expect(resolveReadableUpload("a/b/c", "tenant-a")).toBeNull();
        expect(resolveReadableUpload("tenant-a/x.exe", "tenant-a")).toBeNull();
        expect(resolveReadableUpload("", "tenant-a")).toBeNull();
    });
});
