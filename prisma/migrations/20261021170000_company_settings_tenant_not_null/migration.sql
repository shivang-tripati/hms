-- Phase 3U-P1 :: COMPANY SETTINGS TENANT OWNERSHIP (NOT NULL)
--
-- Converts company_settings."tenantId" from nullable to NOT NULL.
--
-- WHY COMPANY SETTINGS
--   * Every application write path is tenant-scoped and server-authoritative
--     (src/lib/tenancy/settings-init.ts and src/app/api/settings/route.ts).
--   * company_settings."tenantId" is already unique, enforcing one settings row
--     per tenant.
--   * The disposable rehearsal snapshot has one row and zero NULL owners.
--   * The remaining tenantless fixture is test-only; it is being converted to
--     an explicit tenant in Phase 3U-P1.
--
-- SAFETY
--   * Fail-fast preflight runs before any DDL. Nothing is repaired or guessed.
--   * No business row, id, amount, or date is modified.
--   * The existing organization foreign key is preserved unchanged.
--   * No index is added or removed in this migration.
--
-- LOCKING
--   * A bounded lock timeout prevents this table rewrite from waiting forever
--     behind an unrelated transaction.
SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
    v_nulls   bigint;
    v_unknown bigint;
    v_dupes   bigint;
BEGIN
    SELECT count(*) INTO v_nulls
      FROM company_settings
     WHERE "tenantId" IS NULL;
    IF v_nulls > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P1 company_settings NOT NULL aborted: % row(s) have a NULL tenantId. No changes were made. Do not guess ownership; resolve the source row(s) first.',
            v_nulls;
    END IF;

    SELECT count(*) INTO v_unknown
      FROM company_settings cs
     WHERE NOT EXISTS (
               SELECT 1 FROM organizations o WHERE o.id = cs."tenantId"
           );
    IF v_unknown > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P1 company_settings NOT NULL aborted: % row(s) reference a tenantId with no matching organization. No changes were made.',
            v_unknown;
    END IF;

    SELECT count(*) INTO v_dupes
      FROM (
        SELECT "tenantId"
          FROM company_settings
         WHERE "tenantId" IS NOT NULL
         GROUP BY "tenantId"
        HAVING count(*) > 1
      ) d;
    IF v_dupes > 0 THEN
        RAISE EXCEPTION
            'Phase 3U-P1 company_settings NOT NULL aborted: % tenant(s) own multiple settings rows. No changes were made.',
            v_dupes;
    END IF;

    RAISE NOTICE 'Phase 3U-P1 company_settings pre-flight passed.';
END $$;

ALTER TABLE "company_settings" ALTER COLUMN "tenantId" SET NOT NULL;
