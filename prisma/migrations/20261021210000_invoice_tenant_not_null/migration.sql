-- Phase 3U-P5 :: INVOICE TENANT OWNERSHIP (NOT NULL)
--
-- Converts invoices."tenantId" from nullable to NOT NULL.
--
-- WHY INVOICES
--   * Every application write path already stamps a tenant before the row is
--     persisted, and each is covered by tests:
--       - POST /api/invoices            -> tenantTransaction invoice.create
--                                          (explicit ctx.organizationId in the
--                                          line-item branch; the scoped
--                                          delegate stamps the pass-through
--                                          branch)
--       - PUT  /api/invoices/[id]       -> scoped update; the delegate forces
--                                          the tenant into where and data;
--                                          ownership is never in the payload
--       - receipts create/delete        -> scoped invoice.update (paidAmount
--                                          and status only)
--       - src/lib/accounting.ts         -> scoped invoice.update
--         createInvoiceJournal             (journalEntryId only)
--       - nested invoice items          -> scoped nested-create stamping
--   * invoices."tenantId" already carries a RESTRICT foreign key to
--     organizations.
--   * The disposable clone of the production backup has zero NULL owners,
--     zero unknown owners, zero cross-tenant client/booking/journal links,
--     and zero cross-tenant child links (invoice_items, receipts).
--
-- SCOPE
--   * Only the invoices."tenantId" nullability changes. No column is dropped
--     or added, and every existing foreign key keeps its current ON DELETE
--     action (client/booking/hsnCode RESTRICT, journalEntry SET NULL,
--     tenant RESTRICT; children invoice_items CASCADE, receipts RESTRICT).
--   * No backfill: a NULL owner is a defect to report, never to guess.
--   * No index and no composite foreign key is added for invoices in this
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
    v_bad_client     bigint;
    v_bad_booking    bigint;
    v_bad_journal    bigint;
    v_bad_item       bigint;
    v_bad_receipt    bigint;
BEGIN
    SELECT count(*) INTO v_nulls
      FROM invoices
     WHERE "tenantId" IS NULL;
    IF v_nulls > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P5 invoices NOT NULL aborted: % row(s) have a NULL tenantId. No changes were made. Do not guess ownership; resolve the source row(s) first.',
            v_nulls;
    END IF;

    SELECT count(*) INTO v_unknown
      FROM invoices i
     WHERE NOT EXISTS (
               SELECT 1 FROM organizations o WHERE o.id = i."tenantId"
           );
    IF v_unknown > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P5 invoices NOT NULL aborted: % row(s) reference a tenantId with no matching organization. No changes were made.',
            v_unknown;
    END IF;

    -- Clients are fully owned as of Phase 3U-P4, so every invoice -> client
    -- link is compared in full.
    SELECT count(*) INTO v_bad_client
      FROM invoices i
      JOIN clients c ON c.id = i."clientId"
     WHERE i."tenantId" <> c."tenantId";
    IF v_bad_client > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P5 invoices NOT NULL aborted: % invoice(s) reference a client owned by a different tenant. No changes were made.',
            v_bad_client;
    END IF;

    -- Bookings are fully owned as of Phase 3U-P3, so every invoice -> booking
    -- link is compared in full.
    SELECT count(*) INTO v_bad_booking
      FROM invoices i
      JOIN bookings b ON b.id = i."bookingId"
     WHERE i."tenantId" <> b."tenantId";
    IF v_bad_booking > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P5 invoices NOT NULL aborted: % invoice(s) reference a booking owned by a different tenant. No changes were made.',
            v_bad_booking;
    END IF;

    -- Journal entries are still nullable, so only links where the journal
    -- carries an owner are compared.
    SELECT count(*) INTO v_bad_journal
      FROM invoices i
      JOIN journal_entries j ON j.id = i."journalEntryId"
     WHERE j."tenantId" IS NOT NULL
       AND i."tenantId" <> j."tenantId";
    IF v_bad_journal > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P5 invoices NOT NULL aborted: % invoice(s) link a journal entry owned by a different tenant. No changes were made.',
            v_bad_journal;
    END IF;

    -- invoice_items are NOT NULL since Phase 3J; the invoice side is total
    -- once the NULL check above has passed.
    SELECT count(*) INTO v_bad_item
      FROM invoice_items it
      JOIN invoices i ON i.id = it."invoiceId"
     WHERE it."tenantId" <> i."tenantId";
    IF v_bad_item > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P5 invoices NOT NULL aborted: % invoice item(s) belong to a different tenant than their invoice. No changes were made.',
            v_bad_item;
    END IF;

    -- Receipts are still nullable, so only receipts that carry an owner are
    -- compared.
    SELECT count(*) INTO v_bad_receipt
      FROM receipts r
      JOIN invoices i ON i.id = r."invoiceId"
     WHERE r."tenantId" IS NOT NULL
       AND r."tenantId" <> i."tenantId";
    IF v_bad_receipt > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P5 invoices NOT NULL aborted: % receipt(s) reference an invoice owned by a different tenant. No changes were made.',
            v_bad_receipt;
    END IF;

    RAISE NOTICE 'Phase 3U-P5 invoices pre-flight passed.';
END $$;

ALTER TABLE "invoices" ALTER COLUMN "tenantId" SET NOT NULL;
