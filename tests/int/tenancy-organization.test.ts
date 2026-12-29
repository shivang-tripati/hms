/**
 * Organization hierarchy contract tests (Phase 2).
 *
 * Covers the rules a foreign key cannot express: a TENANT's parent must be a
 * RESELLER, a RESELLER cannot be a child, a TENANT cannot own a TENANT.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  OrganizationValidationError,
  assertTenantOrganization,
  createOrganization,
  slugifyOrganizationName,
} from "@/lib/tenancy/organization";
import { makeTestPrisma, deleteAllOrganizations } from "../helpers/test-db";
import type { PrismaClient } from "@prisma/client";

let prisma: PrismaClient;

beforeAll(() => {
  prisma = makeTestPrisma();
});
afterAll(async () => {
  await prisma.$disconnect();
});

beforeEach(async () => {
  // Phase 3F Slice 2: memberships are now ON DELETE RESTRICT, so remove them
  // explicitly before deleting organizations.
  await deleteAllOrganizations(prisma);
});

describe("slugifyOrganizationName", () => {
  it("normalises the verified legacy company name", () => {
    expect(slugifyOrganizationName("Supreme Media Advertising")).toBe(
      "supreme-media-advertising",
    );
  });

  it("is deterministic and idempotent", () => {
    const a = slugifyOrganizationName("Acme  Hoarding Co. (Pvt) Ltd");
    const b = slugifyOrganizationName("Acme  Hoarding Co. (Pvt) Ltd");
    expect(a).toBe(b);
    expect(slugifyOrganizationName(a)).toBe(a);
  });

  it("strips accents and collapses separators", () => {
    // Unicode escapes keep this literal stable across encoding rewrites.
    expect(slugifyOrganizationName("Caf\u00e9 M\u00e9dia")).toBe("cafe-media");
    expect(slugifyOrganizationName("---Weird___Name!!!")).toBe("weird-name");
  });

  it("rejects a name that yields no slug", () => {
    expect(() => slugifyOrganizationName("!!!")).toThrow(OrganizationValidationError);
  });
});

describe("organization hierarchy", () => {
  it("represents a direct tenant (type TENANT, parentId null)", async () => {
    const tenant = await createOrganization(
      { name: "Direct Tenant A", type: "TENANT" },
      prisma,
    );
    expect(tenant.type).toBe("TENANT");
    expect(tenant.parentId).toBeNull();
    expect(tenant.status).toBe("ACTIVE");
    expect(tenant.slug).toBe("direct-tenant-a");
  });

  it("represents a top-level reseller", async () => {
    const reseller = await createOrganization(
      { name: "Reseller A", type: "RESELLER" },
      prisma,
    );
    expect(reseller.type).toBe("RESELLER");
    expect(reseller.parentId).toBeNull();
  });

  it("represents a reseller-owned tenant", async () => {
    const reseller = await createOrganization(
      { name: "Reseller B", type: "RESELLER" },
      prisma,
    );
    const tenant = await createOrganization(
      { name: "Tenant Under B", type: "TENANT", parentId: reseller.id },
      prisma,
    );
    expect(tenant.parentId).toBe(reseller.id);
    expect(tenant.type).toBe("TENANT");

    const children = await prisma.organization.findMany({
      where: { parentId: reseller.id },
    });
    expect(children).toHaveLength(1);
  });

  it("rejects a TENANT whose parent is another TENANT", async () => {
    const parentTenant = await createOrganization(
      { name: "Parent Tenant", type: "TENANT" },
      prisma,
    );
    await expect(
      createOrganization(
        { name: "Child Tenant", type: "TENANT", parentId: parentTenant.id },
        prisma,
      ),
    ).rejects.toThrow(OrganizationValidationError);
  });

  it("rejects a RESELLER that has a parent", async () => {
    await expect(
      createOrganization(
        { name: "Nested Reseller", type: "RESELLER", parentId: "some-parent" },
        prisma,
      ),
    ).rejects.toThrow(/RESELLER organization cannot be a child/);
  });

  it("rejects a TENANT whose parent does not exist", async () => {
    await expect(
      createOrganization(
        { name: "Orphan Tenant", type: "TENANT", parentId: "does-not-exist" },
        prisma,
      ),
    ).rejects.toThrow(/does not exist/);
  });

  it("rejects a tenant parented by a SUSPENDED reseller", async () => {
    const reseller = await createOrganization(
      { name: "Suspended Reseller", type: "RESELLER", status: "SUSPENDED" },
      prisma,
    );
    await expect(
      createOrganization(
        { name: "Tenant Of Suspended", type: "TENANT", parentId: reseller.id },
        prisma,
      ),
    ).rejects.toThrow(/SUSPENDED/);
  });

  it("rejects duplicate slugs", async () => {
    await createOrganization({ name: "Unique Co", type: "TENANT" }, prisma);
    await expect(
      createOrganization({ name: "unique co", type: "TENANT" }, prisma),
    ).rejects.toThrow(/already exists/);
  });

  it("rejects an organization with a blank name", async () => {
    await expect(
      createOrganization({ name: "   ", type: "TENANT" }, prisma),
    ).rejects.toThrow(OrganizationValidationError);
  });

  it("enforces no-self-parent at the database level", async () => {
    const org = await createOrganization({ name: "Self Parent Co", type: "TENANT" }, prisma);
    // Bypass the application guard to prove the CHECK constraint exists.
    await expect(
      prisma.organization.update({ where: { id: org.id }, data: { parentId: org.id } }),
    ).rejects.toThrow();
  });

  it("rejects business records pointing at a non-TENANT organization", async () => {
    const reseller = await createOrganization(
      { name: "Not A Tenant", type: "RESELLER" },
      prisma,
    );
    await expect(assertTenantOrganization(reseller.id, prisma)).rejects.toThrow(
      /not a TENANT/,
    );
  });

  it("accepts a valid tenant organization", async () => {
    const tenant = await createOrganization({ name: "Valid Tenant", type: "TENANT" }, prisma);
    await expect(assertTenantOrganization(tenant.id, prisma)).resolves.toMatchObject({
      id: tenant.id,
      type: "TENANT",
    });
  });
});