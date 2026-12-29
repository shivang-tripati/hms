-- Phase 3T :: OWNERSHIP CONTRACT COMPOSITE TENANT FOREIGN KEY
--
-- Adds:
--   ownership_contracts ("tenantId", "holdingId") -> holdings ("tenantId", id)
--   ON DELETE RESTRICT ON UPDATE CASCADE
--
-- WHY THIS CONSTRAINT
--   The existing single-column FK proves only that the holding exists. It does
--   not prove that the ownership contract and holding belong to the same
--   tenant. This composite FK closes that gap at the database layer,
--   independent of the application's scoped delegates and tenant-reference
--   checks.
--
-- SAFETY
--   * Preflight runs before any DDL. It reports NULL ownership, orphaned
--     holdings, cross-tenant parents, holdings with unknown organizations,
--     duplicate parent composite keys, and a missing/unusable parent index.
--     Nothing is repaired or guessed.
--   * Both child columns are already NOT NULL. No nullability changes.
--   * The existing single-column FKs remain in place. This constraint keeps
--     the existing ON DELETE RESTRICT deletion semantics, so a holding with an
--     ownership contract still cannot be deleted. The vendor FK and its
--     ON DELETE SET NULL behaviour are untouched.
--   * The referenced key is the SQL-managed UNIQUE (tenantId, id) index added
--     in Phase 3Q.
--
-- PRISMA NOTE
--   This constraint is installed as SQL only. Prisma's schema is not
--   restructured into a compound relation, so `prisma migrate diff` may report
--   it as removable. It must be preserved by hand, together with the Phase 3N,
--   Phase 3R, and Phase 3S composite FKs and the Phase 3Q holdings unique index.

DO $$
DECLARE
    v_nulls            bigint;
    v_orphans          bigint;
    v_mismatches       bigint;
    v_holding_nulls    bigint;
    v_holding_unknown  bigint;
    v_dupes            bigint;
    v_index            bigint;
BEGIN
    SELECT count(*) INTO v_nulls
      FROM ownership_contracts
     WHERE "tenantId" IS NULL OR "holdingId" IS NULL;
    IF v_nulls > 0 THEN
        RAISE EXCEPTION
            'Phase 3T ownership FK aborted: % row(s) have a NULL tenantId or holdingId. No changes were made.',
            v_nulls;
    END IF;

    SELECT count(*) INTO v_orphans
      FROM ownership_contracts c
     WHERE NOT EXISTS (SELECT 1 FROM holdings p WHERE p.id = c."holdingId");
    IF v_orphans > 0 THEN
        RAISE EXCEPTION
            'Phase 3T ownership FK aborted: % row(s) reference a missing holding. No changes were made.',
            v_orphans;
    END IF;

    SELECT count(*) INTO v_mismatches
      FROM ownership_contracts c
      JOIN holdings p ON p.id = c."holdingId"
     WHERE c."tenantId" <> p."tenantId";
    IF v_mismatches > 0 THEN
        RAISE EXCEPTION
            'Phase 3T ownership FK aborted: % row(s) belong to a different tenant than their holding. No changes were made.',
            v_mismatches;
    END IF;

    SELECT count(*) INTO v_holding_nulls
      FROM holdings
     WHERE "tenantId" IS NULL;
    IF v_holding_nulls > 0 THEN
        RAISE EXCEPTION
            'Phase 3T ownership FK aborted: % holding(s) have a NULL tenantId. No changes were made.',
            v_holding_nulls;
    END IF;

    SELECT count(*) INTO v_holding_unknown
      FROM holdings h
      LEFT JOIN organizations o ON o.id = h."tenantId"
     WHERE o.id IS NULL;
    IF v_holding_unknown > 0 THEN
        RAISE EXCEPTION
            'Phase 3T ownership FK aborted: % holding(s) reference an unknown organization. No changes were made.',
            v_holding_unknown;
    END IF;

    SELECT count(*) INTO v_dupes
      FROM (
        SELECT "tenantId", id
          FROM holdings
         GROUP BY "tenantId", id
        HAVING count(*) > 1
      ) d;
    IF v_dupes > 0 THEN
        RAISE EXCEPTION
            'Phase 3T ownership FK aborted: % duplicate holdings (tenantId, id) group(s). No changes were made.',
            v_dupes;
    END IF;

    SELECT count(*) INTO v_index
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
     WHERE c.relname = 'holdings_tenantId_id_key'
       AND i.indisunique
       AND i.indisvalid
       AND i.indpred IS NULL
       AND i.indexprs IS NULL;
    IF v_index <> 1 THEN
        RAISE EXCEPTION
            'Phase 3T ownership FK aborted: usable UNIQUE (tenantId, id) index is missing. No changes were made.';
    END IF;

    RAISE NOTICE 'Phase 3T ownership composite-FK preflight passed.';
END $$;

ALTER TABLE "ownership_contracts"
    ADD CONSTRAINT "ownership_contracts_tenant_holding_fkey"
    FOREIGN KEY ("tenantId", "holdingId")
    REFERENCES "holdings" ("tenantId", id)
    ON DELETE RESTRICT ON UPDATE CASCADE;
