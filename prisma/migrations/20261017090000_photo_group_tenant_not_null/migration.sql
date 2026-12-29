-- Phase 3J Step 4 — first `tenantId NOT NULL` group.
--
-- SCOPE: the four photo tables only. This is deliberately a STAGED conversion,
-- not a blanket one. The other 19 tenant-owned models stay nullable until their
-- remaining write paths are individually proven (see docs/tenancy-isolation-3j.md).
--
-- WHY THESE FOUR ARE READY
--   1. Data: the Phase 3J readiness matrix on a disposable clone of the real
--      backup shows 0 NULL and 0 unknown tenantId for every one of them.
--   2. Write paths: every write site was fixed in Phase 3I (the scoped delegate
--      only stamps ROOT data, so nested `photos: { create: [...] }` and
--      `createMany` payloads previously wrote NULL).
--   3. Enforcement: tests/static/tenant-write-paths.test.ts fails if an unstamped
--      nested photo write, an unstamped platform-service create, a raw `prisma`
--      write in a tenant route, or raw SQL in a route reappears.
--   4. Conflict: the scoped delegate already rejects a caller-supplied tenantId
--      that differs from the active tenant.
--
-- PRE-FLIGHT: aborts if any prerequisite is not met. Nothing is repaired,
-- backfilled or renumbered; the migration simply fails.
--
-- The four tables are all leaf records written only from a tenant-scoped parent,
-- so `tenantId NOT NULL` cannot orphan or invalidate any existing row.

DO $$
DECLARE
    v_nulls   bigint;
    v_unknown bigint;
    v_detail  text := '';
BEGIN
    SELECT count(*) INTO v_nulls FROM (
        SELECT id FROM holding_photos        WHERE "tenantId" IS NULL
        UNION ALL SELECT id FROM task_execution_photos WHERE "tenantId" IS NULL
        UNION ALL SELECT id FROM inspection_photos      WHERE "tenantId" IS NULL
        UNION ALL SELECT id FROM suggestion_photos     WHERE "tenantId" IS NULL
    ) d;

    IF v_nulls > 0 THEN
        RAISE EXCEPTION
            'Phase 3J photo-group NOT NULL aborted: % row(s) still have a NULL tenantId. No changes were made. Resolve with `npm run db:verify -- verify` (NULL_TENANT_ID).',
            v_nulls;
    END IF;

    SELECT count(*) INTO v_unknown FROM (
        SELECT id FROM holding_photos t WHERE NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = t."tenantId")
        UNION ALL SELECT id FROM task_execution_photos t WHERE NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = t."tenantId")
        UNION ALL SELECT id FROM inspection_photos t WHERE NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = t."tenantId")
        UNION ALL SELECT id FROM suggestion_photos t WHERE NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = t."tenantId")
    ) d;

    IF v_unknown > 0 THEN
        RAISE EXCEPTION
            'Phase 3J photo-group NOT NULL aborted: % row(s) reference a tenantId with no matching organization. No changes were made.',
            v_unknown;
    END IF;

    RAISE NOTICE 'Phase 3J pre-flight passed for the photo group.';
END $$;

ALTER TABLE "holding_photos"        ALTER COLUMN "tenantId" SET NOT NULL;
ALTER TABLE "task_execution_photos" ALTER COLUMN "tenantId" SET NOT NULL;
ALTER TABLE "inspection_photos"     ALTER COLUMN "tenantId" SET NOT NULL;
ALTER TABLE "suggestion_photos"     ALTER COLUMN "tenantId" SET NOT NULL;