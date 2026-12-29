-- Phase 2 :: LEGACY TENANT + BACKFILL
--
-- Derives the legacy tenant identity from the EXISTING verified business
-- record (company_settings) rather than hard-coding a company name, then
-- backfills every tenant-owned table in place.
--
-- Properties:
--   * deterministic  - the Organization id IS company_settings.id
--   * idempotent     - re-running after a reset/restore creates no duplicates
--   * non-destructive- only UPDATE ... SET "tenantId"; no DELETE, no re-create,
--                      no business value is touched, primary keys are untouched
--   * fail-loud      - aborts if the legacy identity is ambiguous or if any
--                      tenant-owned row is left without a tenantId

-- ------------------------------------------------------------------
-- 1. Legacy tenant identity
-- ------------------------------------------------------------------
-- The legacy business is identified by its own settings row.
DO $$
DECLARE
    n           INT;
    legacy_id   TEXT;
    legacy_nm   TEXT;
    legacy_slug TEXT;
    stranded    BIGINT;
BEGIN
    SELECT count(*) INTO n FROM company_settings;

    -- Case A: fresh install. No settings row AND no business data means there
    -- is no legacy business to represent. This is a no-op, not a failure.
    IF n = 0 THEN
        SELECT (
            (SELECT count(*) FROM users) + (SELECT count(*) FROM holdings)
          + (SELECT count(*) FROM clients) + (SELECT count(*) FROM bookings)
          + (SELECT count(*) FROM invoices) + (SELECT count(*) FROM ledgers)
          + (SELECT count(*) FROM vendors) + (SELECT count(*) FROM cities)
        ) INTO stranded;

        IF stranded > 0 THEN
            RAISE EXCEPTION
                'Cannot derive the legacy tenant: company_settings is empty but % business row(s) '
                'already exist. Refusing to invent a tenant - restore the settings row and re-run.',
                stranded;
        END IF;

        RAISE NOTICE 'No company_settings row and no business data: nothing to backfill.';
        RETURN;
    END IF;

    -- Case B: more than one settings row is genuinely ambiguous.
    IF n > 1 THEN
        RAISE EXCEPTION
            'Cannot derive the legacy tenant: expected exactly 1 company_settings row, found %. '
            'Refusing to guess.', n;
    END IF;

    SELECT id, "companyName" INTO legacy_id, legacy_nm
      FROM company_settings
     LIMIT 1;

    IF legacy_nm IS NULL OR btrim(legacy_nm) = '' THEN
        RAISE EXCEPTION 'Cannot derive the legacy tenant: company_settings.companyName is empty.';
    END IF;

    -- Normalised slug: lowercase, non-alphanumerics collapsed to '-', trimmed.
    legacy_slug := trim(both '-' FROM
        lower(regexp_replace(legacy_nm, '[^a-zA-Z0-9]+', '-', 'g')));

    IF legacy_slug = '' THEN
        RAISE EXCEPTION 'Cannot derive a slug from company name "%"', legacy_nm;
    END IF;

    -- The legacy business is always a direct tenant: no parent reseller.
    INSERT INTO organizations (id, name, slug, type, status, "parentId", "createdAt", "updatedAt")
    VALUES (legacy_id, legacy_nm, legacy_slug, 'TENANT', 'ACTIVE', NULL, now(), now())
    ON CONFLICT (id) DO NOTHING;

    RAISE NOTICE 'Legacy tenant: id=% name=% slug=%', legacy_id, legacy_nm, legacy_slug;
END $$;

-- ------------------------------------------------------------------
-- 2. Membership backfill
-- ------------------------------------------------------------------
-- Documented legacy role mapping (see docs/tenancy-migration.md):
--     User.role = ADMIN -> MembershipRole.ADMIN
--     User.role = STAFF -> MembershipRole.STAFF
-- OWNER is intentionally NOT auto-granted: nothing today distinguishes an
-- owner from an administrator, and granting it would be an invented elevation.
-- No SuperAdmin concept is introduced. Membership ids are md5-derived so the
-- statement is deterministic and re-runnable.
DO $$
DECLARE
    legacy_id TEXT;
BEGIN
    SELECT id INTO legacy_id FROM company_settings LIMIT 1;

    -- Case A (fresh install): no legacy tenant was created, so there is
    -- nothing to attach memberships to.
    IF legacy_id IS NULL THEN
        RAISE NOTICE 'No legacy tenant present: skipping membership backfill.';
        RETURN;
    END IF;

    INSERT INTO organization_memberships
        (id, "userId", "organizationId", role, "createdAt", "updatedAt")
    SELECT
        md5('hms-legacy-membership:' || u.id || ':' || legacy_id),
        u.id,
        legacy_id,
        CASE u.role
            WHEN 'ADMIN' THEN 'ADMIN'::"MembershipRole"
            ELSE 'STAFF'::"MembershipRole"
        END,
        now(),
        now()
    FROM users u
    ON CONFLICT ("userId", "organizationId") DO NOTHING;

    RAISE NOTICE 'Legacy memberships created for % user(s)', (SELECT count(*) FROM users);
