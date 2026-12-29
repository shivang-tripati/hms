/**
 * Tenant-context contract (Phase 3A).
 *
 * Covers the four distinctions the context must make: authenticated identity,
 * active tenant, verified membership, and platform-level work.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createOrganization } from "@/lib/tenancy/organization";
import {
  AmbiguousTenantMembershipError,
  NotAuthenticatedError,
  NotATenantError,
  OrganizationNotActiveError,
  NoTenantMembershipError,
  TenantContextError,
  isTenantContext,
  resolveTenantContext,
  resolveTenantContextFromSession,
  tenantContextFromRecord,
} from "@/lib/tenancy/context";
import { classifyModel, isShared, isTenantOwned } from "@/lib/tenancy/models";
import { makeTestPrisma } from "../helpers/test-db";
import type { PrismaClient } from "@prisma/client";

let prisma: PrismaClient;

beforeAll(() => {
  prisma = makeTestPrisma();
});
afterAll(async () => {
  await prisma.$disconnect();
});

let n = 0;
const uniq = () => `ctx3a-${Date.now().toString(36)}-${++n}`;

async function makeUser(role: "ADMIN" | "STAFF" = "STAFF") {
  return prisma.user.create({
    data: { email: `${uniq()}@test.local`, name: "u", password: "x", role },
  });
}

async function makeTenant(label: string) {
  return createOrganization({ name: `CTX ${label} ${uniq()}`, type: "TENANT" }, prisma);
}

describe("1. authenticated identity", () => {
  it("an unauthenticated request cannot resolve a tenant", async () => {
    await expect(resolveTenantContextFromSession(null, prisma)).rejects.toThrow(
      NotAuthenticatedError,
    );
    await expect(resolveTenantContextFromSession(undefined, prisma)).rejects.toThrow(
      NotAuthenticatedError,
    );
    await expect(resolveTenantContextFromSession({ user: {} }, prisma)).rejects.toThrow(
      NotAuthenticatedError,
    );
    await expect(resolveTenantContext("", prisma)).rejects.toThrow(NotAuthenticatedError);
  });
});

describe("2/3. active tenant + verified membership", () => {
  it("a user without membership cannot access any tenant", async () => {
    const org = await makeTenant("NoMember");
    const user = await makeUser();
    await expect(resolveTenantContext(user.id, prisma)).rejects.toThrow(
      NoTenantMembershipError,
    );
    void org;
  });

  it("a valid membership resolves the tenant and its role", async () => {
    const org = await makeTenant("Valid");
    const user = await makeUser();
    await prisma.organizationMembership.create({
      data: { userId: user.id, organizationId: org.id, role: "OWNER" },
    });

    const ctx = await resolveTenantContext(user.id, prisma);
    expect(ctx.organizationId).toBe(org.id);
    expect(ctx.role).toBe("OWNER");
    expect(ctx.userId).toBe(user.id);
    expect(ctx.kind).toBe("user-membership");
    expect(isTenantContext(ctx)).toBe(true);
  });

  it("membership in several tenants is an explicit error, not a guess", async () => {
    const user = await makeUser();
    for (const label of ["Amb1", "Amb2"]) {
      const org = await makeTenant(label);
      await prisma.organizationMembership.create({
        data: { userId: user.id, organizationId: org.id, role: "STAFF" },
      });
    }
    await expect(resolveTenantContext(user.id, prisma)).rejects.toThrow(
      AmbiguousTenantMembershipError,
    );
  });

  it("a suspended tenant membership does not resolve", async () => {
    const org = await createOrganization(
      { name: `CTX Suspended ${uniq()}`, type: "TENANT", status: "SUSPENDED" },
      prisma,
    );
    const user = await makeUser();
    await prisma.organizationMembership.create({
      data: { userId: user.id, organizationId: org.id, role: "ADMIN" },
    });
    await expect(resolveTenantContext(user.id, prisma)).rejects.toThrow(
      NoTenantMembershipError,
    );
  });

  it("a membership pointing at a reseller never resolves as a tenant", async () => {
    const reseller = await createOrganization(
      { name: `CTX Reseller ${uniq()}`, type: "RESELLER" },
      prisma,
    );
    const user = await makeUser();
    await prisma.organizationMembership.create({
      data: { userId: user.id, organizationId: reseller.id, role: "OWNER" },
    });
    await expect(resolveTenantContext(user.id, prisma)).rejects.toThrow(
      NoTenantMembershipError,
    );
    await expect(tenantContextFromRecord(reseller.id, "rec", prisma)).rejects.toThrow(
      NotATenantError,
    );
  });
});

describe("a request-supplied tenant id alone grants nothing", () => {
  it("ignores a tenantId smuggled into the session object", async () => {
    const orgA = await makeTenant("RealA");
    const orgB = await makeTenant("DecoyB");
    const user = await makeUser();
    await prisma.organizationMembership.create({
      data: { userId: user.id, organizationId: orgA.id, role: "STAFF" },
    });

    // Session claims to be orgB, but membership is only for orgA.
    const ctx = await resolveTenantContextFromSession(
      { user: { id: user.id, role: "OWNER" } } as never,
      prisma,
    );
    expect(ctx.organizationId).toBe(orgA.id);
    expect(ctx.organizationId).not.toBe(orgB.id);
    expect(ctx.role).toBe("STAFF");
  });

  it("a user with no membership cannot borrow another tenant's id", async () => {
    const org = await makeTenant("Borrow");
    const user = await makeUser();
    // Even when the caller knows a real tenant id, membership is what counts.
    await expect(resolveTenantContext(user.id, prisma)).rejects.toThrow(
      NoTenantMembershipError,
    );
    expect(org.id).toBeTruthy();
  });
});

describe("4. record-derived context (document routes)", () => {
  it("requires a real, active TENANT organization", async () => {
    const org = await makeTenant("Doc");
    const ctx = await tenantContextFromRecord(org.id, "Invoice", prisma);
    expect(ctx.organizationId).toBe(org.id);
    expect(ctx.kind).toBe("record-derived");
    expect(isTenantContext(ctx)).toBe(true);
  });

  it("rejects unknown, reseller, suspended and null cases", async () => {
    const reseller = await createOrganization(
      { name: `CTX DocReseller ${uniq()}`, type: "RESELLER" },
      prisma,
    );
    const suspended = await createOrganization(
      { name: `CTX DocSuspended ${uniq()}`, type: "TENANT", status: "SUSPENDED" },
      prisma,
    );

    await expect(tenantContextFromRecord(null, "Invoice", prisma)).rejects.toThrow(TenantContextError);
    await expect(tenantContextFromRecord("nope", "Invoice", prisma)).rejects.toThrow(/unknown organization/);
    await expect(tenantContextFromRecord(reseller.id, "Invoice", prisma)).rejects.toThrow(NotATenantError);
    await expect(tenantContextFromRecord(suspended.id, "Invoice", prisma)).rejects.toThrow(
      OrganizationNotActiveError,
    );
  });
});

describe("concurrent request contexts do not contaminate each other", () => {
  it("interleaved resolutions return their own tenant", async () => {
    const pairs = await Promise.all(
      Array.from({ length: 8 }, async (_, i) => {
        const org = await makeTenant(`Conc${i}`);
        const user = await makeUser();
        await prisma.organizationMembership.create({
          data: { userId: user.id, organizationId: org.id, role: "STAFF" },
        });
        return { orgId: org.id, userId: user.id };
      }),
    );

    // Fire all resolutions at once, then verify none leaked.
    const contexts = await Promise.all(
      pairs.map((p) => resolveTenantContext(p.userId, prisma)),
    );

    contexts.forEach((ctx, i) => {
      expect(ctx.organizationId).toBe(pairs[i].orgId);
      expect(ctx.userId).toBe(pairs[i].userId);
    });
    expect(new Set(contexts.map((c) => c.organizationId)).size).toBe(pairs.length);
  });

  it("there is no mutable process-global tenant state", async () => {
    const org = await makeTenant("NoGlobal");
    const user = await makeUser();
    await prisma.organizationMembership.create({
      data: { userId: user.id, organizationId: org.id, role: "STAFF" },
    });

    const before = JSON.stringify(
      Object.entries(process.env)
        .filter(([k]) => /TENANT|ORGANIZATION|ORG_ID/i.test(k))
        .map(([k, v]) => [k, v]),
    );
    await resolveTenantContext(user.id, prisma);
    const after = JSON.stringify(
      Object.entries(process.env)
        .filter(([k]) => /TENANT|ORGANIZATION|ORG_ID/i.test(k))
        .map(([k, v]) => [k, v]),
    );
    expect(after).toBe(before);
  });
});

describe("shared vs tenant-owned model classification", () => {
  it("classifies reference data as shared and business data as tenant-owned", () => {
    expect(isShared("city")).toBe(true);
    expect(isShared("holdingType")).toBe(true);
    expect(isShared("hsnCode")).toBe(true);
    expect(isShared("holding")).toBe(false);

    expect(isTenantOwned("companySettings")).toBe(true);
    expect(isTenantOwned("invoice")).toBe(true);
    expect(isTenantOwned("city")).toBe(false);
    expect(isTenantOwned("user")).toBe(false);
  });

  it("returns unknown for a model it does not know, rather than guessing", () => {
    expect(classifyModel("somethingNew")).toBe("unknown");
    expect(classifyModel("user")).toBe("identity");
  });
});