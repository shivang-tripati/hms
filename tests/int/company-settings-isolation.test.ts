/**
 * CompanySettings tenant isolation (Phase 3A).
 *
 * Synthetic tenants only. Proves that cross-tenant reads and mutations are
 * rejected through the tenant-scoped repository.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createOrganization } from "@/lib/tenancy/organization";
import {
  tenantContextFromRecord,
  resolveTenantContext,
  type TenantContext,
} from "@/lib/tenancy/context";
import { tenantDb, TenantScopeError } from "@/lib/tenancy/repository";
import { initializeTenantSettings, SettingsInitializationError } from "@/lib/tenancy/settings-init";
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
const uniq = () => `p3a-${Date.now().toString(36)}-${++n}`;

async function makeTenantOrg(label: string) {
  return createOrganization({ name: `P3A ${label} ${uniq()}`, type: "TENANT" }, prisma);
}

async function contextFor(orgId: string): Promise<TenantContext> {
  const user = await prisma.user.create({
    data: {
      email: `${uniq()}@test.local`,
      name: "P3A user",
      password: "x",
      role: "STAFF",
    },
  });
  await prisma.organizationMembership.create({
    data: { userId: user.id, organizationId: orgId, role: "ADMIN" },
  });
  return resolveTenantContext(user.id, prisma);
}

beforeEach(async () => {
  // Remove only synthetic rows; the legacy tenant is never touched by these tests.
  await prisma.companySettings.deleteMany({
    where: { companyName: { startsWith: "P3A " } },
  });
});

describe("one settings row per tenant", () => {
  it("creates settings assigned to the correct tenant", async () => {
    const org = await makeTenantOrg("Create");
    const ctx = await contextFor(org.id);

    const settings = await initializeTenantSettings(ctx);
    expect(settings.tenantId).toBe(org.id);
  });

  it("is idempotent: repeated initialisation returns the same row", async () => {
    const org = await makeTenantOrg("Idempotent");
    const ctx = await contextFor(org.id);

    const first = await initializeTenantSettings(ctx);
    const second = await initializeTenantSettings(ctx);
    expect(second.id).toBe(first.id);
    expect(await prisma.companySettings.count({ where: { tenantId: org.id } })).toBe(1);
  });

  it("rejects duplicate settings rows for the same tenant at the DB level", async () => {
    const org = await makeTenantOrg("Dup");
    await prisma.companySettings.create({ data: { companyName: `P3A Dup a ${org.slug}`, tenantId: org.id } });
    await expect(
      prisma.companySettings.create({ data: { companyName: `P3A Dup b ${org.slug}`, tenantId: org.id } }),
    ).rejects.toThrow();
  });

  it("rejects a NULL tenantId at the database level", async () => {
    await expect(
      prisma.$executeRawUnsafe(
        `INSERT INTO company_settings (id, "updatedAt", "tenantId") VALUES ($1, now(), NULL)`,
        uniq(),
      ),
    ).rejects.toMatchObject({
      code: "P2010",
      meta: { driverAdapterError: { cause: { originalCode: "23502" } } },
    });
  });

  it("does not copy legacy GST/PAN/bank data into a new tenant", async () => {
    const org = await makeTenantOrg("NoLeak");
    const ctx = await contextFor(org.id);

    const settings = await initializeTenantSettings(ctx);
    expect(settings.gstNo).toBeNull();
    expect(settings.panNo).toBeNull();
    expect(settings.bankName).toBeNull();
    expect(settings.accountNumber).toBeNull();
    expect(settings.ifscCode).toBeNull();
    expect(settings.companyName).toBe(org.name);
  });

  it("rejects initialisation from a record-derived context", async () => {
    const org = await makeTenantOrg("RecordCtx");
    await prisma.companySettings.create({
      data: { companyName: `P3A RecordCtx ${org.slug}`, tenantId: org.id },
    });
    const recordCtx = await tenantContextFromRecord(org.id, "test record", prisma);
    await expect(initializeTenantSettings(recordCtx)).rejects.toThrow(
      SettingsInitializationError,
    );
  });
});

describe("cross-tenant isolation", () => {
  it("a tenant-scoped read cannot return another tenant's settings", async () => {
    const orgA = await makeTenantOrg("A");
    const orgB = await makeTenantOrg("B");
    const ctxA = await contextFor(orgA.id);
    const ctxB = await contextFor(orgB.id);

    await initializeTenantSettings(ctxA);
    await initializeTenantSettings(ctxB);

    const aSees = await tenantDb(ctxA).companySettings.findFirst();
    const bSees = await tenantDb(ctxB).companySettings.findFirst();
    expect(aSees?.tenantId).toBe(orgA.id);
    expect(bSees?.tenantId).toBe(orgB.id);
    expect(aSees?.id).not.toBe(bSees?.id);
  });

  it("findUnique by a guessed id returns null across tenants", async () => {
    const orgA = await makeTenantOrg("GuessA");
    const orgB = await makeTenantOrg("GuessB");
    const ctxA = await contextFor(orgA.id);
    const settingsB = await initializeTenantSettings(await contextFor(orgB.id));

    expect((await tenantDb(ctxA).companySettings.findUnique({ where: { id: settingsB.id } }))).toBeNull();
  });

  it("cannot update another tenant's settings by guessing its id", async () => {
    const orgA = await makeTenantOrg("UpdA");
    const orgB = await makeTenantOrg("UpdB");
    const ctxA = await contextFor(orgA.id);
    await initializeTenantSettings(ctxA);
    const settingsB = await initializeTenantSettings(await contextFor(orgB.id));

    await expect(
      tenantDb(ctxA).companySettings.update({
        where: { id: settingsB.id },
        data: { companyName: "HIJACKED" },
      }),
    ).rejects.toThrow(TenantScopeError);

    const stillB = await prisma.companySettings.findUniqueOrThrow({ where: { id: settingsB.id } });
    expect(stillB.companyName).toBe(settingsB.companyName);
  });

  it("cannot delete another tenant's settings by guessing its id", async () => {
    const orgA = await makeTenantOrg("DelA");
    const orgB = await makeTenantOrg("DelB");
    const ctxA = await contextFor(orgA.id);
    await initializeTenantSettings(ctxA);
    const settingsB = await initializeTenantSettings(await contextFor(orgB.id));

    await expect(
      tenantDb(ctxA).companySettings.delete({ where: { id: settingsB.id } }),
    ).rejects.toThrow(TenantScopeError);

    expect(await prisma.companySettings.findUnique({ where: { id: settingsB.id } })).not.toBeNull();
  });

  it("cannot create a settings row owned by another tenant", async () => {
    const orgA = await makeTenantOrg("CreateA");
    const orgB = await makeTenantOrg("CreateB");
    const ctxA = await contextFor(orgA.id);

    await expect(
      tenantDb(ctxA).companySettings.create({
        data: { companyName: "FOR OTHER TENANT", tenantId: orgB.id },
      }),
    ).rejects.toThrow(TenantScopeError);

    expect(await prisma.companySettings.count({ where: { tenantId: orgB.id } })).toBe(0);
  });

  it("refuses a where clause that tries to widen the tenant filter", async () => {
    const orgA = await makeTenantOrg("WhereA");
    const ctxA = await contextFor(orgA.id);
    await initializeTenantSettings(ctxA);

    await expect(
      tenantDb(ctxA).companySettings.findFirst({ where: { tenantId: { not: orgA.id } } }),
    ).rejects.toThrow(/may not override the tenant filter/);
  });

  it("upsert is keyed on the active tenant and cannot cross tenants", async () => {
    const orgA = await makeTenantOrg("UpA");
    const orgB = await makeTenantOrg("UpB");
    const ctxA = await contextFor(orgA.id);
    await initializeTenantSettings(await contextFor(orgB.id));

    const row = await tenantDb(ctxA).companySettings.upsert({
      // Phase 3B: the wrapper keys the upsert on the active tenant, but Prisma's
      // type still requires a unique selector. The tenantId filter is added
      // server-side and cannot be redirected.
      where: { tenantId: orgA.id },
      create: { companyName: `P3A UpA ${orgA.slug}`, tenantId: orgA.id },
      update: { companyName: "updated" },
    });
    expect(row.tenantId).toBe(orgA.id);
    expect(await prisma.companySettings.count({ where: { tenantId: orgA.id } })).toBe(1);
  });

  it("updates within the same tenant still work", async () => {
    const orgA = await makeTenantOrg("SameA");
    const ctxA = await contextFor(orgA.id);
    const created = await initializeTenantSettings(ctxA);

    const updated = await tenantDb(ctxA).companySettings.update({
      where: { id: created.id },
      data: { companyName: "Renamed Co", gstNo: "22AAAAA0000A1Z5" },
    });
    expect(updated.companyName).toBe("Renamed Co");
    expect(updated.tenantId).toBe(orgA.id);
  });
});

describe("ineligible organizations", () => {
  it("a reseller cannot use the tenant settings path", async () => {
    const reseller = await createOrganization(
      { name: `P3A Reseller ${uniq()}`, type: "RESELLER" },
      prisma,
    );
    await expect(tenantContextFromRecord(reseller.id, "test", prisma)).rejects.toThrow(
      /not a TENANT/,
    );
  });

  it("an inactive tenant is rejected", async () => {
    const org = await createOrganization(
      { name: `P3A Suspended ${uniq()}`, type: "TENANT", status: "SUSPENDED" },
      prisma,
    );
    await expect(tenantContextFromRecord(org.id, "test", prisma)).rejects.toThrow(/SUSPENDED/);
  });

  it("an unknown organization id is rejected", async () => {
    await expect(tenantContextFromRecord("no-such-org", "test", prisma)).rejects.toThrow(
      /unknown organization/,
    );
  });

  it("a record with no tenantId is rejected rather than falling back", async () => {
    await expect(tenantContextFromRecord(null, "test", prisma)).rejects.toThrow(/no tenantId/);
  });
});

describe("repository guard rails", () => {
  it("tenantDb rejects a raw tenant id string", async () => {
    const org = await makeTenantOrg("Guard");
    expect(() => tenantDb(org.id as unknown as TenantContext)).toThrow(/verified tenant context/);
  });

  it("tenantDb rejects a plain object forged to look like a context", () => {
    expect(() =>
      tenantDb({ organizationId: "x", userId: "y" } as unknown as TenantContext),
    ).toThrow(/verified tenant context/);
  });
});