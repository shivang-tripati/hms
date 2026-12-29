-- Phase 3A :: COMPANY SETTINGS ISOLATION
--
-- Enforces the one-settings-row-per-tenant invariant at the database level.
--
-- Safety properties:
--   * Additive only. No existing row is updated, deleted or merged.
--   * The legacy CompanySettings row keeps its exact id and every business value;
--     only a unique index is added.
--   * Aborts BEFORE creating the index if the invariant is already violated, so
--     existing conflicting rows are reported rather than silently repaired.
--
-- Note on nullability: "tenantId" stays NULLABLE. Postgres unique indexes treat
-- NULLs as distinct, so any number of not-yet-scoped rows may still coexist.
-- Tightening to NOT NULL is deferred until the application writes tenantId on
-- every insert (Phase 3B).

-- ------------------------------------------------------------------
-- 1. Fail loudly if the invariant is already violated
-- ------------------------------------------------------------------
DO $$
DECLARE
    offenders TEXT;
BEGIN
    SELECT string_agg(dupes::text, ', ')
      INTO offenders
      FROM (
        SELECT "tenantId" AS dupes
          FROM company_settings
         WHERE "tenantId" IS NOT NULL
         GROUP BY "tenantId"
        HAVING count(*) > 1
      ) d;

    IF offenders IS NOT NULL THEN
        RAISE EXCEPTION
            'Cannot enforce one settings row per tenant: these tenantIds have multiple '
            'company_settings rows: %. Resolve the duplicates manually; this migration '
            'will not delete or merge rows.', offenders;
    END IF;

    RAISE NOTICE 'No duplicate company_settings rows detected';
END $$;

-- ------------------------------------------------------------------
-- 2. Enforce uniqueness going forward
-- ------------------------------------------------------------------
CREATE UNIQUE INDEX "company_settings_tenantId_key" ON "company_settings"("tenantId");