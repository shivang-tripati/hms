-- Phase 3N Step 2: the FIRST real composite tenant foreign keys.
--
-- Each constraint below enforces that a child's owning tenant matches its
-- parent's owning tenant. Before this, the single-column FK checked only the
-- parent id, so a row stamped with tenant A could hang off a parent owned by
-- tenant B. The application guarded against that (TENANT_PARENT_REFS), but this
-- makes the DATABASE refuse it, which no application check can be bypassed past.
--
-- INSTALLED (3 pairs, ON DELETE CASCADE, child FK NOT NULL):
--   inspection_photos    ("tenantId", "inspectionId") -> inspections
--   task_execution_photos("tenantId", "executionId")  -> task_executions
--   suggestion_photos    ("tenantId", "suggestionId") -> location_suggestions
--
--   These keep exactly the deletion behaviour they already had: the existing
--   single-column FKs are all ON DELETE CASCADE, so the composite constraints
--   cascade identically and no new delete path is introduced or removed.
--
-- DEFERRED (2 pairs) - payments.vendorId and ownership_contracts.vendorId:
--   Both are NULLABLE and their existing FK is ON DELETE SET NULL. A composite
--   FK on ("tenantId","vendorId") with SET NULL would attempt to null the
--   NOT NULL tenantId and fail. NO ACTION/RESTRICT would instead block the
--   legitimate vendor-deletion path in
--   src/app/api/accounting/vendors/[id]/route.ts, because the single-column
--   SET NULL trigger and a NO ACTION composite check can conflict within the
--   same statement. There is no deletion behaviour that preserves current
--   semantics AND is safe to add, so these are left alone and documented in
--   docs/tenancy-isolation-3n.md rather than risk a subtle regression.
--
-- PRISMA NOTE: these constraints are installed as SQL only. Prisma's schema is
-- NOT restructured to compound relations - that changes generated input types
-- across the codebase and is broader than this phase. `prisma migrate diff`
-- would report these as removable, so they must be preserved by hand.

DO $$
DECLARE
    v_bad bigint;
BEGIN
    -- Fail BEFORE touching any constraint.
    SELECT count(*) INTO v_bad FROM (
        SELECT c.id FROM inspection_photos c
         WHERE NOT EXISTS (SELECT 1 FROM inspections p WHERE p.id = c."inspectionId" AND p."tenantId" = c."tenantId")
        UNION ALL
        SELECT c.id FROM task_execution_photos c
         WHERE NOT EXISTS (SELECT 1 FROM task_executions p WHERE p.id = c."executionId" AND p."tenantId" = c."tenantId")
        UNION ALL
        SELECT c.id FROM suggestion_photos c
         WHERE NOT EXISTS (SELECT 1 FROM location_suggestions p WHERE p.id = c."suggestionId" AND p."tenantId" = c."tenantId")
    ) d;

    IF v_bad > 0 THEN
        RAISE EXCEPTION
            'Phase 3N composite-FK migration aborted: % row(s) reference a parent from a different tenant (or a missing parent). No constraints were changed.',
            v_bad;
    END IF;

    RAISE NOTICE 'Phase 3N composite-FK pre-flight passed.';
END $$;

ALTER TABLE "inspection_photos"
    ADD CONSTRAINT "inspection_photos_tenant_inspection_fkey"
    FOREIGN KEY ("tenantId", "inspectionId")
    REFERENCES "inspections" ("tenantId", id)
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "task_execution_photos"
    ADD CONSTRAINT "task_execution_photos_tenant_execution_fkey"
    FOREIGN KEY ("tenantId", "executionId")
    REFERENCES "task_executions" ("tenantId", id)
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "suggestion_photos"
    ADD CONSTRAINT "suggestion_photos_tenant_suggestion_fkey"
    FOREIGN KEY ("tenantId", "suggestionId")
    REFERENCES "location_suggestions" ("tenantId", id)
    ON DELETE CASCADE ON UPDATE CASCADE;