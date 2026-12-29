-- Phase 3M Step 5: composite-key prerequisites.
--
-- Adds UNIQUE (tenantId, id) to the nine tenant-owned tables that participate in
-- the five tenant-scoped parent/child pairs whose BOTH sides are already
-- `tenantId NOT NULL`:
--
--   payments.vendorId            -> vendors
--   ownership_contracts.vendorId -> vendors
--   inspection_photos.inspectionId -> inspections
--   task_execution_photos.executionId -> task_executions
--   suggestion_photos.suggestionId -> location_suggestions
--
-- WHY THIS IS PROVABLY SAFE
--   `id` is already the PRIMARY KEY of every one of these tables, so no two rows
--   can share an id. A UNIQUE (tenantId, id) constraint can therefore never be
--   violated by existing data, whatever the tenantId values are. The constraint
--   is strictly weaker than the primary key and adds no write restriction.
--
-- PRE-FLIGHT below verifies that claim empirically rather than assuming it,
-- and aborts if any duplicate pair is somehow present.
--
-- THIS DOES NOT INSTALL A COMPOSITE FOREIGN KEY. Prisma cannot express a
-- multi-column relation without restructuring these relations, which is out of
-- scope for this phase. These unique keys are the prerequisite; the foreign keys
-- themselves are still future work. See docs/tenancy-isolation-3m.md.

DO $$
DECLARE
    v_dupes bigint;
BEGIN
    SELECT count(*) INTO v_dupes FROM (
        SELECT "tenantId", id FROM payments            GROUP BY "tenantId", id HAVING count(*) > 1
        UNION ALL SELECT "tenantId", id FROM vendors            GROUP BY "tenantId", id HAVING count(*) > 1
        UNION ALL SELECT "tenantId", id FROM ownership_contracts GROUP BY "tenantId", id HAVING count(*) > 1
        UNION ALL SELECT "tenantId", id FROM inspection_photos   GROUP BY "tenantId", id HAVING count(*) > 1
        UNION ALL SELECT "tenantId", id FROM inspections         GROUP BY "tenantId", id HAVING count(*) > 1
        UNION ALL SELECT "tenantId", id FROM task_execution_photos GROUP BY "tenantId", id HAVING count(*) > 1
        UNION ALL SELECT "tenantId", id FROM task_executions      GROUP BY "tenantId", id HAVING count(*) > 1
        UNION ALL SELECT "tenantId", id FROM suggestion_photos    GROUP BY "tenantId", id HAVING count(*) > 1
        UNION ALL SELECT "tenantId", id FROM location_suggestions GROUP BY "tenantId", id HAVING count(*) > 1
    ) d;

    IF v_dupes > 0 THEN
        RAISE EXCEPTION
            'Phase 3M composite-key migration aborted: % duplicate (tenantId, id) group(s). No changes were made.',
            v_dupes;
    END IF;

    RAISE NOTICE 'Phase 3M composite-key pre-flight passed.';
END $$;

CREATE UNIQUE INDEX "payments_tenantId_id_key"             ON "payments"             ("tenantId", id);
CREATE UNIQUE INDEX "vendors_tenantId_id_key"              ON "vendors"              ("tenantId", id);
CREATE UNIQUE INDEX "ownership_contracts_tenantId_id_key"   ON "ownership_contracts"  ("tenantId", id);
CREATE UNIQUE INDEX "inspection_photos_tenantId_id_key"    ON "inspection_photos"    ("tenantId", id);
CREATE UNIQUE INDEX "inspections_tenantId_id_key"          ON "inspections"          ("tenantId", id);
CREATE UNIQUE INDEX "task_execution_photos_tenantId_id_key" ON "task_execution_photos" ("tenantId", id);
CREATE UNIQUE INDEX "task_executions_tenantId_id_key"      ON "task_executions"      ("tenantId", id);
CREATE UNIQUE INDEX "suggestion_photos_tenantId_id_key"    ON "suggestion_photos"    ("tenantId", id);
CREATE UNIQUE INDEX "location_suggestions_tenantId_id_key" ON "location_suggestions" ("tenantId", id);
