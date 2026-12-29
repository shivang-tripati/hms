-- Phase 3U-P7 :: LEDGER TENANT OWNERSHIP (NOT NULL)
--
-- Converts ledgers."tenantId" from nullable to NOT NULL.
--
-- WHY LEDGERS
--   * Every application write path already stamps a tenant before the row is
--     persisted, or fails closed when it cannot:
--       - POST /api/accounting/ledgers       -> scoped ledger.create
--       - POST /api/accounting/vendors       -> scoped ledger.create x2
--       - POST /api/clients                  -> scoped ledger.create x2
--       - getOrCreateClientLedger            -> scoped ledger.create
--         (src/lib/accounting.ts)               (delegate stamps)
--       - getOrCreateVendorLedger            -> scoped ledger.create
--         (src/lib/accounting.ts)               (delegate stamps)
--       - getOrCreateSystemAccount           -> explicit tenantId, fails
--         (src/lib/system-accounts.ts)          closed without one
--   * ledgers."tenantId" already carries a RESTRICT foreign key to
--     organizations, and (tenantId, code) is unique per tenant.
--   * The disposable clone of the production backup has 3 ledgers, zero NULL
--     owners, zero unknown owners, zero cross-tenant client/vendor/receipt/
--     payment/journal-line references, and zero cross-tenant parent links.
--
-- SCOPE
--   * Only the ledgers."tenantId" nullability changes. No column is dropped or
--     added, and every existing foreign key keeps its current ON DELETE action
--     (parentId self SET NULL, tenant RESTRICT; children: clients SET NULL,
--     journalLines/payments.cashBank/receipts/vendors RESTRICT,
--     payments.liabilityLedger SET NULL).
--   * No backfill: a NULL owner is a defect to report, never to guess.
--   * No index and no composite foreign key is added for ledgers in this
--     phase.
--
-- LOCKING
--   * A bounded lock timeout prevents this DDL from waiting forever behind an
--     unrelated transaction.
SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
    v_nulls           bigint;
    v_unknown         bigint;
    v_bad_client      bigint;
    v_bad_vendor      bigint;
    v_bad_receipt     bigint;
    v_bad_pay_cash    bigint;
    v_bad_pay_liab    bigint;
    v_bad_line        bigint;
    v_bad_parent      bigint;
BEGIN
    SELECT count(*) INTO v_nulls
      FROM ledgers
     WHERE "tenantId" IS NULL;
    IF v_nulls > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P7 ledgers NOT NULL aborted: % row(s) have a NULL tenantId. No changes were made. Do not guess ownership; resolve the source row(s) first.',
            v_nulls;
    END IF;

    SELECT count(*) INTO v_unknown
      FROM ledgers l
     WHERE NOT EXISTS (
               SELECT 1 FROM organizations o WHERE o.id = l."tenantId"
           );
    IF v_unknown > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P7 ledgers NOT NULL aborted: % row(s) reference a tenantId with no matching organization. No changes were made.',
            v_unknown;
    END IF;

    -- Every child side below owns its tenant unconditionally (clients P4,
    -- receipts P6, vendors/journal_lines/payments since the tenant foundation),
    -- and the ledger side is total once the NULL check above has passed, so
    -- each reference is compared in full.

    SELECT count(*) INTO v_bad_client
      FROM clients c
      JOIN ledgers l ON l.id = c."ledgerId"
     WHERE c."tenantId" <> l."tenantId";
    IF v_bad_client > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P7 ledgers NOT NULL aborted: % client(s) reference a ledger owned by a different tenant. No changes were made.',
            v_bad_client;
    END IF;

    SELECT count(*) INTO v_bad_vendor
      FROM vendors v
      JOIN ledgers l ON l.id = v."ledgerId"
     WHERE v."tenantId" <> l."tenantId";
    IF v_bad_vendor > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P7 ledgers NOT NULL aborted: % vendor(s) reference a ledger owned by a different tenant. No changes were made.',
            v_bad_vendor;
    END IF;

    SELECT count(*) INTO v_bad_receipt
      FROM receipts r
      JOIN ledgers l ON l.id = r."cashBankLedgerId"
     WHERE r."tenantId" <> l."tenantId";
    IF v_bad_receipt > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P7 ledgers NOT NULL aborted: % receipt(s) reference a ledger owned by a different tenant. No changes were made.',
            v_bad_receipt;
    END IF;

    SELECT count(*) INTO v_bad_pay_cash
      FROM payments p
      JOIN ledgers l ON l.id = p."cashBankLedgerId"
     WHERE p."tenantId" <> l."tenantId";
    IF v_bad_pay_cash > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P7 ledgers NOT NULL aborted: % payment(s) reference a cash/bank ledger owned by a different tenant. No changes were made.',
            v_bad_pay_cash;
    END IF;

    SELECT count(*) INTO v_bad_pay_liab
      FROM payments p
      JOIN ledgers l ON l.id = p."liabilityLedgerId"
     WHERE p."tenantId" <> l."tenantId";
    IF v_bad_pay_liab > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P7 ledgers NOT NULL aborted: % payment(s) reference a liability ledger owned by a different tenant. No changes were made.',
            v_bad_pay_liab;
    END IF;

    SELECT count(*) INTO v_bad_line
      FROM journal_lines jl
      JOIN ledgers l ON l.id = jl."ledgerId"
     WHERE jl."tenantId" <> l."tenantId";
    IF v_bad_line > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P7 ledgers NOT NULL aborted: % journal line(s) reference a ledger owned by a different tenant. No changes were made.',
            v_bad_line;
    END IF;

    -- Self-referencing group hierarchy: a child ledger must share its parent's
    -- tenant. Both sides are total once the NULL check above has passed.
    SELECT count(*) INTO v_bad_parent
      FROM ledgers c
      JOIN ledgers p ON p.id = c."parentId"
     WHERE c."tenantId" <> p."tenantId";
    IF v_bad_parent > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P7 ledgers NOT NULL aborted: % ledger(s) have a parent owned by a different tenant. No changes were made.',
            v_bad_parent;
    END IF;

    RAISE NOTICE 'Phase 3U-P7 ledgers pre-flight passed.';
END $$;

ALTER TABLE "ledgers" ALTER COLUMN "tenantId" SET NOT NULL;
