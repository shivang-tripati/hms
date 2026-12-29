/**
 * Deterministic seed for the DISPOSABLE test database only.
 * Mirrors scripts/seed.ts but minimal: master data + users + ledger skeleton.
 * Domain fixtures (clients, holdings, bookings, invoices...) are created by
 * the tests themselves so each test controls its own state.
 */

import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import bcrypt from "bcryptjs";
import { assertTestDatabaseUrl } from "../tests/helpers/db-guard";

/** Canonical synthetic tenant for the disposable test database. */
export const TEST_TENANT_SLUG = "hms-test-tenant";

/**
 * Seeds the database named by `databaseUrl` (must pass db-guard).
 * Disconnects every pool it opens — including the app singleton pulled in by
 * src/lib/system-accounts.ts — so callers do not leak handles and hang CI.
 */
export async function seedTest(databaseUrl: string): Promise<void> {
  const url = assertTestDatabaseUrl(databaseUrl, "seed target URL").url;
  console.log(`🌱 Seeding test DB "${url.replace(/:[^:@/]+@/, ":***@")}"...`);

  const pool = new pg.Pool({ connectionString: url, max: 5 });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

  try {
    await prisma.user.upsert({
      where: { email: "admin@test.local" },
      update: {},
      create: {
        email: "admin@test.local",
        name: "Test Admin",
        password: await bcrypt.hash("admin-password-123", 10),
        role: "ADMIN",
      },
    });
    await prisma.user.upsert({
      where: { email: "staff@test.local" },
      update: {},
      create: {
        email: "staff@test.local",
        name: "Test Staff",
        password: await bcrypt.hash("staff-password-123", 10),
        role: "STAFF",
      },
    });
    // Phase 3E: users need MEMBERSHIPS, not just rows. Without one,
    // resolveTenantContext() throws NoTenantMembershipError and every
    // tenant-scoped code path is unreachable in tests.
    // (membership rows are created further down, after tenantOrg exists)

    for (const [name, state] of [
      ["Agartala", "Tripura"],
      ["Delhi", "Delhi"],
    ] as const) {
      await prisma.city.upsert({
        where: { name_state: { name, state } },
        update: {},
        create: { name, state },
      });
    }
    await prisma.holdingType.upsert({
      where: { name: "Billboard" },
      update: {},
      create: { name: "Billboard", description: "Test billboard" },
    });
    await prisma.hsnCode.upsert({
      where: { code: "998365" },
      update: {},
      create: { code: "998365", description: "Outdoor advertising services", gstRate: 18.0 },
    });
    console.log("  ✅ cities / holding type / HSN");

    // Ledger skeleton: AR + AP group ledgers and cash/bank ledgers.
    // Ledgers are TENANT-OWNED, so a canonical test tenant is created first and
    // every ledger is stamped with it. Without this the integrity verifier
    // correctly reports NULL tenantId rows.
    const tenantOrg = await prisma.organization.upsert({
      where: { slug: TEST_TENANT_SLUG },
      update: {},
      create: { name: "HMS Test Tenant", slug: TEST_TENANT_SLUG, type: "TENANT", status: "ACTIVE" },
    });

    // Phase 3E: membership rows link the seeded users to the test tenant.
    for (const [email, role] of [
      ["admin@test.local", "ADMIN"],
      ["staff@test.local", "STAFF"],
    ] as const) {
      const u = await prisma.user.findUniqueOrThrow({ where: { email } });
      const existing = await prisma.organizationMembership.findUnique({
        where: {
          userId_organizationId: { userId: u.id, organizationId: tenantOrg.id },
        },
      });
      if (!existing) {
        await prisma.organizationMembership.create({
          data: { userId: u.id, organizationId: tenantOrg.id, role },
        });
      }
    }

    const groups: Array<{
      name: string;
      code: string;
      type: "ASSET" | "LIABILITY";
      flag: "isReceivable" | "isPayable";
    }> = [
      { name: "Accounts Receivable", code: "GRP-AR", type: "ASSET", flag: "isReceivable" },
      { name: "Accounts Payable", code: "GRP-AP", type: "LIABILITY", flag: "isPayable" },
    ];
    for (const g of groups) {
      await prisma.ledger.upsert({
        where: { tenantId_code: { tenantId: tenantOrg.id, code: g.code } },
        update: {},
        create: {
          name: g.name,
          code: g.code,
          type: g.type,
          isGroup: true,
          tenantId: tenantOrg.id,
          [g.flag]: true,
        } as never,
      });
    }
    for (const c of [
      { name: "Cash", code: "SYS-CASH", isCash: true, type: "ASSET" as const },
      { name: "Bank", code: "SYS-BANK", isBank: true, type: "ASSET" as const },
    ]) {
      await prisma.ledger.upsert({
        where: { tenantId_code: { tenantId: tenantOrg.id, code: c.code } },
        update: {},
        create: {
          isSystemLedger: true,
          tenantId: tenantOrg.id,
          ...c,
        },
      });
    }
    console.log(`  ✅ ledger skeleton (AR/AP groups, cash, bank) → ${tenantOrg.slug}`);

    // System accounts via the real production code path
    const { SystemAccountManager } = await import("../src/lib/system-accounts");
    await SystemAccountManager.getAccounts(
      ["SALES", "CGST", "SGST", "IGST", "CAPITAL"],
      undefined,
      tenantOrg.id,
    );

    // Phase 3U-P7: ledgers.tenantId is NOT NULL, so the "repair any ledger left
    // un-stamped by an earlier run" pass that used to live here is unreachable;
    // every ledger above is now created with an explicit owner.
    console.log(`  ✅ system accounts stamped → ${tenantOrg.slug}`);
  } finally {
    await prisma.$disconnect();
    await pool.end();
    // system-accounts.ts imported the app singleton (allowExitOnIdle:false).
    const { prisma: appPrisma } = await import("../src/lib/db");
    await appPrisma.$disconnect();
  }
}

// Direct invocation: npx tsx scripts/seed-test.ts
const invokedDirectly =
  !!process.argv[1] &&
  process.argv[1].toLowerCase().replace(/\.(ts|js|mjs|cjs)$/, "").endsWith("seed-test");

if (invokedDirectly) {
  const url = assertTestDatabaseUrl(
    process.env.DATABASE_URL!,
    "seed target URL",
  ).url;
  seedTest(url).catch((e) => {
    console.error("❌ Seeding failed:", e);
    process.exit(1);
  });
}
