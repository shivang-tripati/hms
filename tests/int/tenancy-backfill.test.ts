/**
 * Backfill verification (Phase 2) — isolated legacy schema (Phase 3P-Retry).
 *
 * These tests no longer simulate legacy data by writing NULL tenantIds into the
 * fully-migrated `hms_test` database. Instead, each test builds a DISPOSABLE
 * database containing the REAL pre-tenancy schema (the six historical migrations
 * ending at 20260512181054_add_city_to_settings), seeds genuine legacy rows
 * through raw SQL against that historical schema, then executes the REAL
 * tenancy migrations:
 *
 *   20261015100000_add_tenancy_foundation
 *   20261015100100_backfill_legacy_tenant
 *
 * Nothing here re-implements the migration's logic: the SQL files on disk are
 * what runs. Assertions then talk to the scratch database with a Prisma client
 * bound to it.
 */

import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { testDatabaseUrl } from "../helpers/test-db";
import { assertTestDatabaseUrl } from "../helpers/db-guard";

const MIGRATIONS_DIR = path.resolve(__dirname, "../../prisma/migrations");

/** The six migrations that define the genuine pre-tenancy schema, in order. */
const PRE_TENANCY_MIGRATIONS = [
  "20260508142819_init_fresh_start",
  "20260508222931_latest_feature_and_fix",
  "20260510130626_add_ledger_isactive_path_level",
  "20260511065055_update_hoarding_enum",
  "20260511214449_add_maintenance_fields",
  "20260512181054_add_city_to_settings",
] as const;

const FOUNDATION_MIGRATION = "20261015100000_add_tenancy_foundation";
const BACKFILL_MIGRATION = "20261015100100_backfill_legacy_tenant";

/** Disposable databases owned exclusively by this file. */
const LEGACY_DB = "hms_test_legacy_pretenancy";
const FRESH_DB = "hms_test_freshinstall";

const TENANT_OWNED_TABLES = [
  "bookings", "clients", "holdings", "invoices", "ledgers", "vendors",
  "company_settings", "journal_entries", "journal_lines", "payments",
  "receipts", "tasks", "inspections", "maintenance_records",
  "ownership_contracts", "advertisements", "holding_photos",
  "inspection_photos", "task_executions", "task_execution_photos",
  "location_suggestions", "suggestion_photos", "invoice_items",
] as const;

const SHARED_REFERENCE_TABLES = ["cities", "holding_types", "hsn_codes", "users"] as const;

function migrationSql(name: string): string {
  const file = path.join(MIGRATIONS_DIR, name, "migration.sql");
  if (!fs.existsSync(file)) {
    throw new Error(`Migration not found: ${file}`);
  }
  return fs.readFileSync(file, "utf8");
}

const PRE_TENANCY_SQL = PRE_TENANCY_MIGRATIONS.map((name) => ({
  name,
  sql: migrationSql(name),
}));
const FOUNDATION_SQL = migrationSql(FOUNDATION_MIGRATION);
const BACKFILL_SQL = migrationSql(BACKFILL_MIGRATION);

// ---------------------------------------------------------------------------
// Database safety: fail closed before any destructive operation.
// ---------------------------------------------------------------------------

function primaryTestUrl(): URL {
  return new URL(assertTestDatabaseUrl(testDatabaseUrl(), "TEST_DATABASE_URL").url);
}

/**
 * Only names matching `hms_test_<lower_snake>` are disposable. The primary test
 * database itself is explicitly refused, so a typo can never drop it.
 */
