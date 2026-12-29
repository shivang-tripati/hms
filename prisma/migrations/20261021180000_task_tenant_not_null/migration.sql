-- Phase 3U-P2 :: TASK TENANT OWNERSHIP (NOT NULL)
--
-- Converts tasks."tenantId" from nullable to NOT NULL.
--
-- WHY TASKS
--   * Every application write path already stamps a tenant before the row is
--     persisted, and each is covered by tests:
--       - POST /api/tasks                       -> tenantDb(ctx).task.create
--       - POST /api/holdings/[id]/inspections   -> tenantTransaction task.create
--       - cron maintenance-scheduler            -> explicit holding.tenantId,
--                                                  skips a holding with no owner
--       - nested holding/booking/advertisement
--         `tasks: { create }`                   -> scoped nested-create stamping
--   * tasks."tenantId" already carries a RESTRICT foreign key to organizations.
--   * The disposable rehearsal snapshot of the production backup has zero NULL
--     owners, zero unknown owners, and zero cross-tenant parent references.
--
-- SCOPE
--   * Only the tasks."tenantId" nullability changes. No column is dropped or
--     added. holdingId stays nullable, and every existing foreign key keeps its
--     current ON DELETE action.
--   * No backfill: a NULL owner is a defect to report, never to guess.
--   * No index and no composite foreign key is added for tasks in this phase.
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
    v_bad_booking bigint;
    v_bad_ad      bigint;
BEGIN
    SELECT count(*) INTO v_nulls
      FROM tasks
     WHERE "tenantId" IS NULL;
    IF v_nulls > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P2 tasks NOT NULL aborted: % row(s) have a NULL tenantId. No changes were made. Do not guess ownership; resolve the source row(s) first.',
            v_nulls;
    END IF;

    SELECT count(*) INTO v_unknown
      FROM tasks t
     WHERE NOT EXISTS (
               SELECT 1 FROM organizations o WHERE o.id = t."tenantId"
           );
    IF v_unknown > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P2 tasks NOT NULL aborted: % row(s) reference a tenantId with no matching organization. No changes were made.',
            v_unknown;
    END IF;

    -- Ownership must not contradict a tenant-owned parent. The parent columns
    -- are nullable, so only rows that carry BOTH sides are compared.
    SELECT count(*) INTO v_bad_holding
      FROM tasks t
      JOIN holdings h ON h.id = t."holdingId"
     WHERE t."holdingId" IS NOT NULL
       AND t."tenantId" <> h."tenantId";
    IF v_bad_holding > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P2 tasks NOT NULL aborted: % row(s) point at a holding owned by a different tenant. No changes were made.',
            v_bad_holding;
    END IF;

    SELECT count(*) INTO v_bad_booking
      FROM tasks t
      JOIN bookings b ON b.id = t."bookingId"
     WHERE t."bookingId" IS NOT NULL
       AND b."tenantId" IS NOT NULL
       AND t."tenantId" <> b."tenantId";
    IF v_bad_booking > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P2 tasks NOT NULL aborted: % row(s) point at a booking owned by a different tenant. No changes were made.',
            v_bad_booking;
    END IF;

    SELECT count(*) INTO v_bad_ad
      FROM tasks t
      JOIN advertisements a ON a.id = t."advertisementId"
     WHERE t."advertisementId" IS NOT NULL
       AND t."tenantId" <> a."tenantId";
    IF v_bad_ad > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P2 tasks NOT NULL aborted: % row(s) point at an advertisement owned by a different tenant. No changes were made.',
            v_bad_ad;
    END IF;

    -- Duplicates on (tenantId, id) are impossible: \id\ is the primary key and
    -- no composite key or foreign key is introduced for tasks in this phase.

    RAISE NOTICE 'Phase 3U-P2 tasks pre-flight passed.';
END $$;

ALTER TABLE "tasks" ALTER COLUMN "tenantId" SET NOT NULL;
