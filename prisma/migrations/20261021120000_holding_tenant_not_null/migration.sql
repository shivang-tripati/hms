-- Phase 3Q :: HOLDING TENANT OWNERSHIP (NOT NULL)
--
-- Converts holdings."tenantId" from nullable to NOT NULL and adds the
-- (tenantId, id) unique key required by future tenant-scoped foreign keys.
--
-- WHY HOLDING
--   * Every application create/update path is scoped and server-authoritative
--     (src/app/api/holdings/*, bookings, contracts, task review).
--   * The only raw write in src is cron/cleanup, which changes status only and
--     never mentions tenantId.
--   * maintenance-scheduler already fails closed if a holding has no tenant.
--   * The legacy-backfill regression fixture now lives in an isolated
--     pre-tenancy database (Phase 3P), so it no longer requires NULL holdings.
--   * A disposable clone of the real backup has 0 NULL and 0 unknown tenants.
--
-- SAFETY
--   * Fail-fast preflight runs before any DDL. Nothing is repaired or guessed.
--   * No business row, id, amount, or date is modified.
--   * UNIQUE (tenantId, id) cannot be violated because id is already the
--     primary key; the preflight still verifies that claim.
--   * The composite foreign keys that this unlocks are reviewed in
--     docs/tenancy-isolation-3q.md and are NOT installed here.

DO $$
DECLARE
    v_nulls   bigint;
    v_unknown bigint;
    v_dupes   bigint;
BEGIN
    SELECT count(*) INTO v_nulls FROM holdings WHERE "tenantId" IS NULL;
    IF v_nulls > 0 THEN
        RAISE EXCEPTION
            'Phase 3Q holding NOT NULL aborted: % holding row(s) have a NULL tenantId. No changes were made. Resolve with `npm run db:verify -- verify` (NULL_TENANT_ID).',
            v_nulls;
    END IF;

    SELECT count(*) INTO v_unknown
      FROM holdings h
     WHERE NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = h."tenantId");
    IF v_unknown > 0 THEN
        RAISE EXCEPTION
            'Phase 3Q holding NOT NULL aborted: % holding row(s) reference a tenantId with no matching organization. No changes were made.',
            v_unknown;
    END IF;

    SELECT count(*) INTO v_dupes
      FROM (
        SELECT "tenantId", id
          FROM holdings
         GROUP BY "tenantId", id
        HAVING count(*) > 1
      ) d;
    IF v_dupes > 0 THEN
        RAISE EXCEPTION
            'Phase 3Q holding NOT NULL aborted: % duplicate (tenantId, id) group(s). No changes were made.',
            v_dupes;
    END IF;

    RAISE NOTICE 'Phase 3Q holding pre-flight passed.';
END $$;

ALTER TABLE "holdings" ALTER COLUMN "tenantId" SET NOT NULL;

CREATE UNIQUE INDEX "holdings_tenantId_id_key" ON "holdings" ("tenantId", id);