function assertDisposableScratchName(name: string): void {
  if (!/^hms_test_[a-z0-9_]+$/.test(name)) {
    throw new Error(
      `REFUSED: "${name}" is not a disposable scratch database name ` +
        `(must match /^hms_test_[a-z0-9_]+$/).`,
    );
  }
  const primary = primaryTestUrl();
  const primaryName = decodeURIComponent(primary.pathname.replace(/^\//, ""));
  if (name === primaryName) {
    throw new Error(`REFUSED: "${name}" is the primary test database, not a scratch database.`);
  }
}

function scratchUrl(name: string): string {
  assertDisposableScratchName(name);
  const url = primaryTestUrl();
  url.pathname = `/${name}`;
  return url.toString();
}

/** Maintenance connection used only to create/drop scratch databases. */
function adminUrl(): string {
  const url = primaryTestUrl();
  url.pathname = "/postgres";
  return url.toString();
}

async function withAdmin<T>(fn: (admin: pg.Client) => Promise<T>): Promise<T> {
  const admin = new pg.Client({ connectionString: adminUrl() });
  await admin.connect();
  try {
    return await fn(admin);
  } finally {
    await admin.end();
  }
}

function quoteIdent(name: string): string {
  assertDisposableScratchName(name);
  return `"${name}"`;
}

async function recreateScratch(name: string): Promise<void> {
  const ident = quoteIdent(name);
  await withAdmin(async (admin) => {
    await admin.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
      [name],
    );
    await admin.query(`DROP DATABASE IF EXISTS ${ident}`);
    await admin.query(`CREATE DATABASE ${ident}`);
  });
}

async function dropScratch(name: string): Promise<void> {
  const ident = quoteIdent(name);
  await withAdmin(async (admin) => {
    await admin.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
      [name],
    );
    await admin.query(`DROP DATABASE IF EXISTS ${ident}`);
  });
}

// ---------------------------------------------------------------------------
// Legacy schema harness
// ---------------------------------------------------------------------------

type SeedOptions = {
  /** null means "no company_settings row at all". */
  companyName?: string | null;
  settings?: Partial<{
    gstNo: string;
    panNo: string;
    bankName: string;
    accountNumber: string;
    ifscCode: string;
    state: string;
  }>;
  /** Insert a second company_settings row to make the identity ambiguous. */
  secondSettingsRow?: boolean;
};

type LegacyHarness = {
  pool: pg.Pool;
  prisma: PrismaClient;
  /** tenantId columns present immediately BEFORE the foundation migration. */
  preTenancyTenantIdColumns: number;
  runBackfill: () => Promise<void>;
  dispose: () => Promise<void>;
};

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Seed rows through raw SQL against the SIX-MIGRATION schema. Every statement
 * is only valid precisely because no tenantId column exists yet — this is what
 * makes the fixture genuinely legacy rather than modern rows with NULL owners.
 */
async function seedLegacy(pool: pg.Pool, options: SeedOptions): Promise<void> {
  const { companyName = "Legacy Media Pvt Ltd" } = options;

  await pool.query(`
    INSERT INTO cities (id, name, state, "updatedAt")
    VALUES ('legacy-city', 'Agartala', 'Tripura', now());

    INSERT INTO holding_types (id, name, "updatedAt")
    VALUES ('legacy-type', 'Hoarding', now());

    INSERT INTO hsn_codes (id, code, description, "gstRate", "updatedAt")
    VALUES ('legacy-hsn', '998361', 'Advertising services', 18, now());

    INSERT INTO users (id, name, email, password, role, "updatedAt")
    VALUES
      ('legacy-admin', 'Legacy Admin', 'admin@legacy.local', 'x', 'ADMIN', now()),
      ('legacy-staff', 'Legacy Staff', 'staff@legacy.local', 'x', 'STAFF', now());

    INSERT INTO clients (id, name, "contactPerson", phone, address, "updatedAt")
    VALUES ('legacy-client', 'Legacy Client', 'Legacy Contact', '9999999999', 'Client Address', now());

    INSERT INTO holdings
      (id, code, name, address, width, height, "totalArea", status, "cityId", "holdingTypeId", "hsnCodeId", "updatedAt")
    VALUES
      ('legacy-holding', 'LEGACY-HOLDING', 'Legacy Holding', 'Test Address 1',
       10, 5, 50, 'AVAILABLE', 'legacy-city', 'legacy-type', 'legacy-hsn', now());

    INSERT INTO bookings
      (id, "bookingNumber", "startDate", "endDate", "monthlyRate", "totalAmount", status, "clientId", "holdingId", "updatedAt")
    VALUES
      ('legacy-booking', 'LEGACY-BOOKING', '2026-01-01', '2026-01-31',
       10000, 1000, 'CONFIRMED', 'legacy-client', 'legacy-holding', now());
  `);

  if (companyName !== null) {
    const settings = options.settings ?? {};
    await pool.query(
      `INSERT INTO company_settings
         (id, "companyName", "gstNo", "panNo", "bankName", "accountNumber", "ifscCode", state, "updatedAt")
       VALUES ('legacy-org', $1, $2, $3, $4, $5, $6, $7, now())`,
      [
        companyName,
        settings.gstNo ?? null,
        settings.panNo ?? null,
        settings.bankName ?? null,
        settings.accountNumber ?? null,
        settings.ifscCode ?? null,
        settings.state ?? "Tripura",
      ],
    );
  }

  if (options.secondSettingsRow) {
    await pool.query(
      `INSERT INTO company_settings (id, "companyName", "updatedAt")
       VALUES ('legacy-org-2', 'Two', now())`,
    );
  }
}

