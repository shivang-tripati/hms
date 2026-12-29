-- Phase 3U-P4 :: CLIENT TENANT OWNERSHIP (NOT NULL)
--
-- Converts clients."tenantId" from nullable to NOT NULL.
--
-- WHY CLIENTS
--   * Every application write path already stamps a tenant before the row is
--     persisted, and each is covered by tests:
--       - POST /api/clients            -> tenantTransaction client.create with
--                                         an explicit ctx.organizationId
--       - PUT  /api/clients/[id]       -> scoped update; the delegate forces
--                                         the tenant into where and data
--       - src/lib/accounting.ts        -> scoped client.update (ledgerId only;
--         getOrCreateClientLedger         ownership column never written)
--       - nested ledger/client writes  -> scoped nested-create stamping
--   * clients."tenantId" already carries a RESTRICT foreign key to
--     organizations.
--   * The disposable clone of the production backup has zero NULL owners,
--     zero unknown owners, and zero cross-tenant ledger/booking/invoice/
--     receipt references.
--
-- SCOPE
--   * Only the clients."tenantId" nullability changes. No column is dropped
--     or added, and every existing foreign key keeps its current ON DELETE
--     action (tenant RESTRICT, ledger SET NULL, city SET NULL).
--   * No backfill: a NULL owner is a defect to report, never to guess.
--   * No index and no composite foreign key is added for clients in this
--     phase. The booking -> client composite FK is a separate future phase.
--
-- LOCKING
--   * A bounded lock timeout prevents this DDL from waiting forever behind an
--     unrelated transaction.
SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
    v_nulls         bigint;
    v_unknown       bigint;
    v_bad_ledger    bigint;
    v_bad_booking   bigint;
    v_bad_invoice   bigint;
    v_bad_receipt   bigint;
BEGIN
    SELECT count(*) INTO v_nulls
      FROM clients
     WHERE "tenantId" IS NULL;
    IF v_nulls > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P4 clients NOT NULL aborted: % row(s) have a NULL tenantId. No changes were made. Do not guess ownership; resolve the source row(s) first.',
            v_nulls;
    END IF;

    SELECT count(*) INTO v_unknown
      FROM clients c
     WHERE NOT EXISTS (
               SELECT 1 FROM organizations o WHERE o.id = c."tenantId"
           );
    IF v_unknown > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P4 clients NOT NULL aborted: % row(s) reference a tenantId with no matching organization. No changes were made.',
            v_unknown;
    END IF;

    -- Ledgers may still have a NULL owner (ledgers.tenantId is nullable), so
    -- links to un-owned ledgers are skipped; genuine cross-tenant links are
    -- compared in full.
    SELECT count(*) INTO v_bad_ledger
      FROM clients c
      JOIN ledgers l ON l.id = c."ledgerId"
     WHERE c."tenantId" IS NOT NULL
       AND c."tenantId" <> l."tenantId";
    IF v_bad_ledger > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P4 clients NOT NULL aborted: % row(s) link a ledger owned by a different tenant. No changes were made.',
            v_bad_ledger;
    END IF;

    -- Bookings are fully owned as of Phase 3U-P3, so every client booking can
    -- be compared in full.
    SELECT count(*) INTO v_bad_booking
      FROM bookings b
      JOIN clients c ON c.id = b."clientId"
     WHERE c."tenantId" IS NOT NULL
       AND b."tenantId" <> c."tenantId";
    IF v_bad_booking > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P4 clients NOT NULL aborted: % booking(s) reference a client owned by a different tenant. No changes were made.',
            v_bad_booking;
    END IF;

    -- Invoices and receipts are still nullable, so only rows that carry BOTH
    -- sides are compared.
    SELECT count(*) INTO v_bad_invoice
      FROM invoices i
      JOIN clients c ON c.id = i."clientId"
     WHERE c."tenantId" IS NOT NULL
       AND i."tenantId" IS NOT NULL
       AND i."tenantId" <> c."tenantId";
    IF v_bad_invoice > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P4 clients NOT NULL aborted: % invoice(s) reference a client owned by a different tenant. No changes were made.',
            v_bad_invoice;
    END IF;

    SELECT count(*) INTO v_bad_receipt
      FROM receipts r
      JOIN clients c ON c.id = r."clientId"
     WHERE c."tenantId" IS NOT NULL
       AND r."tenantId" IS NOT NULL
       AND r."tenantId" <> c."tenantId";
    IF v_bad_receipt > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P4 clients NOT NULL aborted: % receipt(s) reference a client owned by a different tenant. No changes were made.',
            v_bad_receipt;
    END IF;

    -- Duplicates on (tenantId, id) are impossible: "id" is the primary key and
    -- no composite key or foreign key is introduced for clients in this phase.

    RAISE NOTICE 'Phase 3U-P4 clients pre-flight passed.';
END $$;

ALTER TABLE "clients" ALTER COLUMN "tenantId" SET NOT NULL;
