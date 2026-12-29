-- Phase 3U-P8 :: JOURNAL ENTRY TENANT OWNERSHIP (NOT NULL)
--
-- Converts journal_entries."tenantId" from nullable to NOT NULL, eliminating
-- the final nullable tenant-ownership column in the Phase 3U audit.
--
-- WHY JOURNAL ENTRIES
--   * Every application write path already stamps an owner before the row is
--     persisted, or fails closed:
--       - createJournalEntry (src/lib/accounting.ts)  -> tenant-scoped tx
--         (invoice, receipt, and payment journal helpers); the scoped delegate
--         force-stamps tenantId and rejects a conflicting value.
--       - POST /api/accounting/journal-entries        -> tenantDb(ctx).
--       - POST .../post and .../void                  -> update status only;
--         the scoped delegate rewrites tenantId to the active tenant, so an
--         entry can never be moved across tenants.
--   * journal_entries."tenantId" already carries a RESTRICT foreign key to
--     organizations, entryNumber is globally unique, and (tenantId) is indexed.
--   * The disposable clone of the production backup has zero journal entries,
--     so there are no NULL owners, no unknown owners, no cross-tenant children,
--     and no children under an unowned entry.
--
-- SCOPE
--   * Only journal_entries."tenantId" nullability changes. No column is dropped
--     or added. Every existing foreign key keeps its current ON DELETE action
--     (tenant RESTRICT; invoices/receipts/payments SET NULL; journal_lines
--     CASCADE) and its ON UPDATE CASCADE.
--   * No backfill: a NULL owner is a defect to report, never to guess.
--   * No index and no composite foreign key is added for journal_entries in
--     this phase.
--
-- LOCKING
--   * A bounded lock timeout prevents this DDL from waiting forever behind an
--     unrelated transaction.
SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
    v_nulls        bigint;
    v_unknown      bigint;
    v_bad_invoice  bigint;
    v_bad_receipt  bigint;
    v_bad_payment  bigint;
    v_bad_line     bigint;
BEGIN
    SELECT count(*) INTO v_nulls
      FROM journal_entries
     WHERE "tenantId" IS NULL;
    IF v_nulls > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P8 journal_entries NOT NULL aborted: % row(s) have a NULL tenantId. No changes were made. Do not guess ownership; resolve the source row(s) first.',
            v_nulls;
    END IF;

    SELECT count(*) INTO v_unknown
      FROM journal_entries j
     WHERE NOT EXISTS (
               SELECT 1 FROM organizations o WHERE o.id = j."tenantId"
           );
    IF v_unknown > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P8 journal_entries NOT NULL aborted: % row(s) reference a tenantId with no matching organization. No changes were made.',
            v_unknown;
    END IF;

    -- Every referencing row below owns its tenant unconditionally (invoices P5,
    -- receipts P6, payments and journal_lines earlier), and the entry side is
    -- total once the NULL check above has passed, so each linked row is
    -- compared in full.

    SELECT count(*) INTO v_bad_invoice
      FROM invoices i
      JOIN journal_entries j ON j.id = i."journalEntryId"
     WHERE i."tenantId" <> j."tenantId";
    IF v_bad_invoice > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P8 journal_entries NOT NULL aborted: % invoice(s) reference a journal entry owned by a different tenant. No changes were made.',
            v_bad_invoice;
    END IF;

    SELECT count(*) INTO v_bad_receipt
      FROM receipts r
      JOIN journal_entries j ON j.id = r."journalEntryId"
     WHERE r."tenantId" <> j."tenantId";
    IF v_bad_receipt > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P8 journal_entries NOT NULL aborted: % receipt(s) reference a journal entry owned by a different tenant. No changes were made.',
            v_bad_receipt;
    END IF;

    SELECT count(*) INTO v_bad_payment
      FROM payments p
      JOIN journal_entries j ON j.id = p."journalEntryId"
     WHERE p."tenantId" <> j."tenantId";
    IF v_bad_payment > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P8 journal_entries NOT NULL aborted: % payment(s) reference a journal entry owned by a different tenant. No changes were made.',
            v_bad_payment;
    END IF;

    SELECT count(*) INTO v_bad_line
      FROM journal_lines jl
      JOIN journal_entries j ON j.id = jl."journalId"
     WHERE jl."tenantId" <> j."tenantId";
    IF v_bad_line > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P8 journal_entries NOT NULL aborted: % journal line(s) belong to a different tenant than their journal entry. No changes were made.',
            v_bad_line;
    END IF;

    RAISE NOTICE 'Phase 3U-P8 journal_entries pre-flight passed.';
END $$;

ALTER TABLE "journal_entries" ALTER COLUMN "tenantId" SET NOT NULL;
