-- Phase 3F Slice 2 — tenant ownership must survive an attempted organization delete.
--
-- BEFORE (audited on the disposable clone, 25 FKs referencing organizations):
--   23 x <table>_tenantId_fkey            ON DELETE SET NULL   <-- silent orphaning
--       organization_memberships_organizationId_fkey  ON DELETE CASCADE
--       organizations_parentId_fkey                   ON DELETE SET NULL
--
-- AFTER: all of the above become ON DELETE RESTRICT.
--
-- WHY
--   `SET NULL` silently stripped tenant ownership from every row an
--   organization owned. Those rows then became invisible to tenant-scoped
--   queries but still visible to global ones, and a replayed backfill would
--   re-stamp them onto an unrelated tenant. Phase 3E observed exactly that.
--   RESTRICT makes deletion REFUSE instead of corrupting.
--
-- WHAT THIS DOES NOT DO
--   - It does NOT delete, reassign, or null out any record.
--   - It does NOT apply NOT NULL to tenantId (still nullable by design here).
--   - It does NOT provide a deletion path. Supported ways to switch a tenant
--     off are suspension (`setOrganizationStatus`) — see src/lib/tenancy/lifecycle.ts.
--     Permanent deletion remains an exceptional, separately-designed operation.
--
-- PRE-FLIGHT DIAGNOSTICS
--   The block below inspects the data BEFORE any change and raises with an
--   actionable message if the database is inconsistent. Ownership orphans
--   (a tenantId that does not resolve to an organization) are fatal: they mean
--   the FK is already out of sync and RESTRICT would mask a deeper problem.
--   NULL tenantId rows are reported as a NOTICE rather than fatal, because
--   tenantId is deliberately still nullable in this phase and RESTRICT does
--   not depend on it being populated.
--
-- DATA SAFETY
--   Purely a referential-action change. No INSERT/UPDATE/DELETE of business
--   rows. Existing organization ids, business ids and values are untouched.

DO $$
DECLARE
    v_orphans  bigint;
    v_nulls    bigint;
BEGIN
    -- Ownership orphans across every tenant-owned table.
    SELECT count(*) INTO v_orphans FROM (
        SELECT i.id FROM invoices i WHERE i."tenantId" IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = i."tenantId")
        UNION ALL SELECT i.id FROM invoice_items i WHERE i."tenantId" IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = i."tenantId")
        UNION ALL SELECT c.id FROM clients c WHERE c."tenantId" IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = c."tenantId")
        UNION ALL SELECT b.id FROM bookings b WHERE b."tenantId" IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = b."tenantId")
        UNION ALL SELECT h.id FROM holdings h WHERE h."tenantId" IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = h."tenantId")
        UNION ALL SELECT v.id FROM vendors v WHERE v."tenantId" IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = v."tenantId")
        UNION ALL SELECT l.id FROM ledgers l WHERE l."tenantId" IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = l."tenantId")
        UNION ALL SELECT j.id FROM journal_entries j WHERE j."tenantId" IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = j."tenantId")
        UNION ALL SELECT j.id FROM journal_lines j WHERE j."tenantId" IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = j."tenantId")
        UNION ALL SELECT r.id FROM receipts r WHERE r."tenantId" IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = r."tenantId")
        UNION ALL SELECT p.id FROM payments p WHERE p."tenantId" IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = p."tenantId")
    ) d;

    IF v_orphans > 0 THEN
        RAISE EXCEPTION
            'Phase 3F Slice 2 aborted: % tenant-owned row(s) reference a tenantId that does not resolve to an organization. Resolve these with `npm run db:verify -- verify` (the tenancy-integrity verifier reports UNKNOWN_TENANT) before applying this migration. No changes were made.',
            v_orphans;
    END IF;

    SELECT count(*) INTO v_nulls FROM (
        SELECT id FROM invoices WHERE "tenantId" IS NULL
        UNION ALL SELECT id FROM invoice_items WHERE "tenantId" IS NULL
        UNION ALL SELECT id FROM clients WHERE "tenantId" IS NULL
        UNION ALL SELECT id FROM bookings WHERE "tenantId" IS NULL
        UNION ALL SELECT id FROM holdings WHERE "tenantId" IS NULL
        UNION ALL SELECT id FROM vendors WHERE "tenantId" IS NULL
        UNION ALL SELECT id FROM ledgers WHERE "tenantId" IS NULL
        UNION ALL SELECT id FROM journal_entries WHERE "tenantId" IS NULL
        UNION ALL SELECT id FROM journal_lines WHERE "tenantId" IS NULL
        UNION ALL SELECT id FROM receipts WHERE "tenantId" IS NULL
        UNION ALL SELECT id FROM payments WHERE "tenantId" IS NULL
    ) d;

    IF v_nulls > 0 THEN
        RAISE NOTICE 'Phase 3F Slice 2: % tenant-owned row(s) have a NULL tenantId. They are unaffected by this migration (RESTRICT does not require a populated tenantId) and are already reported by the tenancy-integrity verifier as NULL_TENANT_ID.', v_nulls;
    END IF;

    RAISE NOTICE 'Phase 3F Slice 2 pre-flight passed: no ownership orphans.';
