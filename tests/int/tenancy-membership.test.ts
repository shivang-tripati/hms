/**
 * Membership model + legacy role mapping (Phase 2).
 *
 * The mapping under test is the one implemented by the backfill migration:
 *   User.role ADMIN -> MembershipRole.ADMIN
 *   User.role STAFF -> MembershipRole.STAFF
 *   OWNER is never auto-granted.
 *
 * The historical tenantless company_settings branch is covered end-to-end by
 * tenancy-backfill.test.ts in a disposable pre-tenancy database. These tests
 * run the real migration SQL against a current-schema, tenant-owned settings
 * row so the role-mapping branch remains covered after Phase 3U-P1 made
 * CompanySettings.tenantId required.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import bcrypt from "bcryptjs";
import pg from "pg";
import { createOrganization } from "@/lib/tenancy/organization";
import { makeTestPrisma, deleteAllOrganizations } from "../helpers/test-db";
import type { PrismaClient } from "@prisma/client";

const MIGRATION = fs.readFileSync(
  path.resolve(
    __dirname,
    "../../prisma/migrations/20261015100100_backfill_legacy_tenant/migration.sql",
  ),
  "utf8",
);

let prisma: PrismaClient;
let pool: pg.Pool;

/**
 * Phase 3E: ledgers orphaned by ON DELETE SET NULL (the tenancy foundation
 * migration uses that referential action) all carry a NULL tenantId. The
 * backfill migration stamps EVERY NULL-tenant ledger onto the single legacy
 * tenant, and since Slice 5/7 made Ledger.code unique PER TENANT, two orphaned
 * ledgers sharing a code would collide there. Sibling suites create such
 * ledgers, so de-conflict the codes before each replay.
 */
async function deconflictOrphanLedgers(): Promise<void> {
  await pool.query('UPDATE ledgers SET code = code || \'-orphan-\' || id WHERE "tenantId" IS NULL');
}

beforeAll(() => {
  prisma = makeTestPrisma();
  pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
});
afterAll(async () => {
  await pool.end();
  await prisma.$disconnect();
});

let suffixCounter = 0;
const uniq = () => `${Date.now().toString(36)}-${++suffixCounter}`;

async function makeUser(role: "ADMIN" | "STAFF") {
  return prisma.user.create({
    data: {
      email: `${role.toLowerCase()}-${uniq()}@test.local`,
      name: `${role} user`,
      password: await bcrypt.hash("password-123", 10),
      role,
    },
  });
}

/**
 * Create the single settings row the replayed backfill expects, with an
 * explicit tenant. The legacy derivation branch (settings row existed before
 * the tenant column) is exercised separately against a pre-tenancy schema in
 * tenancy-backfill.test.ts; here we preserve the role-mapping coverage without
 * reintroducing a tenantless row into the fully-migrated test database.
 */
async function makeTenantSettings(companyName: string) {
  const id = `membership-org-${uniq()}`;
  await prisma.organization.create({
    data: {
      id,
      name: companyName,
      slug: id,
      type: "TENANT",
      status: "ACTIVE",
    },
  });
  return prisma.companySettings.create({
    data: { id, companyName, tenantId: id },
  });
}

beforeEach(async () => {
  // The migration under test expects exactly one company_settings row. Sibling
  // suites share this database and may leave their own rows behind, so start
  // from a clean slate.
  await prisma.companySettings.deleteMany({});
});

afterEach(async () => {
  await prisma.organizationMembership.deleteMany({});
  // Phase 3F Slice 2: tenant ownership FKs are ON DELETE RESTRICT, so an
  // organization cannot be deleted while it owns rows. Clear them first.
  await deleteAllOrganizations(prisma);
  // Phase 3E: tenantId FKs are ON DELETE SET NULL, so deleting an org orphans
  // every row it owned (tenantId -> NULL). Clear those orphans before
  // replaying the backfill, which would otherwise stamp two tenants' ledgers
  // with the same code onto one org and violate Ledger_tenantId_code_key.
  await pool.query('UPDATE ledgers SET code = code || \'-orphan-\' || id WHERE "tenantId" IS NULL');
  await prisma.companySettings.deleteMany({});
});

