-- Phase 3U-P6 :: RECEIPT TENANT OWNERSHIP (NOT NULL)
--
-- Converts receipts."tenantId" from nullable to NOT NULL.
--
-- WHY RECEIPTS
--   * Every application write path already stamps a tenant before the row is
--     persisted, and each is covered by tests:
--       - POST /api/receipts            -> tenantTransaction receipt.create
--                                          (scoped delegate stamps the
--                                          payload; parsed data has no tenant
--                                          field a caller could control)
--       - DELETE /api/receipts/[id]     -> scoped receipt.delete
--       - DELETE /api/invoices/[id]     -> scoped receipt.deleteMany
--                                          (invoice cleanup)
--       - src/lib/accounting.ts         -> scoped receipt.update
--         createReceiptJournal             (journalEntryId link only)
--   * receipts."tenantId" already carries a RESTRICT foreign key to
--     organizations.
--   * The disposable clone of the production backup has zero receipts, so
--     there are zero NULL owners, zero unknown owners, and zero cross-tenant
--     invoice/client/ledger/journal links.
--
-- SCOPE
--   * Only the receipts."tenantId" nullability changes. No column is dropped
--     or added, and every existing foreign key keeps its current ON DELETE
--     action (client/invoice/cashBankLedger RESTRICT, journalEntry SET NULL,
--     tenant RESTRICT).
--   * No backfill: a NULL owner is a defect to report, never to guess.
--   * No index and no composite foreign key is added for receipts in this
--     phase.
--
-- LOCKING
--   * A bounded lock timeout prevents this DDL from waiting forever behind an
--     unrelated transaction.
SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
    v_nulls          bigint;
    v_unknown        bigint;
    v_bad_invoice    bigint;
    v_bad_client     bigint;
    v_bad_ledger     bigint;
    v_bad_journal    bigint;
BEGIN
    SELECT count(*) INTO v_nulls
      FROM receipts
     WHERE "tenantId" IS NULL;
    IF v_nulls > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P6 receipts NOT NULL aborted: % row(s) have a NULL tenantId. No changes were made. Do not guess ownership; resolve the source row(s) first.',
            v_nulls;
    END IF;

    SELECT count(*) INTO v_unknown
      FROM receipts r
     WHERE NOT EXISTS (
               SELECT 1 FROM organizations o WHERE o.id = r."tenantId"
           );
    IF v_unknown > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P6 receipts NOT NULL aborted: % row(s) reference a tenantId with no matching organization. No changes were made.',
            v_unknown;
    END IF;

    -- Invoices are fully owned as of Phase 3U-P5, so every receipt ->
    -- invoice link is compared in full.
    SELECT count(*) INTO v_bad_invoice
      FROM receipts r
      JOIN invoices i ON i.id = r."invoiceId"
     WHERE r."tenantId" <> i."tenantId";
    IF v_bad_invoice > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P6 receipts NOT NULL aborted: % receipt(s) reference an invoice owned by a different tenant. No changes were made.',
            v_bad_invoice;
    END IF;

    -- Clients are fully owned as of Phase 3U-P4, so every receipt -> client
    -- link is compared in full.
    SELECT count(*) INTO v_bad_client
      FROM receipts r
      JOIN clients c ON c.id = r."clientId"
     WHERE r."tenantId" <> c."tenantId";
    IF v_bad_client > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P6 receipts NOT NULL aborted: % receipt(s) reference a client owned by a different tenant. No changes were made.',
            v_bad_client;
    END IF;

    -- Ledgers are still nullable. A NULL-owned ledger is an unresolved
    -- legacy state (the UNTENANTED_PARENT class), NOT proof of a cross-tenant
    -- owner, so only links where the ledger itself carries an owner are
    -- compared. The migration neither repairs nor blocks on un-owned ledgers.
    SELECT count(*) INTO v_bad_ledger
      FROM receipts r
      JOIN ledgers l ON l.id = r."cashBankLedgerId"
     WHERE l."tenantId" IS NOT NULL
       AND r."tenantId" <> l."tenantId";
    IF v_bad_ledger > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P6 receipts NOT NULL aborted: % receipt(s) reference a ledger owned by a different tenant. No changes were made.',
            v_bad_ledger;
    END IF;

    -- Journal entries are still nullable, so only links where the journal
    -- carries an owner are compared.
    SELECT count(*) INTO v_bad_journal
      FROM receipts r
      JOIN journal_entries j ON j.id = r."journalEntryId"
     WHERE j."tenantId" IS NOT NULL
       AND r."tenantId" <> j."tenantId";
    IF v_bad_journal > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P6 receipts NOT NULL aborted: % receipt(s) link a journal entry owned by a different tenant. No changes were made.',
            v_bad_journal;
    END IF;

    RAISE NOTICE 'Phase 3U-P6 receipts pre-flight passed.';
END $$;

ALTER TABLE "receipts" ALTER COLUMN "tenantId" SET NOT NULL;
