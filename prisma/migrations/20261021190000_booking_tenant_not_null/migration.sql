-- Phase 3U-P3 :: BOOKING TENANT OWNERSHIP (NOT NULL)
--
-- Converts bookings."tenantId" from nullable to NOT NULL.
--
-- WHY BOOKINGS
--   * Every application write path already stamps a tenant before the row is
--     persisted, and each is covered by tests:
--       - POST /api/bookings            -> tenantDb(ctx).booking.create with
--                                          an explicit ctx.organizationId
--       - PUT  /api/bookings/[id]       -> scoped update; the delegate forces
--                                          the tenant and re-asserts parents
--       - POST /api/advertisements      -> scoped booking.update (status only;
--                                          ownership column never written)
--       - cron /api/cron/cleanup        -> explicit per-row guard; NULL owners
--                                          are skipped, never written
--       - POST /api/tasks/[id]/review   -> tenantTransaction booking.update
--                                          reached only through a scoped task
--   * bookings."tenantId" already carries a RESTRICT foreign key to
--     organizations.
--   * The disposable clone of the production backup has zero NULL owners,
--     zero unknown owners, and zero cross-tenant holding/client references.
--
-- SCOPE
--   * Only the bookings."tenantId" nullability changes. No column is dropped
--     or added, and every existing foreign key keeps its current ON DELETE
--     action (client RESTRICT, holding RESTRICT, tenant RESTRICT).
--   * No backfill: a NULL owner is a defect to report, never to guess.
--   * No index and no composite foreign key is added for bookings in this
--     phase. The booking -> holding composite FK is a separate future phase.
--
-- LOCKING
--   * A bounded lock timeout prevents this DDL from waiting forever behind an
--     unrelated transaction.
SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
    v_nulls       bigint;
    v_unknown     bigint;
    v_bad_holding bigint;
    v_bad_client  bigint;
BEGIN
    SELECT count(*) INTO v_nulls
      FROM bookings
     WHERE "tenantId" IS NULL;
    IF v_nulls > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P3 bookings NOT NULL aborted: % row(s) have a NULL tenantId. No changes were made. Do not guess ownership; resolve the source row(s) first.',
            v_nulls;
    END IF;

    SELECT count(*) INTO v_unknown
      FROM bookings b
     WHERE NOT EXISTS (
               SELECT 1 FROM organizations o WHERE o.id = b."tenantId"
           );
    IF v_unknown > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P3 bookings NOT NULL aborted: % row(s) reference a tenantId with no matching organization. No changes were made.',
            v_unknown;
    END IF;

    -- Ownership must not contradict the required holding parent. holdings.tenantId
    -- is already NOT NULL, so every holding carries an owner to compare against.
    SELECT count(*) INTO v_bad_holding
      FROM bookings b
      JOIN holdings h ON h.id = b."holdingId"
     WHERE b."tenantId" IS NOT NULL
       AND b."tenantId" <> h."tenantId";
    IF v_bad_holding > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P3 bookings NOT NULL aborted: % row(s) point at a holding owned by a different tenant. No changes were made.',
            v_bad_holding;
    END IF;

    -- The client parent is still nullable, so only rows that carry BOTH sides
    -- are compared.
    SELECT count(*) INTO v_bad_client
      FROM bookings b
      JOIN clients c ON c.id = b."clientId"
     WHERE b."tenantId" IS NOT NULL
       AND c."tenantId" IS NOT NULL
       AND b."tenantId" <> c."tenantId";
    IF v_bad_client > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P3 bookings NOT NULL aborted: % row(s) point at a client owned by a different tenant. No changes were made.',
            v_bad_client;
    END IF;

    -- Duplicates on (tenantId, id) are impossible: "id" is the primary key and
    -- no composite key or foreign key is introduced for bookings in this phase.

    RAISE NOTICE 'Phase 3U-P3 bookings pre-flight passed.';
END $$;

ALTER TABLE "bookings" ALTER COLUMN "tenantId" SET NOT NULL;
