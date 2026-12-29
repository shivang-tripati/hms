-- Phase 3K — second `tenantId NOT NULL` group: leaf models over `holding`/`booking`.
--
-- SCOPE: inspections, maintenance_records, advertisements, ownership_contracts,
-- location_suggestions. The remaining 14 tenant-owned models stay nullable.
--
-- WHY THESE FIVE ARE READY
--   1. Every create/update path is enumerated and goes through the scoped
--      client, so the delegate both forces tenantId and rejects a foreign one:
--        inspections           POST /api/inspections
--        maintenance_records   POST /api/maintenance
--        advertisements        POST /api/advertisements,
--                              PUT /api/advertisements/[id],
--                              PUT /api/bookings/[id]  (ad re-point)
--        ownership_contracts   POST /api/contracts, PUT /api/contracts/[id]
--        location_suggestions  POST /api/location-suggestions, POST /api/suggestions,
--                              PUT /api/{location-suggestions,suggestions}/[id],
--                              PUT /api/suggestions/[id]/status,
--                              PUT /api/holdings  (inside a transaction)
--   2. Their parent references are all in TENANT_PARENT_REFS, so the delegate
--      resolves them through the tenant-scoped client before the write - on
--      create AND on update (Phase 3K closed the re-parent hole).
--   3. No raw `prisma` write touches any of these five. The only raw writes in
--      the app are the documented `cron/cleanup` platform job and
--      `maintenance-scheduler`, which does not create these models.
--   4. No code path writes `tenantId: null`. The delegate refuses a conflicting
--      value and overwrites null, so ownership cannot be cleared through it.
--   5. Nested writes: location_suggestions creates suggestion_photos, already
--      NOT NULL since Phase 3J and stamped explicitly at both call sites.
--      The other four create no nested children.
--
-- PRE-FLIGHT: aborts if any prerequisite is not met. Nothing is repaired,
-- backfilled or renumbered; the migration simply fails.
--
-- NOTE ON ROW COUNTS: maintenance_records and ownership_contracts are empty in
-- the current backup. For those two this migration is proven by WRITE-PATH
-- analysis, not by existing data. That is stated rather than glossed over.

DO $$
DECLARE
    v_nulls   bigint;
    v_unknown bigint;
BEGIN
    SELECT count(*) INTO v_nulls FROM (
        SELECT id FROM inspections           WHERE "tenantId" IS NULL
        UNION ALL SELECT id FROM maintenance_records   WHERE "tenantId" IS NULL
        UNION ALL SELECT id FROM advertisements        WHERE "tenantId" IS NULL
        UNION ALL SELECT id FROM ownership_contracts   WHERE "tenantId" IS NULL
        UNION ALL SELECT id FROM location_suggestions  WHERE "tenantId" IS NULL
    ) d;

    IF v_nulls > 0 THEN
        RAISE EXCEPTION
            'Phase 3K leaf-group NOT NULL aborted: % row(s) still have a NULL tenantId. No changes were made. Resolve with `npm run db:verify -- verify` (NULL_TENANT_ID).',
            v_nulls;
    END IF;

    SELECT count(*) INTO v_unknown FROM (
        SELECT id FROM inspections t          WHERE NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = t."tenantId")
        UNION ALL SELECT id FROM maintenance_records  t WHERE NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = t."tenantId")
        UNION ALL SELECT id FROM advertisements       t WHERE NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = t."tenantId")
        UNION ALL SELECT id FROM ownership_contracts  t WHERE NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = t."tenantId")
        UNION ALL SELECT id FROM location_suggestions t WHERE NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = t."tenantId")
    ) d;

    IF v_unknown > 0 THEN
        RAISE EXCEPTION
            'Phase 3K leaf-group NOT NULL aborted: % row(s) reference a tenantId with no matching organization. No changes were made.',
            v_unknown;
    END IF;

    RAISE NOTICE 'Phase 3K pre-flight passed for the leaf group.';
END $$;

ALTER TABLE "inspections"          ALTER COLUMN "tenantId" SET NOT NULL;
ALTER TABLE "maintenance_records"  ALTER COLUMN "tenantId" SET NOT NULL;
ALTER TABLE "advertisements"       ALTER COLUMN "tenantId" SET NOT NULL;
ALTER TABLE "ownership_contracts"  ALTER COLUMN "tenantId" SET NOT NULL;
ALTER TABLE "location_suggestions" ALTER COLUMN "tenantId" SET NOT NULL;