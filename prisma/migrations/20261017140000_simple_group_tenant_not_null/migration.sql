-- Phase 3M — fourth `tenantId NOT NULL` group: small, fully-enumerated write surfaces.
--
-- SCOPE: task_executions, payments, vendors. The remaining 9 tenant-owned
-- models stay nullable.
--
-- WHY THESE THREE ARE READY
--
-- task_executions
--   * Four write sites, all scoped:
--       POST /api/tasks/[id]/executions
--       POST /api/holdings/[id]/inspections   (ad-hoc execution)
--       PUT /api/tasks/[id]/review            (x2)
--   * Parent `taskId` is in TENANT_PARENT_REFS and is validated on create AND on
--     update (Phase 3K closed the re-parent hole).
--   * Nested `photos` are task_execution_photos, already NOT NULL since 3J and
--     centrally stamped since 3L.
--   * No raw write, no scheduled job, no auto-create.
--
-- payments
--   * Two write sites, both scoped: POST /api/accounting/payments (create, then
--     createPaymentJournal inside the same transaction) and the journal
--     back-link update in accounting.ts.
--   * Parents vendorId / cashBankLedgerId / liabilityLedgerId are all in
--     TENANT_PARENT_REFS and route-level paymentRelations.
--
-- vendors
--   * Five write sites, all scoped. Parent ledgerId is in TENANT_PARENT_REFS;
--     cityId is shared reference data and is intentionally unfiltered.
--   * Nested payments / holdings / contracts are centrally enforced since 3L.
--
-- DELIBERATELY NOT CONVERTED IN THIS PHASE (see docs/tenancy-isolation-3m.md)
--   company_settings, bookings
--       Both were proven on write paths, but the Phase 3B legacy backfill
--       regression suite (tests/int/tenancy-backfill.test.ts) exercises the
--       backfill by creating NULL-tenant rows, and derives the legacy tenant
--       FROM company_settings. Converting them makes that fixture impossible to
--       create. Rather than delete or weaken that coverage, these two stay
--       nullable this phase. The backfill remains the safety net for genuinely
--       legacy NULL rows on the models that still permit them.
--   holding  - parent of six tenant-owned relations, and the source from which
--              maintenance-scheduler derives a task's tenantId.
--   task     - the platform scheduler copies `holding.tenantId`, so task cannot
--              be NOT NULL before holding is.
--   invoice, receipt, journal_entry, ledger, client
--            - larger transactional surfaces and auto-created ledgers that
--              Phase 3M did not re-prove end to end.
--
-- PRE-FLIGHT: aborts if any prerequisite is not met. Nothing is repaired,
-- backfilled or renumbered; the migration simply fails.

DO $$
DECLARE
    v_nulls   bigint;
    v_unknown bigint;
BEGIN
    SELECT count(*) INTO v_nulls FROM (
        SELECT id FROM task_executions WHERE "tenantId" IS NULL
        UNION ALL SELECT id FROM payments WHERE "tenantId" IS NULL
        UNION ALL SELECT id FROM vendors  WHERE "tenantId" IS NULL
    ) d;

    IF v_nulls > 0 THEN
        RAISE EXCEPTION
            'Phase 3M simple-group NOT NULL aborted: % row(s) still have a NULL tenantId. No changes were made. Resolve with `npm run db:verify -- verify` (NULL_TENANT_ID).',
            v_nulls;
    END IF;

    SELECT count(*) INTO v_unknown FROM (
        SELECT id FROM task_executions t WHERE NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = t."tenantId")
        UNION ALL SELECT id FROM payments t WHERE NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = t."tenantId")
        UNION ALL SELECT id FROM vendors  t WHERE NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = t."tenantId")
    ) d;

    IF v_unknown > 0 THEN
        RAISE EXCEPTION
            'Phase 3M simple-group NOT NULL aborted: % row(s) reference a tenantId with no matching organization. No changes were made.',
            v_unknown;
    END IF;

    RAISE NOTICE 'Phase 3M pre-flight passed for the simple group.';
END $$;

ALTER TABLE "task_executions" ALTER COLUMN "tenantId" SET NOT NULL;
ALTER TABLE "payments"        ALTER COLUMN "tenantId" SET NOT NULL;
ALTER TABLE "vendors"         ALTER COLUMN "tenantId" SET NOT NULL;