-- Phase 3R :: HOLDING PHOTO COMPOSITE TENANT FOREIGN KEY
--
-- Adds:
--   holding_photos ("tenantId", "holdingId") -> holdings ("tenantId", id)
--   ON DELETE CASCADE ON UPDATE CASCADE
--
-- WHY THIS CONSTRAINT
--   The existing single-column FK only proves that the holding exists. It does
--   not prove that the photo and holding belong to the same tenant. This
--   composite FK closes that gap at the database layer, independent of the
--   application's scoped delegates and tenant-reference checks.
--
-- SAFETY
--   * Preflight runs before any DDL. It reports NULL ownership, orphaned
--     holdings, cross-tenant parents, and duplicate parent composite keys.
--     Nothing is repaired or guessed.
--   * Both child columns are already NOT NULL. No nullability changes.
--   * The existing single-column FK remains in place. This constraint is
--     additional and keeps the same CASCADE deletion semantics, so no delete
--     path changes.
--   * The referenced key is the SQL-managed UNIQUE (tenantId, id) index added
--     in Phase 3Q.
--
-- PRISMA NOTE
--   This constraint is installed as SQL only. Prisma's schema is not
--   restructured into a compound relation, so `prisma migrate diff` may report
--   it as removable. It must be preserved by hand, together with the Phase 3N
--   composite FKs and the Phase 3Q holdings unique index.

DO $$
DECLARE
    v_nulls      bigint;
    v_orphans    bigint;
    v_mismatches bigint;
    v_dupes      bigint;
    v_index      bigint;
BEGIN
    SELECT count(*) INTO v_nulls
      FROM holding_photos
     WHERE "tenantId" IS NULL OR "holdingId" IS NULL;
    IF v_nulls > 0 THEN
        RAISE EXCEPTION
            'Phase 3R holding-photo FK aborted: % row(s) have a NULL tenantId or holdingId. No changes were made.',
            v_nulls;
    END IF;

    SELECT count(*) INTO v_orphans
      FROM holding_photos c
     WHERE NOT EXISTS (SELECT 1 FROM holdings p WHERE p.id = c."holdingId");
    IF v_orphans > 0 THEN
        RAISE EXCEPTION
            'Phase 3R holding-photo FK aborted: % row(s) reference a missing holding. No changes were made.',
            v_orphans;
    END IF;

    SELECT count(*) INTO v_mismatches
      FROM holding_photos c
      JOIN holdings p ON p.id = c."holdingId"
     WHERE c."tenantId" <> p."tenantId";
    IF v_mismatches > 0 THEN
        RAISE EXCEPTION
            'Phase 3R holding-photo FK aborted: % row(s) belong to a different tenant than their holding. No changes were made.',
            v_mismatches;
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
            'Phase 3R holding-photo FK aborted: % duplicate holdings (tenantId, id) group(s). No changes were made.',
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
            'Phase 3R holding-photo FK aborted: usable UNIQUE (tenantId, id) index is missing. No changes were made.';
    END IF;

    RAISE NOTICE 'Phase 3R holding-photo composite-FK preflight passed.';
END $$;

ALTER TABLE "holding_photos"
    ADD CONSTRAINT "holding_photos_tenant_holding_fkey"
    FOREIGN KEY ("tenantId", "holdingId")
    REFERENCES "holdings" ("tenantId", id)
    ON DELETE CASCADE ON UPDATE CASCADE;
