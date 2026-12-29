-- Phase 3L — third `tenantId NOT NULL` group: the two NESTED-ONLY children.
--
-- SCOPE: invoice_items and journal_lines. The remaining 12 tenant-owned models
-- stay nullable.
--
-- WHY THESE TWO ARE READY NOW (they were explicitly deferred in Phase 3K)
--   1. NESTING PROVEN AND NOW ENFORCED. A repository scan shows NEITHER model is
--      ever created directly - there is no `invoiceItem.create` or
--      `journalLine.create` anywhere. Every row is written as a nested child:
--        invoice_items  - `items: { createMany: ... }` inside tx.invoice.create
--                          (src/app/api/invoices/route.ts,
--                           src/app/api/invoices/[id]/route.ts)
--        journal_lines  - `lines: { create: ... }` inside tx.journalEntry.create
--                          (src/lib/accounting.ts x3)
--   2. Phase 3K deferred them precisely because nested writes bypass
--      tenantScopedDelegate. Phase 3L closed that centrally: enforceNested()
--      stamps tenantId on every nested create/createMany/upsert-create and
--      validates nested connect/set/connectOrCreate ownership, driven by
--      NESTED_TENANT_CHILDREN and guarded against drift from the schema.
--   3. Every one of those call sites runs on the tenant-scoped client, which
--      since Phase 3L is obtained only through tenantTransaction(ctx, cb) - the
--      raw Prisma client is no longer reachable from any route.
--   4. PARENTS VALIDATED. invoiceItem.parent (invoiceId/bookingId) and
--      journalLine.ledgerId are covered by TENANT_PARENT_REFS plus the
--      route-level assertTenantReferences calls in the journal-entries route.
--   5. No direct update/delete/upsert path exists on either model.
--
-- PRE-FLIGHT: aborts if any prerequisite is not met. Nothing is repaired,
-- backfilled or renumbered; the migration simply fails.
--
-- NOTE ON ROW COUNTS: journal_lines is empty in the current backup, so for that
-- table this is proven by write-path analysis rather than existing data.

DO $$
DECLARE
    v_nulls   bigint;
    v_unknown bigint;
BEGIN
    SELECT count(*) INTO v_nulls FROM (
        SELECT id FROM invoice_items  WHERE "tenantId" IS NULL
        UNION ALL SELECT id FROM journal_lines WHERE "tenantId" IS NULL
    ) d;

    IF v_nulls > 0 THEN
        RAISE EXCEPTION
            'Phase 3L nested-child NOT NULL aborted: % row(s) still have a NULL tenantId. No changes were made. Resolve with `npm run db:verify -- verify` (NULL_TENANT_ID).',
            v_nulls;
    END IF;

    SELECT count(*) INTO v_unknown FROM (
        SELECT id FROM invoice_items t WHERE NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = t."tenantId")
        UNION ALL SELECT id FROM journal_lines t WHERE NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = t."tenantId")
    ) d;

    IF v_unknown > 0 THEN
        RAISE EXCEPTION
            'Phase 3L nested-child NOT NULL aborted: % row(s) reference a tenantId with no matching organization. No changes were made.',
            v_unknown;
    END IF;

    RAISE NOTICE 'Phase 3L pre-flight passed for the nested-child group.';
END $$;

ALTER TABLE "invoice_items" ALTER COLUMN "tenantId" SET NOT NULL;
ALTER TABLE "journal_lines" ALTER COLUMN "tenantId" SET NOT NULL;