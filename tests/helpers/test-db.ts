/**
 * Test client factory + fixture helpers.
 *
 * IMPORTANT: tests NEVER use the application's DATABASE_URL. We build a
 * dedicated Prisma client from TEST_DATABASE_URL (validated by db-guard).
 */

import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { assertTestDatabaseUrl } from "./db-guard";

/** Resolve + validate the test database URL. Throws (fail closed) if unsafe. */
export function testDatabaseUrl(): string {
  // Re-read from the loaded .env.test each time so scripts and tests agree.
  const url = process.env.TEST_DATABASE_URL;
  return assertTestDatabaseUrl(url!, "TEST_DATABASE_URL").url;
}

let cachedClient: PrismaClient | null = null;

/** A dedicated Prisma client bound to the disposable test database. */
export function makeTestPrisma(): PrismaClient {
  if (cachedClient) return cachedClient;
  const pool = new pg.Pool({
    connectionString: testDatabaseUrl(),
    // Phase 3N: this was `max: 10`, which is SMALLER than the widest fan-out in
    // the application. `getAnalyticsOverview` (src/lib/reports.ts) issues 12
    // concurrent queries in one `Promise.all`, so the pool could not hand out a
    // connection to every one of them at once.
    //
    // Evidence this was the cause of the recurring
    // `timeout exceeded when trying to connect` failures:
    //   * Postgres-side connections never exceeded 12 of max_connections=100,
    //     so the server was never the constraint.
    //   * Trivial COUNT queries were reported as taking 4447-5194ms, i.e. right
    //     at `connectionTimeoutMillis` - time was spent ACQUIRING a connection,
    //     not executing SQL.
    //   * The failing file passes in isolation and only degrades inside a full
    //     run, which is the signature of queueing rather than a bad query.
    // Sized at 25: comfortably above the widest fan-out, and pg.Pool opens
    // lazily so the server still sees only what is actually used.
    max: 25,
    // Phase 3N: raised from 5000ms.
    //
    // Evidence that 5s was too tight on this host, not that the database is
    // slow. Measured while a full suite ran, sampling pg_stat_activity:
    //   * Postgres NEVER reported a lock, a wait event, or a saturated
    //     connection count - only two non-idle backends existed at any sample:
    //     the monitoring query itself and a CREATE INDEX.
    //   * With server-side statement logging enabled, the slowest statement of
    //     an entire run was 1326ms, and that was `DROP DATABASE IF EXISTS`.
    //     No ordinary SELECT exceeded ~360ms.
    //   * Yet the client reported trivial COUNT queries taking 2151-5194ms and
    //     then threw `timeout exceeded when trying to connect`. The missing
    //     time is therefore client-side: event-loop / process scheduling on a
    //     busy Windows + Docker Desktop host, not database execution.
    //   * The same file passes 4/4 in isolation in 1.2-2.2s, confirming the
    //     database is fast and reachable.
    //
    // This does NOT suppress assertion failures and does not make a dead
    // database pass: a genuinely unreachable database still fails, it just
    // fails on a budget that a scheduling hiccup cannot consume. The suite
    // still asserts everything it asserted before.
    connectionTimeoutMillis: 30_000,
  });
  const adapter = new PrismaPg(pool);
  cachedClient = new PrismaClient({ adapter, log: ["error"] });
  const client = cachedClient;

  // Phase 3O: a disconnected client must never be handed to the NEXT test
  // file. Vitest reuses worker processes between files even with
  // `fileParallelism: false`, and every DB-touching file calls `$disconnect()`
  // in afterAll. Caching a disconnected PrismaClient meant the following file
  // silently received a client whose pool had already been closed, which
  // surfaces as sporadic `timeout exceeded when trying to connect` rather than
  // as a clear error. Clearing the cache on disconnect keeps the cache useful
  // within a single file and makes cross-file reuse safe.
  const originalDisconnect = client.$disconnect.bind(client);
  client.$disconnect = async () => {
    try {
      await originalDisconnect();
    } finally {
      if (cachedClient === client) cachedClient = null;
    }
  };

  return client;
}

const DELETE_ORDER = [
  "organizationMembership",
  "suggestionPhoto",
  "taskExecutionPhoto",
  "inspectionPhoto",
  "holdingPhoto",
  "journalLine",
  "locationSuggestion",
  "taskExecution",
  "task",
  "inspection",
  "maintenanceRecord",
  "advertisement",
  "invoiceItem",
  "receipt",
  "invoice",
  "payment",
  "journalEntry",
  "vendor",
  "booking",
  "ownershipContract",
  "holding",
  "ledger",
  "client",
  "companySettings",
] as const;

/**
 * Shared reference + identity data. NOT cleared when only organizations are
 * being reset: the seeded users, cities, holding types and HSN codes are
 * fixtures other suites depend on, and wiping them causes unrelated failures.
 */
const SHARED_SEED_MODELS = ["user", "hsnCode", "holdingType", "city"] as const;

/**
 * Wipe all application data from the disposable test DB (never production).
 *
 * Phase 3F Slice 2: tenant ownership FKs are now ON DELETE RESTRICT, so an
 * organization cannot be deleted while any of its rows exist. Callers that used
 * to `organization.deleteMany({})` as cleanup must now clear the tenant-owned
 * rows first — this helper does it in dependency order.
 */
export async function resetTestDb(prisma: PrismaClient): Promise<void> {
  for (const model of [...DELETE_ORDER, ...SHARED_SEED_MODELS]) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (prisma as any)[model].deleteMany();
  }
}

/**
 * Remove every organization, clearing the rows that RESTRICT protects first.
 *
 * Deliberately PRESERVES the seeded users and shared reference data (cities,
 * holding types, HSN codes): suites that call this only want the tenancy rows
 * gone, and wiping shared fixtures breaks unrelated tests.
 */
export async function deleteAllOrganizations(prisma: PrismaClient): Promise<void> {
  for (const model of [...DELETE_ORDER, "organization"]) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (prisma as any)[model].deleteMany();
  }
}