END $$;

-- ------------------------------------------------------------------
-- 3. Backfill every tenant-owned table
-- ------------------------------------------------------------------
-- Explicit reviewed list (NOT a blanket sweep). Tables deliberately excluded:
--   cities, holding_types, hsn_codes -> shared platform reference data
--   users                            -> identity; linked via memberships
--   organizations, organization_memberships -> tenancy metadata itself
UPDATE advertisements     SET "tenantId" = cs.id FROM company_settings cs WHERE advertisements."tenantId"     IS NULL;
UPDATE bookings            SET "tenantId" = cs.id FROM company_settings cs WHERE bookings."tenantId"            IS NULL;
UPDATE clients             SET "tenantId" = cs.id FROM company_settings cs WHERE clients."tenantId"             IS NULL;
UPDATE company_settings    SET "tenantId" = company_settings.id WHERE company_settings."tenantId" IS NULL;
UPDATE holding_photos      SET "tenantId" = cs.id FROM company_settings cs WHERE holding_photos."tenantId"       IS NULL;
UPDATE holdings            SET "tenantId" = cs.id FROM company_settings cs WHERE holdings."tenantId"             IS NULL;
UPDATE inspection_photos   SET "tenantId" = cs.id FROM company_settings cs WHERE inspection_photos."tenantId"    IS NULL;
UPDATE inspections         SET "tenantId" = cs.id FROM company_settings cs WHERE inspections."tenantId"          IS NULL;
UPDATE invoice_items       SET "tenantId" = cs.id FROM company_settings cs WHERE invoice_items."tenantId"        IS NULL;
UPDATE invoices            SET "tenantId" = cs.id FROM company_settings cs WHERE invoices."tenantId"             IS NULL;
UPDATE journal_entries     SET "tenantId" = cs.id FROM company_settings cs WHERE journal_entries."tenantId"      IS NULL;
UPDATE journal_lines       SET "tenantId" = cs.id FROM company_settings cs WHERE journal_lines."tenantId"        IS NULL;
UPDATE ledgers             SET "tenantId" = cs.id FROM company_settings cs WHERE ledgers."tenantId"              IS NULL;
UPDATE location_suggestions SET "tenantId" = cs.id FROM company_settings cs WHERE location_suggestions."tenantId" IS NULL;
UPDATE maintenance_records SET "tenantId" = cs.id FROM company_settings cs WHERE maintenance_records."tenantId"  IS NULL;
UPDATE ownership_contracts SET "tenantId" = cs.id FROM company_settings cs WHERE ownership_contracts."tenantId"  IS NULL;
UPDATE payments            SET "tenantId" = cs.id FROM company_settings cs WHERE payments."tenantId"             IS NULL;
UPDATE receipts            SET "tenantId" = cs.id FROM company_settings cs WHERE receipts."tenantId"             IS NULL;
UPDATE suggestion_photos   SET "tenantId" = cs.id FROM company_settings cs WHERE suggestion_photos."tenantId"    IS NULL;
UPDATE task_execution_photos SET "tenantId" = cs.id FROM company_settings cs WHERE task_execution_photos."tenantId" IS NULL;
UPDATE task_executions     SET "tenantId" = cs.id FROM company_settings cs WHERE task_executions."tenantId"      IS NULL;
UPDATE tasks               SET "tenantId" = cs.id FROM company_settings cs WHERE tasks."tenantId"                IS NULL;
UPDATE vendors             SET "tenantId" = cs.id FROM company_settings cs WHERE vendors."tenantId"              IS NULL;

-- ------------------------------------------------------------------
-- 4. Verify the backfill is complete
-- ------------------------------------------------------------------
-- Every tenant-owned table must have zero remaining NULL tenantIds, otherwise
-- the whole migration is rolled back.
DO $$
DECLARE
    t         TEXT;
    remaining INT;
    offenders TEXT[] := '{}';
    tables    TEXT[] := ARRAY[
        'advertisements', 'bookings', 'clients', 'company_settings', 'holding_photos',
        'holdings', 'inspection_photos', 'inspections', 'invoice_items',
        'invoices', 'journal_entries', 'journal_lines', 'ledgers',
        'location_suggestions', 'maintenance_records', 'ownership_contracts',
        'payments', 'receipts', 'suggestion_photos', 'task_execution_photos',
        'task_executions', 'tasks', 'vendors'
    ];
BEGIN
    FOREACH t IN ARRAY tables LOOP
        EXECUTE format('SELECT count(*) FROM %I WHERE "tenantId" IS NULL', t) INTO remaining;
        IF remaining > 0 THEN
            offenders := array_append(offenders, t || '=' || remaining);
        END IF;
    END LOOP;

    IF array_length(offenders, 1) IS NOT NULL THEN
        RAISE EXCEPTION
            'Backfill incomplete - rows still without a tenantId: %', offenders;
    END IF;

    RAISE NOTICE 'Backfill verified complete across % tenant-owned tables', array_length(tables, 1);
END $$;