END $$;

-- ── 1. Tenant ownership FKs: SET NULL -> RESTRICT ────────────────────────────
-- RESTRICT is enforced immediately, which is what we want: a delete that would
-- orphan data must fail at the moment it is attempted.

ALTER TABLE "advertisements"          DROP CONSTRAINT "advertisements_tenantId_fkey";
ALTER TABLE "advertisements"          ADD CONSTRAINT "advertisements_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "bookings"                DROP CONSTRAINT "bookings_tenantId_fkey";
ALTER TABLE "bookings"                ADD CONSTRAINT "bookings_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "clients"                 DROP CONSTRAINT "clients_tenantId_fkey";
ALTER TABLE "clients"                 ADD CONSTRAINT "clients_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "company_settings"        DROP CONSTRAINT "company_settings_tenantId_fkey";
ALTER TABLE "company_settings"        ADD CONSTRAINT "company_settings_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "holding_photos"          DROP CONSTRAINT "holding_photos_tenantId_fkey";
ALTER TABLE "holding_photos"          ADD CONSTRAINT "holding_photos_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "holdings"                DROP CONSTRAINT "holdings_tenantId_fkey";
ALTER TABLE "holdings"                ADD CONSTRAINT "holdings_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "inspection_photos"       DROP CONSTRAINT "inspection_photos_tenantId_fkey";
ALTER TABLE "inspection_photos"       ADD CONSTRAINT "inspection_photos_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "inspections"             DROP CONSTRAINT "inspections_tenantId_fkey";
ALTER TABLE "inspections"             ADD CONSTRAINT "inspections_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "invoice_items"           DROP CONSTRAINT "invoice_items_tenantId_fkey";
ALTER TABLE "invoice_items"           ADD CONSTRAINT "invoice_items_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "invoices"                DROP CONSTRAINT "invoices_tenantId_fkey";
ALTER TABLE "invoices"                ADD CONSTRAINT "invoices_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "journal_entries"         DROP CONSTRAINT "journal_entries_tenantId_fkey";
ALTER TABLE "journal_entries"         ADD CONSTRAINT "journal_entries_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "journal_lines"           DROP CONSTRAINT "journal_lines_tenantId_fkey";
ALTER TABLE "journal_lines"           ADD CONSTRAINT "journal_lines_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "ledgers"                 DROP CONSTRAINT "ledgers_tenantId_fkey";
ALTER TABLE "ledgers"                 ADD CONSTRAINT "ledgers_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "location_suggestions"    DROP CONSTRAINT "location_suggestions_tenantId_fkey";
ALTER TABLE "location_suggestions"    ADD CONSTRAINT "location_suggestions_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "maintenance_records"     DROP CONSTRAINT "maintenance_records_tenantId_fkey";
ALTER TABLE "maintenance_records"     ADD CONSTRAINT "maintenance_records_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "ownership_contracts"     DROP CONSTRAINT "ownership_contracts_tenantId_fkey";
ALTER TABLE "ownership_contracts"     ADD CONSTRAINT "ownership_contracts_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "payments"                DROP CONSTRAINT "payments_tenantId_fkey";
ALTER TABLE "payments"                ADD CONSTRAINT "payments_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "receipts"                DROP CONSTRAINT "receipts_tenantId_fkey";
ALTER TABLE "receipts"                ADD CONSTRAINT "receipts_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "suggestion_photos"       DROP CONSTRAINT "suggestion_photos_tenantId_fkey";
ALTER TABLE "suggestion_photos"       ADD CONSTRAINT "suggestion_photos_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "task_execution_photos"   DROP CONSTRAINT "task_execution_photos_tenantId_fkey";
ALTER TABLE "task_execution_photos"   ADD CONSTRAINT "task_execution_photos_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "task_executions"         DROP CONSTRAINT "task_executions_tenantId_fkey";
ALTER TABLE "task_executions"         ADD CONSTRAINT "task_executions_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "tasks"                   DROP CONSTRAINT "tasks_tenantId_fkey";
ALTER TABLE "tasks"                   ADD CONSTRAINT "tasks_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "vendors"                 DROP CONSTRAINT "vendors_tenantId_fkey";
ALTER TABLE "vendors"                 ADD CONSTRAINT "vendors_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ── 2. Memberships: CASCADE -> RESTRICT ─────────────────────────────────────
-- Reactivation must preserve membership roles, so a membership is preserved
-- data rather than a child row that may be cleaned up automatically. Deleting
-- an organization with members now requires the members to be removed first,
-- deliberately.

ALTER TABLE "organization_memberships" DROP CONSTRAINT "organization_memberships_organizationId_fkey";
ALTER TABLE "organization_memberships" ADD CONSTRAINT "organization_memberships_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ── 3. Organization.parentId: SET NULL -> RESTRICT ───────────────────────────
-- Inspected SEPARATELY, as Phase 3F requires. Under SET NULL, deleting a
-- reseller silently detached its tenants and promoted them to top-level, which
-- loses the reseller relationship with no record of it. Terminating a reseller
-- relationship is a lifecycle change, not a delete.

ALTER TABLE "organizations" DROP CONSTRAINT "organizations_parentId_fkey";
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;