async function countTenantIdColumns(pool: pg.Pool): Promise<number> {
  const r = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n
       FROM information_schema.columns
      WHERE table_schema = 'public' AND column_name = 'tenantId'`,
  );
  return r.rows[0].n;
}

/**
 * Build the disposable legacy database:
 *   1. recreate ONLY the scratch database
 *   2. apply the six historical migrations in original order
 *   3. prove zero tenantId columns exist (fail closed otherwise)
 *   4. seed raw legacy rows against that historical schema
 *   5. apply the real tenancy foundation migration
 *   6. bind a Prisma client to the scratch database
 *
 * On any setup failure the database is dropped before the error is rethrown.
 */
async function createLegacyHarness(options: SeedOptions = {}): Promise<LegacyHarness> {
  const name = LEGACY_DB;
  const url = scratchUrl(name);

  await recreateScratch(name);

  const pool = new pg.Pool({ connectionString: url, max: 3 });
  const poolErrors: Error[] = [];
  pool.on("error", (err) => poolErrors.push(err));

  let prisma: PrismaClient | null = null;

  const dispose = async (): Promise<void> => {
    const failures: string[] = [];
    if (prisma) {
      try {
        await prisma.$disconnect();
      } catch (err) {
        failures.push(`prisma.$disconnect: ${errorMessage(err)}`);
      }
    }
    try {
      await pool.end();
    } catch (err) {
      failures.push(`pool.end: ${errorMessage(err)}`);
    }
    try {
      await dropScratch(name);
    } catch (err) {
      failures.push(`drop ${name}: ${errorMessage(err)}`);
    }
    if (poolErrors.length > 0) {
      failures.push(`pool errors: ${poolErrors.map(errorMessage).join("; ")}`);
    }
    if (failures.length > 0) {
      throw new Error(`scratch database cleanup failed: ${failures.join(" | ")}`);
    }
  };

  try {
    for (const migration of PRE_TENANCY_SQL) {
      await pool.query(migration.sql);
    }

    const preTenancyTenantIdColumns = await countTenantIdColumns(pool);
    if (preTenancyTenantIdColumns !== 0) {
      throw new Error(
        `pre-tenancy schema is not legacy-shaped: found ${preTenancyTenantIdColumns} tenantId column(s) ` +
          `after applying ${PRE_TENANCY_MIGRATIONS.length} historical migrations`,
      );
    }

    await seedLegacy(pool, options);
    await pool.query(FOUNDATION_SQL);

    prisma = new PrismaClient({ adapter: new PrismaPg(pool), log: ["error"] });

    return {
      pool,
      prisma,
      preTenancyTenantIdColumns,
      runBackfill: async () => {
        await pool.query(BACKFILL_SQL);
      },
      dispose,
    };
  } catch (err) {
    try {
      await dispose();
    } catch (cleanupErr) {
      throw new Error(
        `${errorMessage(err)} (and scratch cleanup also failed: ${errorMessage(cleanupErr)})`,
      );
    }
    throw err;
  }
}

/**
 * Run an assertion body against a fresh legacy harness and always dispose it.
 * If the body already failed, a cleanup failure is reported without masking the
 * original assertion error.
 */
async function withLegacyDb(
  options: SeedOptions,
  body: (harness: LegacyHarness) => Promise<void>,
): Promise<void> {
  const harness = await createLegacyHarness(options);
  let bodyFailure: unknown;
  try {
    await body(harness);
  } catch (err) {
    bodyFailure = err;
    throw err;
  } finally {
    try {
      await harness.dispose();
    } catch (cleanupErr) {
      if (bodyFailure) {
        console.error(`[cleanup] failed to dispose "${LEGACY_DB}":`, cleanupErr);
      } else {
        throw cleanupErr;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Tests (all 11 original cases preserved)
// ---------------------------------------------------------------------------

describe("legacy tenant creation", () => {
  it("derives the tenant from company_settings (not a hard-coded name)", async () => {
    await withLegacyDb({}, async (h) => {
      expect(h.preTenancyTenantIdColumns).toBe(0);
      await h.runBackfill();

      const org = await h.prisma.organization.findFirstOrThrow();
      expect(org.id).toBe("legacy-org");
      expect(org.name).toBe("Legacy Media Pvt Ltd");
      expect(org.slug).toBe("legacy-media-pvt-ltd");
      expect(org.type).toBe("TENANT");
      expect(org.status).toBe("ACTIVE");
      expect(org.parentId).toBeNull();
    });
  });

  it("matches the verified production identity", async () => {
    // The legacy production tenant, as observed in the restored dump.
    await withLegacyDb({ companyName: "Supreme Media Advertising" }, async (h) => {
      await h.runBackfill();

      const org = await h.prisma.organization.findFirstOrThrow();
      expect(org.id).toBe("legacy-org");
      expect(org.name).toBe("Supreme Media Advertising");
      expect(org.slug).toBe("supreme-media-advertising");
    });
  });

  it("preserves every existing company_settings value", async () => {
    await withLegacyDb(
      {
        companyName: "Keep My Values",
        settings: {
          gstNo: "16BBSPB2699J1Z4",
          panNo: "BBSPB2699J",
          bankName: "State Bank Of India (SBI)",
          accountNumber: "36369322514",
          ifscCode: "SBIN0009126",
          state: "Tripura",
        },
      },
      async (h) => {
        await h.runBackfill();

        const after = await h.prisma.companySettings.findFirstOrThrow();
        expect(after.companyName).toBe("Keep My Values");
        expect(after.gstNo).toBe("16BBSPB2699J1Z4");
        expect(after.panNo).toBe("BBSPB2699J");
        expect(after.accountNumber).toBe("36369322514");
        expect(after.ifscCode).toBe("SBIN0009126");
      },
    );
  });

  it("fails clearly when company_settings is ambiguous (2 rows)", async () => {
    await withLegacyDb({ secondSettingsRow: true }, async (h) => {
      await expect(h.runBackfill()).rejects.toThrow(
        /exactly 1 company_settings row, found 2/,
      );
    });
  });

  it("fails clearly when there is business data but no settings row", async () => {
    await withLegacyDb({ companyName: null }, async (h) => {
      await expect(h.runBackfill()).rejects.toThrow(/company_settings is empty but/);
    });
  });
});

describe("backfill", () => {
  it("assigns every tenant-owned row to the legacy tenant", async () => {
    await withLegacyDb({}, async (h) => {
      await h.runBackfill();

      // No tenant-owned table may retain a NULL tenantId.
      const nulls: Record<string, number> = {};
      for (const table of TENANT_OWNED_TABLES) {
        const r = await h.pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM "${table}" WHERE "tenantId" IS NULL`,
        );
        nulls[table] = r.rows[0].n;
      }
      expect(Object.entries(nulls).filter(([, n]) => n > 0)).toEqual([]);

      const held = await h.prisma.holding.findUniqueOrThrow({
        where: { id: "legacy-holding" },
        select: { tenantId: true },
      });
      expect(held.tenantId).toBe("legacy-org");
    });
  });

  it("preserves existing primary keys and business values", async () => {
    await withLegacyDb({}, async (h) => {
      const beforeHolding = await h.pool.query<Record<string, string>>(
        `SELECT id, code, name, width::text AS width, height::text AS height
           FROM holdings WHERE id = 'legacy-holding'`,
      );
      const beforeBooking = await h.pool.query<Record<string, string>>(
        `SELECT id, "bookingNumber", "totalAmount"::text AS "totalAmount", "clientId", "holdingId"
           FROM bookings WHERE id = 'legacy-booking'`,
      );
      const beforeClient = await h.pool.query<Record<string, string>>(
        `SELECT id, name, phone FROM clients WHERE id = 'legacy-client'`,
      );

      await h.runBackfill();

      const holding = await h.prisma.holding.findUniqueOrThrow({
        where: { id: "legacy-holding" },
      });
      const booking = await h.prisma.booking.findUniqueOrThrow({
        where: { id: "legacy-booking" },
      });
      const client = await h.prisma.client.findUniqueOrThrow({
        where: { id: "legacy-client" },
      });

      const hb = beforeHolding.rows[0];
      expect(holding.id).toBe(hb.id);
      expect(holding.code).toBe(hb.code);
      expect(holding.name).toBe(hb.name);
      expect(Number(holding.width)).toBe(Number(hb.width));

      const bb = beforeBooking.rows[0];
      expect(booking.id).toBe(bb.id);
      expect(booking.bookingNumber).toBe(bb.bookingNumber);
      expect(Number(booking.totalAmount)).toBe(Number(bb.totalAmount));
      expect(booking.clientId).toBe(bb.clientId);
      expect(booking.holdingId).toBe(bb.holdingId);

      const cb = beforeClient.rows[0];
      expect(client.id).toBe(cb.id);
      expect(client.name).toBe(cb.name);
      expect(client.phone).toBe(cb.phone);

      expect(holding.tenantId).toBe("legacy-org");
    });
  });

  it("never adds a tenantId column to shared reference tables", async () => {
    await withLegacyDb({}, async (h) => {
      await h.runBackfill();

      for (const table of SHARED_REFERENCE_TABLES) {
        const r = await h.pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = $1 AND column_name = 'tenantId'`,
          [table],
        );
        expect(Number(r.rows[0].n), `${table} must not have tenantId`).toBe(0);
      }
    });
  });

  it("covers all 23 tenant-owned tables with a tenantId column", async () => {
    await withLegacyDb({}, async (h) => {
      // Foundation is applied, backfill is not: the columns must exist already.
      expect(h.preTenancyTenantIdColumns).toBe(0);

      const r = await h.pool.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.columns
          WHERE table_schema = 'public' AND column_name = 'tenantId'
          ORDER BY table_name`,
      );
      expect(r.rows.map((x) => x.table_name)).toHaveLength(23);
    });
  });

  it("is idempotent: repeated rehearsal creates no duplicates", async () => {
    await withLegacyDb({}, async (h) => {
      await h.runBackfill();
      await h.runBackfill();
      await h.runBackfill();

      expect(await h.prisma.organization.count()).toBe(1);

      const users = await h.prisma.user.count();
      expect(await h.prisma.organizationMembership.count()).toBe(users);

      const memberships = await h.prisma.organizationMembership.findMany({
        select: { userId: true, role: true },
      });
      const roleOf = Object.fromEntries(memberships.map((m) => [m.userId, m.role]));
      expect(roleOf["legacy-admin"]).toBe("ADMIN");
      expect(roleOf["legacy-staff"]).toBe("STAFF");

      const org = await h.prisma.organization.findFirstOrThrow();
      expect(org.id).toBe("legacy-org");
    });
  });

  it("is a no-op on a fresh install with no business data", async () => {
    // Separately controlled disposable database: the fresh-install branch is
    // defined by "everything is empty", which must never be simulated by
    // destroying the seeded main test database.
    const url = scratchUrl(FRESH_DB);
    await recreateScratch(FRESH_DB);

    let pool: pg.Pool | null = null;
    let bodyFailure: unknown;

    try {
      execFileSync("npx", ["prisma", "migrate", "deploy"], {
        cwd: path.resolve(__dirname, "../.."),
        stdio: "ignore",
        shell: true,
        env: { ...process.env, DATABASE_URL: url },
      });

      pool = new pg.Pool({ connectionString: url, max: 1 });
      try {
        // Zero business rows and zero settings rows -> nothing to backfill.
        await pool.query(BACKFILL_SQL);
        const orgs = await pool.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM organizations",
        );
        expect(orgs.rows[0].n).toBe(0);
      } finally {
        await pool.end();
        pool = null;
      }
    } catch (err) {
      bodyFailure = err;
      throw err;
    } finally {
      if (pool) {
        try {
          await pool.end();
        } catch (err) {
          if (bodyFailure) console.error(`[cleanup] ${FRESH_DB} pool.end:`, err);
          else throw err;
        }
      }
      try {
        await dropScratch(FRESH_DB);
      } catch (err) {
        if (bodyFailure) console.error(`[cleanup] failed to drop ${FRESH_DB}:`, err);
        else throw err;
      }
    }
  });
});
