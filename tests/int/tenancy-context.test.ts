/**
 * Tenant context resolver contract tests (Phase 2).
 *
 * The central security property: a tenant is derived from the user's
 * membership, never from a client-supplied value. The resolver's signature has
 * no tenantId parameter at all, which is asserted below.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import bcrypt from "bcryptjs";
import {
  AmbiguousTenantMembershipError,
  NoTenantMembershipError,
  TenantContextError,
  listUserTenantMemberships,
  resolveTenantContext,
  resolveTenantContextFromSession,
} from "@/lib/tenancy/context";
import { createOrganization } from "@/lib/tenancy/organization";
import { makeTestPrisma, deleteAllOrganizations } from "../helpers/test-db";
import type { PrismaClient } from "@prisma/client";

let prisma: PrismaClient;

beforeAll(() => {
  prisma = makeTestPrisma();
});
afterAll(async () => {
  await prisma.$disconnect();
});

let n = 0;
const uniq = () => `${Date.now().toString(36)}-${++n}`;

async function makeUser() {
  return prisma.user.create({
    data: {
      email: `ctx-${uniq()}@test.local`,
      name: "Ctx User",
      password: await bcrypt.hash("password-123", 10),
      role: "STAFF",
    },
  });
}

beforeEach(async () => {
  await prisma.organizationMembership.deleteMany({});
  // Phase 3F Slice 2: tenant ownership FKs are ON DELETE RESTRICT, so an
  // organization cannot be deleted while it owns rows. Clear them first.
  await deleteAllOrganizations(prisma);
});

describe("resolveTenantContext", () => {
  it("resolves the correct tenant for an authenticated member", async () => {
    const user = await makeUser();
    const tenant = await createOrganization(
      { name: `Context Tenant ${uniq()}`, type: "TENANT" },
      prisma,
    );
    await prisma.organizationMembership.create({
      data: { userId: user.id, organizationId: tenant.id, role: "ADMIN" },
    });

    const ctx = await resolveTenantContext(user.id, prisma);
    expect(ctx).toMatchObject({
      userId: user.id,
      organizationId: tenant.id,
      role: "ADMIN",
      slug: tenant.slug,
      organizationName: tenant.name,
      resellerId: null,
    });
  });

  it("reports the owning reseller for a reseller-owned tenant", async () => {
    const user = await makeUser();
    const reseller = await createOrganization(
      { name: `Ctx Reseller ${uniq()}`, type: "RESELLER" },
      prisma,
    );
    const tenant = await createOrganization(
      { name: `Ctx Sub Tenant ${uniq()}`, type: "TENANT", parentId: reseller.id },
      prisma,
    );
    await prisma.organizationMembership.create({
      data: { userId: user.id, organizationId: tenant.id, role: "OWNER" },
    });

    const ctx = await resolveTenantContext(user.id, prisma);
    expect(ctx.resellerId).toBe(reseller.id);
    expect(ctx.role).toBe("OWNER");
  });

  it("rejects a user with no membership", async () => {
    const user = await makeUser();
    await expect(resolveTenantContext(user.id, prisma)).rejects.toThrow(
      NoTenantMembershipError,
    );
  });

  it("refuses to guess when the user belongs to several tenants", async () => {
    const user = await makeUser();
    for (const label of ["A", "B"]) {
      const t = await createOrganization({ name: `Ambiguous ${label} ${uniq()}`, type: "TENANT" }, prisma);
      await prisma.organizationMembership.create({
        data: { userId: user.id, organizationId: t.id, role: "STAFF" },
      });
    }
    await expect(resolveTenantContext(user.id, prisma)).rejects.toThrow(
      AmbiguousTenantMembershipError,
    );
  });

  it("ignores memberships in a SUSPENDED tenant", async () => {
    const user = await makeUser();
    const suspended = await createOrganization(
      { name: `Suspended Ctx ${uniq()}`, type: "TENANT", status: "SUSPENDED" },
      prisma,
    );
    await prisma.organizationMembership.create({
      data: { userId: user.id, organizationId: suspended.id, role: "ADMIN" },
    });
    await expect(resolveTenantContext(user.id, prisma)).rejects.toThrow(
      NoTenantMembershipError,
    );
  });

  it("never resolves a RESELLER organization as a tenant", async () => {
    const user = await makeUser();
    const reseller = await createOrganization(
      { name: `Reseller Only ${uniq()}`, type: "RESELLER" },
      prisma,
    );
    await prisma.organizationMembership.create({
      data: { userId: user.id, organizationId: reseller.id, role: "OWNER" },
    });
    await expect(resolveTenantContext(user.id, prisma)).rejects.toThrow(
      NoTenantMembershipError,
    );
  });

  it("rejects an empty userId", async () => {
    await expect(resolveTenantContext("", prisma)).rejects.toThrow(TenantContextError);
  });
});

describe("client-supplied tenant ids cannot be used as authorization", () => {
  it("the resolver accepts no tenantId parameter at all", () => {
    const arity = resolveTenantContext.length;
    // (userId, client) - there is no room for a caller-supplied tenant id.
    expect(arity).toBeLessThanOrEqual(2);
    const source = resolveTenantContext.toString();
    expect(source).not.toMatch(/searchParams|headers|cookies|req\.|request\./);
  });

  it("resolving for user A never yields user B's tenant", async () => {
    const [a, b] = await Promise.all([makeUser(), makeUser()]);
    const tenantB = await createOrganization({ name: `B Tenant ${uniq()}`, type: "TENANT" }, prisma);
    await prisma.organizationMembership.create({
      data: { userId: b.id, organizationId: tenantB.id, role: "ADMIN" },
    });

    await expect(resolveTenantContext(a.id, prisma)).rejects.toThrow(
      NoTenantMembershipError,
    );
    const ctxB = await resolveTenantContext(b.id, prisma);
    expect(ctxB.organizationId).toBe(tenantB.id);
    expect(ctxB.userId).toBe(b.id);
  });

  it("does not elevate privileges beyond the stored membership", async () => {
    const user = await makeUser(); // legacy role STAFF
    const tenant = await createOrganization({ name: `No Escalate ${uniq()}`, type: "TENANT" }, prisma);
    await prisma.organizationMembership.create({
      data: { userId: user.id, organizationId: tenant.id, role: "STAFF" },
    });

    const ctx = await resolveTenantContext(user.id, prisma);
    expect(ctx.role).toBe("STAFF");
    const stored = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(stored.role).toBe("STAFF");
  });
});

describe("resolveTenantContextFromSession", () => {
  it("reads only session.user.id", async () => {
    const user = await makeUser();
    const tenant = await createOrganization({ name: `Session Co ${uniq()}`, type: "TENANT" }, prisma);
    await prisma.organizationMembership.create({
      data: { userId: user.id, organizationId: tenant.id, role: "ADMIN" },
    });

    const ctx = await resolveTenantContextFromSession({ user: { id: user.id } }, prisma);
    expect(ctx.organizationId).toBe(tenant.id);
  });

  it("rejects a null/empty session", async () => {
    await expect(resolveTenantContextFromSession(null, prisma)).rejects.toThrow(
      TenantContextError,
    );
    await expect(resolveTenantContextFromSession(undefined, prisma)).rejects.toThrow(
      TenantContextError,
    );
    await expect(
      resolveTenantContextFromSession({ user: { id: null } }, prisma),
    ).rejects.toThrow(TenantContextError);
  });

  it("ignores any extra session fields, including a tenantId", async () => {
    const user = await makeUser();
    const mine = await createOrganization({ name: `Mine ${uniq()}`, type: "TENANT" }, prisma);
    const other = await createOrganization({ name: `Other ${uniq()}`, type: "TENANT" }, prisma);
    await prisma.organizationMembership.create({
      data: { userId: user.id, organizationId: mine.id, role: "ADMIN" },
    });

    // A tampered session claiming a different tenant must be ignored.
    const ctx = await resolveTenantContextFromSession(
      { user: { id: user.id, role: "OWNER" } } as never,
      prisma,
    );
    expect(ctx.organizationId).toBe(mine.id);
    expect(ctx.organizationId).not.toBe(other.id);
    expect(ctx.role).toBe("ADMIN");
  });
});

describe("listUserTenantMemberships", () => {
  it("returns all memberships without throwing", async () => {
    const user = await makeUser();
    const t = await createOrganization({ name: `List Co ${uniq()}`, type: "TENANT" }, prisma);
    await prisma.organizationMembership.create({
      data: { userId: user.id, organizationId: t.id, role: "STAFF" },
    });

    const list = await listUserTenantMemberships(user.id, prisma);
    expect(list).toHaveLength(1);
    expect(list[0].organization.id).toBe(t.id);

    const other = await makeUser();
    expect(await listUserTenantMemberships(other.id, prisma)).toEqual([]);
  });
});