describe("legacy role mapping (executed from the real migration SQL)", () => {
  it("maps ADMIN -> ADMIN and STAFF -> STAFF, and never grants OWNER", async () => {
    const admin = await makeUser("ADMIN");
    const staff = await makeUser("STAFF");
    const settings = await makeTenantSettings("Mapping Co");

    await deconflictOrphanLedgers();
  await pool.query(MIGRATION);

    const memberships = await prisma.organizationMembership.findMany({
      where: { userId: { in: [admin.id, staff.id] } },
      orderBy: { userId: "asc" },
    });
    const byUser = new Map(memberships.map((m) => [m.userId, m.role]));

    expect(byUser.get(admin.id)).toBe("ADMIN");
    expect(byUser.get(staff.id)).toBe("STAFF");
    expect(byUser.get(staff.id)).not.toBe("ADMIN");
    expect(byUser.get(staff.id)).not.toBe("OWNER");
    expect(byUser.get(admin.id)).not.toBe("OWNER");
    expect(await prisma.organizationMembership.count({ where: { role: "OWNER" } })).toBe(0);
    expect(memberships.every((m) => m.organizationId === settings.id)).toBe(true);

    // Legacy User.role is untouched.
    expect((await prisma.user.findUniqueOrThrow({ where: { id: admin.id } })).role).toBe("ADMIN");
    expect((await prisma.user.findUniqueOrThrow({ where: { id: staff.id } })).role).toBe("STAFF");
  });

  it("preserves the legacy User.role column entirely", async () => {
    const usersBefore = await prisma.user.findMany({
      select: { id: true, role: true, isActive: true },
      orderBy: { id: "asc" },
    });
    await makeTenantSettings("Role Keep Co");
    await deconflictOrphanLedgers();
  await pool.query(MIGRATION);

    const usersAfter = await prisma.user.findMany({
      select: { id: true, role: true, isActive: true },
      orderBy: { id: "asc" },
    });
    expect(usersAfter).toEqual(usersBefore);
  });

  it("does not create duplicate memberships on repeated backfill", async () => {
    await makeUser("ADMIN");
    await makeTenantSettings("Idem Co");

    await deconflictOrphanLedgers();
  await pool.query(MIGRATION);
    const afterFirst = await prisma.organizationMembership.count();
    await deconflictOrphanLedgers();
  await pool.query(MIGRATION);
    const afterSecond = await prisma.organizationMembership.count();

    expect(afterFirst).toBeGreaterThan(0);
    expect(afterSecond).toBe(afterFirst);
    expect(await prisma.organization.count()).toBe(1);
  });
});

describe("membership constraints", () => {
  it("rejects a duplicate (userId, organizationId) pair", async () => {
    const user = await makeUser("STAFF");
    const tenant = await createOrganization({ name: `Dup Co ${uniq()}`, type: "TENANT" }, prisma);

    await prisma.organizationMembership.create({
      data: { userId: user.id, organizationId: tenant.id, role: "STAFF" },
    });
    await expect(
      prisma.organizationMembership.create({
        data: { userId: user.id, organizationId: tenant.id, role: "ADMIN" },
      }),
    ).rejects.toThrow();
  });

  it("allows one user to belong to multiple tenants", async () => {
    const user = await makeUser("STAFF");
    const t1 = await createOrganization({ name: `Multi A ${uniq()}`, type: "TENANT" }, prisma);
    const t2 = await createOrganization({ name: `Multi B ${uniq()}`, type: "TENANT" }, prisma);

    await prisma.organizationMembership.createMany({
      data: [
        { id: `m-${uniq()}`, userId: user.id, organizationId: t1.id, role: "STAFF" },
        { id: `m-${uniq()}`, userId: user.id, organizationId: t2.id, role: "STAFF" },
      ],
    });
    expect(await prisma.organizationMembership.count({ where: { userId: user.id } })).toBe(2);
  });

  it("cascades membership deletion when the user is deleted", async () => {
    const user = await makeUser("STAFF");
    const tenant = await createOrganization({ name: `Cascade Co ${uniq()}`, type: "TENANT" }, prisma);
    await prisma.organizationMembership.create({
      data: { userId: user.id, organizationId: tenant.id, role: "STAFF" },
    });

    await prisma.user.delete({ where: { id: user.id } });
    expect(await prisma.organizationMembership.count({ where: { userId: user.id } })).toBe(0);
  });

  it("supports OWNER when explicitly assigned (not auto-granted)", async () => {
    const user = await makeUser("ADMIN");
    const tenant = await createOrganization({ name: `Owner Co ${uniq()}`, type: "TENANT" }, prisma);
    const m = await prisma.organizationMembership.create({
      data: { userId: user.id, organizationId: tenant.id, role: "OWNER" },
    });
    expect(m.role).toBe("OWNER");
  });

  it("does not grant SuperAdmin-style platform access", async () => {
    // A membership must not change the legacy User.role, which is what the
    // application's authorization actually reads today.
    const user = await makeUser("STAFF");
    const tenant = await createOrganization({ name: `No Escalate ${uniq()}`, type: "TENANT" }, prisma);
    await prisma.organizationMembership.create({
      data: { userId: user.id, organizationId: tenant.id, role: "ADMIN" },
    });

    const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(after.role).toBe("STAFF");
  });
});