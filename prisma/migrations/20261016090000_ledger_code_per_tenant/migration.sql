-- Phase 3E Slice 5 + Slice 7: ledger codes must be unique PER TENANT, not globally.
--
-- WHY
--   `Ledger.code` was globally UNIQUE. System accounts (SYS-SALES, SYS-CASH, ...)
--   are TENANT-OWNED rows, so two tenants both need a ledger with the same code.
--   Under the global index the second tenant physically CANNOT create its own
--   system accounts — its INSERT fails with P2002. That blocks onboarding any
--   second tenant, and it is why journal creation could not be exercised for a
--   fresh tenant.
--
--   Ledger codes are internal chart-of-accounts identifiers, not customer-facing
--   business numbers. Each tenant needs its own complete chart of accounts, so
--   per-tenant uniqueness is the correct scope.
--
-- PRE-CHECK (run on a disposable clone before applying)
--   SELECT COALESCE("tenantId",'<NULL>'), code, count(*)
--   FROM ledgers GROUP BY 1,2 HAVING count(*) > 1;
--   -> must return 0 rows. Verified 0 on the real backup clone (Phase 3E).
--
-- DATA SAFETY
--   No row is inserted, updated or deleted. This only changes which uniqueness
--   rule applies. Existing ids, codes, amounts and relationships are untouched.
--
-- NULLABILITY CAVEAT (documented, not fixed here)
--   Postgres treats NULLs as distinct in a unique index, so rows with a NULL
--   tenantId are NOT deduplicated by this index. That is intentional at this
--   stage: tenantId is still nullable, and the tenancy-integrity verifier
--   reports every NULL_TENANT_ID row. Tightening that is Phase 3E Slice 6 and
--   is deliberately a separate migration.

-- Two differently-named unique indexes on `code` can exist depending on which
-- migration created the table, so drop BOTH defensively before creating the
-- per-tenant one. Verified against the disposable clone:
--   ledgers_code_key  UNIQUE (code)
DROP INDEX IF EXISTS "Ledger_code_key";
DROP INDEX IF EXISTS "ledgers_code_key";

CREATE UNIQUE INDEX "Ledger_tenantId_code_key" ON "ledgers"("tenantId", "code");