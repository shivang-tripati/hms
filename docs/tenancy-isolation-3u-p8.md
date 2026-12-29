# Phase 3U-P8 - Journal Entry Tenant Ownership (NOT NULL)

**Verdict: PASS.**

`journal_entries.tenantId` is now `NOT NULL`. This was the last nullable tenant
column in the schema. Every production journal-entry write path was audited; all
of them already stamped an owner through the scoped delegate, and the one route
that builds its payload by hand now states the owner explicitly. The clone
preflight found zero journal entries, so there was no NULL owner, no unknown
owner, and no cross-tenant child to resolve. The conversion was proved with
database-level NULL/unknown-owner rejection, a fail-fast guard exercise against
a real NULL row, spoofing and ownership-move tests, and a full tenancy
rehearsal. No backfill was performed and no row was repaired, deleted, or
reassigned.

Second-tenant onboarding remains **BLOCKED** - not by a nullable tenant column
anymore, but by the remaining isolation gaps listed in section 12.

---

## 1. Scope and non-goals

### In scope

- Read-only audit of every journal-entry write path and relationship.
- Preflight `journal_entries` on a disposable clone of `hms_backup.dump`.
- Convert `journal_entries.tenantId` from nullable to `NOT NULL` with a
  fail-fast migration.
- Prove the conversion at the database level and with regression tests.

### Explicit non-goals

- Adding composite `(tenantId, ...)` foreign keys to `journal_entries`.
- Changing the global `entryNumber` uniqueness rule.
- Changing `ON DELETE` behaviour on the invoice/receipt/payment links.
- Suspended-tenant cleanup, lint debt, or the legacy-upload incident.
- Enabling second-tenant onboarding.
- Contacting production. Every operation targeted `hms_test`, a disposable
  clone, or a disposable rehearsal database on the local test container.

---

## 2. Baseline

| Gate | Result |
|---|---|
| Full suite before the change | 26 files / 415 tests passed (end of Phase 3U-P7) |
| New tests added | 12 |
| Full suite after the change | **26 files / 427 tests passed** (single-worker run, 103.03s) |
| Focused `write-path-isolation` + `tenancy-integrity` suites | **139 / 139 passed** (127 before this phase) |
| `tsc --noEmit` | clean |
| `prisma validate` | valid |
| `prisma generate` | succeeded |
| Migrations before the change | 29 |
| Migrations after the change | 30 |
| `hms_backup.dump` SHA-256 | `911B3C61CE48B37A70254A9325414B4D33521A63A539E97F7965E0E07E1133B6` (unchanged) |

Journal-entry database objects confirmed before the change (on `hms_test`):

- `journal_entries_tenantId_fkey` - `ON UPDATE CASCADE ON DELETE RESTRICT`.
- Referencing foreign keys (4): `invoices_journalEntryId_fkey` (SET NULL),
  `payments_journalEntryId_fkey` (SET NULL),
  `receipts_journalEntryId_fkey` (SET NULL),
  `journal_lines_journalId_fkey` (CASCADE).
- Indexes `journal_entries_entryNumber_key` (unique, **global**),
  `journal_entries_pkey`, `journal_entries_tenantId_idx`; **no** composite FK
  on `journal_entries` in either direction.

---

## 3. Write-path audit

Every production path that can create or mutate a journal entry was read end to
end (API routes, services, nested writes, raw SQL). Git history was not used.

| # | Path | Operation | Authoritative owner | Enforcement | Risk |
|---|---|---|---|---|---|
| 1 | `POST /api/accounting/journal-entries` (`src/app/api/accounting/journal-entries/route.ts:91,100,109`) | create entry + lines | `requireActiveTenant()` -> scoped `journalEntry.create`; now also states `tenantId: ctx.organizationId` on the entry and its lines | scoped delegate + typed by the now-required column | none |
| 2 | `createJournalEntry` (`src/lib/accounting.ts:88-107`) | shared create used by all three journal builders | caller passes the scoped transaction (`TenantScopedDb`), which force-stamps `tenantId`; the payload is cast `as never` because it omits the owner | scoped delegate rejects conflicting `tenantId` and rewrites ownership on update | none |
| 3 | `createInvoiceJournal` (`src/lib/accounting.ts:318`; callers `src/app/api/invoices/route.ts:146`, `src/app/api/invoices/[id]/route.ts:160`) | invoice posting journal | scoped `tx`; owner derived from the active tenant transaction | scoped delegate | none |
| 4 | `createReceiptJournal` (`src/lib/accounting.ts:445`; caller `src/app/api/receipts/route.ts:105`) | receipt journal | scoped `tx` | scoped delegate | none |
| 5 | `createPaymentJournal` (`src/lib/accounting.ts:524`; caller `src/app/api/accounting/payments/route.ts:73`) | payment journal | scoped `tx` | scoped delegate | none |
| 6 | `POST .../[id]/post` and `.../[id]/void` (`src/app/api/accounting/journal-entries/[id]/{post,void}/route.ts`) | status-only update | scoped read + scoped update; ownership columns never written | delegate scopes reads/writes | none |
| 7 | `GET .../[id]` and list route | reads only | scoped reads | delegate scopes reads | none |

Also checked and found clean:

- No `journalEntry.upsert`, `journalEntry.createMany`, raw `INSERT INTO
  journal_entries`, or nested `journalEntries: { create }` anywhere in `src/`
  outside the paths above.
- `journalEntrySchema` (`src/lib/validations.ts`) has no `tenantId` field, so
  nothing a caller sends can conflict with the delegate-stamped owner.
- No seed or script creates a journal entry. `scripts/seed-test.ts` only cleans
  them up.

**No defect was found.** The scoped delegate already rejected creating a
journal entry for another tenant and re-pointing one to another tenant. Dropping
`tenantId` from the manual POST payload would have produced a runtime stamp, not
a wrong owner; stating it explicitly (section 6) satisfies the type system and
documents the invariant.

### Application validation vs database enforcement

The journal entry's owned children (`journal_lines`, invoices, receipts,
payments) are guarded by the **application** (scoped delegate ->
`TenantScopeError`), not by the database: `journal_entries` carries no composite
`(tenantId, ...)` foreign key, and its child link columns
(`invoices.journalEntryId`, etc.) are nullable. The migration verifies no
existing link crosses tenants; a raw SQL row pointing at another tenant's entry
would still be accepted by PostgreSQL unless the write goes through the scoped
delegate. Composite FKs remain a separate phase (section 11).

---

## 4. Disposable-clone preflight

`hms_backup.dump` was restored into `hms_clone_3u_p8` (disposable naming pattern
enforced by the destructive-operation guard). The dump is pre-tenancy and
records 2 migrations; `prisma migrate deploy` closed history to **30 total -
the exact state production will be in when this migration runs**. Read-only
checks then passed:

| Check | Result |
|---|---|
| `journal_entries` rows | 0 |
| NULL `tenantId` | **0** |
| Unknown organization references | **0** |
| Distinct tenants on journal entries | 0 |
| Invoices whose tenant differs from their entry's tenant | **0** |
| Receipts whose tenant differs from their entry's tenant | **0** |
| Payments whose tenant differs from their entry's tenant | **0** |
| Journal lines whose tenant differs from their entry's tenant | **0** |
| Children linked under a NULL-owned entry | **0** |
| Duplicate `entryNumber` (impossible; reported anyway) | **0** |

No row was repaired, deleted, or reassigned.

---

## 5. Migration

`prisma/migrations/20261021240000_journal_entry_tenant_not_null/migration.sql`

The migration runs `SET LOCAL lock_timeout = '5s'` and a `DO $$` fail-fast
preflight before any DDL. It raises with a counted, explicit message if any of
the following holds:

1. any `journal_entries."tenantId" IS NULL`;
2. any `tenantId` with no matching `organizations.id`;
3. any invoice whose tenant differs from its journal entry's tenant
   (`invoices.tenantId` is `NOT NULL` as of Phase 3U-P5);
4. any receipt whose tenant differs from its journal entry's tenant
   (`receipts.tenantId` is `NOT NULL` as of Phase 3U-P6);
5. any payment whose tenant differs from its journal entry's tenant
   (`payments.tenantId` is `NOT NULL`);
6. any journal line whose tenant differs from its journal entry's tenant
   (`journal_lines.tenantId` is `NOT NULL`).

All four child-side columns in checks 3-6 and the journal-entry side itself are
total once check 1 has passed, so these checks compare `tenantId` values
directly - there is no nullable side left that could be an unresolved legacy
state.

Only then:

```sql
ALTER TABLE "journal_entries" ALTER COLUMN "tenantId" SET NOT NULL;
```

No backfill, no data repair, no index or FK added or dropped, and no `ON DELETE`
action changed.

### Guard failure proved safely

On a second disposable clone (`hms_clone_3u_p8_guard`), after deploying to 30,
the constraint was deliberately relaxed and one NULL-owner row was inserted to
simulate the pre-migration legacy state. Running the migration script with
`ON_ERROR_STOP=1` aborted at the preflight:

```text
ERROR:  Phase 3U-P8 journal_entries NOT NULL aborted: 1 row(s) have a NULL
        tenantId. No changes were made. Do not guess ownership; resolve the
        source row(s) first.
```

Post-check: `is_nullable` was still `YES`, the NULL row was still present
(1 row), and no DDL had run. The clone was then dropped (section 10). This is a
deliberate simulation on a disposable database, not a production state; it
proves the fail-fast path does not alter a database it refuses to migrate.

---

## 6. Schema and application changes

`prisma/schema.prisma`:

```prisma
tenantId          String        // Phase 3U-P8: NOT NULL; every write path stamps an owner
tenant            Organization  @relation(fields: [tenantId], references: [id])
```

The required column and relation surfaced 8 typed sites, each fixed minimally:

- **Production (1 site):**
  - `src/app/api/accounting/journal-entries/route.ts:92` - the POST payload now
    states `tenantId: ctx.organizationId` (the nested line create already did).
- **Tests (7 sites):** `tests/int/accounting.test.ts` (2) and
  `tests/int/write-path-isolation.test.ts` (5) now state the owner explicitly.
  The shared helper in `src/lib/accounting.ts` keeps its `as never` payload: the
  scoped delegate stamps the owner at runtime, and the cast documents that the
  caller intentionally does not duplicate it.
- `tests/int/tenancy-integrity.test.ts` already stated the owner explicitly and
  needed no type fix.

---

## 7. Database-level proof

### Disposable clone (`hms_clone_3u_p8`, 30 migrations)

| Operation | Result |
|---|---|
| Column nullability after migration | `is_nullable = NO` |
| Raw INSERT with NULL `tenantId` | rejected, SQLSTATE `23502` |
| Raw INSERT with an unknown organization | rejected, SQLSTATE `23503` (`journal_entries_tenantId_fkey`) |
| Valid same-tenant INSERT | accepted; visible inside the transaction; rolled back cleanly (0 entries persisted) |
| Journal-entry foreign keys after migration | unchanged (`tenantId` RESTRICT; invoice/receipt/payment SET NULL; journal line CASCADE) |
| Composite keys on `journal_entries` after migration | 0 in both directions; only single-column FKs |
| Indexes after migration | unchanged (3: `journal_entries_entryNumber_key`, `journal_entries_pkey`, `journal_entries_tenantId_idx`) |
| Preserved SQL-only objects | all 7 composite FKs present; `holdings_tenantId_id_key` present |
| Journal-entry ownership invariants (NULL, unknown, cross invoice/receipt/payment/journal-line) | all 0 |
| Migration guard against a real NULL row | aborted with the counted message; constraint and row unchanged |

### Final schema re-verified on `hms_test` after the suite

| Check | Result |
|---|---|
| `journal_entries.tenantId` nullability | `NO` |
| Migrations applied | 30 |
| Remaining nullable tenant columns | **none** |
| Remaining composite FKs | all 7 present |
| `holdings_tenantId_id_key` | present |
| Journal-entry and ledger ownership invariants | all 0 |

---

## 8. Automated tests

Added to `tests/int/write-path-isolation.test.ts` in the
`Phase 3U-P8: journal_entries.tenantId NOT NULL` block (12 tests):

1. `journal_entries.tenantId` reports `is_nullable = NO` in
   `information_schema`.
2. A scoped create stamps the active tenant on the entry **and** its lines.
3. A raw INSERT with NULL `tenantId` fails with Prisma `P2010` /
   `originalCode 23502`, and nothing is persisted.
4. A raw INSERT with an unknown organization fails with `P2010` /
   `originalCode 23503`, and nothing is persisted.
5. **Application-level:** a scoped create with another tenant's `tenantId` is
   rejected with `TenantScopeError`.
6. **Application-level:** an update re-pointing an entry at another tenant is
   rejected and ownership is unchanged.
7. **Application-level:** a scoped journal-line create against another tenant's
   entry is rejected with `TenantScopeError`.
8. **Application-level:** an update linking an invoice to another tenant's entry
   is rejected.
9. A status update (post/void shape) still succeeds and ownership is preserved.
10. Deleting an entry cascades its lines, as before.
11. A duplicate `entryNumber` is rejected (the global-uniqueness rule is
    deliberately unchanged by this phase).
12. The journal-entry foreign keys are preserved exactly and `journal_entries_tenant*`
    names contain only `journal_entries_tenantId_fkey` - no composite key was
    added.

The cross-tenant tests are explicitly labelled application-level; the
database-level negative tests assert SQLSTATE codes from real PostgreSQL
errors. Existing coverage that already proves neighbouring invariants remains
in place and passing: `accounting.test.ts` (journal numbering and balancing),
`journal-tenancy.test.ts` (ledger ownership in journals), and the
scoped-delegate suites.

### Pre-existing tests adapted to the new constraint (assertions unchanged)

Two integrity tests deliberately constructed a NULL owner, which is no longer
reachable through normal writes:

- `tests/int/tenancy-integrity.test.ts` - `NULL_TENANT_ID` detection still
  plants an un-stamped `journal_entries` row and asserts the verifier reports
  it. Because the column is now `NOT NULL`, the test temporarily drops the
  constraint on the disposable test database, plants the row, runs the
  verifier, and restores the constraint in a `finally` block. Assertions are
  unchanged.
- `tests/int/tenancy-integrity.test.ts` - `UNTENANTED_PARENT` does the same for
  its un-owned parent before asserting the journal-line finding, with the same
  guaranteed restore.

Both tests run single-worker and restore `SET NOT NULL` before returning, even
on assertion failure. No production or shared database is involved.

---

## 9. Verification

| Gate | Result |
|---|---|
| `npx prisma validate` | valid |
| `npx prisma generate` | succeeded |
| `npx tsc --noEmit` | clean |
| Focused `write-path-isolation` + `tenancy-integrity` suites | **139 / 139 passed** |
| Full Vitest suite, single worker | **26 files / 427 tests passed** (103.03s) |
| `npm run rehearse:tenancy` | **PASS**, migration history closed (30 migrations, including `20261021240000_journal_entry_tenant_not_null`), clone restore OK, business data unchanged, tenant coverage complete, legacy role mapping correct, settings cardinality PASS, tenant integrity 23 tables / 34 relationships / **0 violations** |
| Rehearsal source dump | reported unchanged by the rehearsal itself |
| `hms_backup.dump` SHA-256 after all work | `911B3C61CE48B37A70254A9325414B4D33521A63A539E97F7965E0E07E1133B6` (identical, 86549 bytes) |

No persistent or baseline failures occurred in this phase. Repository-wide lint
was not a passing gate before this phase and was not changed by it; the known
pre-existing total remains **1491 problems (1202 errors, 289 warnings)** from
Phase 3Q. No check above is claimed as passed unless it actually ran and
passed.

---

## 10. Cleanup and final inventory

| Item | Result |
|---|---|
| Clone database | `hms_clone_3u_p8` dropped |
| Guard-proof clone | `hms_clone_3u_p8_guard` dropped |
| Rehearsal database | `hms_rehearsal` dropped by the rehearsal |
| Final database inventory | `hms_test` (plus the container's internal `postgres`) only |

---

## 11. Journal-entry-to-parent composite FK: viability

Still not installable. On the child side the link columns
(`invoices.journalEntryId`, `payments.journalEntryId`,
`receipts.journalEntryId`, `journal_lines.journalId`) are owned and their owners
are `NOT NULL`, but the link columns themselves remain nullable (SET NULL is the
current delete action). More importantly, the **parent** side is the blocker:
`journal_entries` has no `(tenantId, id)` unique key, which a composite FK
requires. A future, explicitly scoped phase would first add that key (modelled
the same way as `holdings_tenantId_id_key`, which is created manually and not
represented in Prisma), then install the composite FKs with `ON DELETE SET
NULL` on the three invoice/receipt/payment edges and `ON DELETE CASCADE` on
journal lines, matching current behaviour. The same missing key blocks the
`ledgers` parent edges from Phase 3U-P7. Not covered in this phase, by
instruction.

---

## 12. Remaining blockers

- **Second-tenant onboarding remains BLOCKED.**
- **No tenant column is nullable anymore** (verified after this phase).
- **Prisma does not model the manually managed database constraints.** The
  seven composite FKs and the holdings unique index must survive future
  `migrate diff` runs.
- **No composite FK covers `journal_entries` or `ledgers` as parents.** Those
  parent tables lack the `(tenantId, id)` unique key a composite FK needs, so
  raw SQL can still create cross-tenant links the application would refuse.
- **The ledger self-parent hierarchy has no tenant guard** beyond the one-time
  migration check.
- **Suspended-tenant holdings can still have `status` changed by cleanup.** No
  ownership impact; lifecycle policy is unresolved.
- **Repository-wide lint still fails** with pre-existing debt.
- **Legacy uploads remain an open operational incident.**
- **Business numbers remain globally unique** (`journal_entries.entryNumber`,
  invoice numbers).

---

## 13. Next safest step

Do not enable second-tenant onboarding yet. The nullable-tenant-column track is
finished; the next step is a read-only **onboarding-readiness audit** that
enumerates every remaining isolation assumption (composite parent keys, the
ledger parent hierarchy, suspended-tenant lifecycle, global business numbers,
legacy uploads) and verifies each against the scoped delegate and database
constraints before any second tenant is created. That audit should be its own
phase and should not change schema.

```text
ledgers.tenantId            nullable -> NOT NULL  [converted 2026-10-21]
journal_entries.tenantId    nullable -> NOT NULL  [converted 2026-10-21]
remaining nullable tenant columns: none
```

---

**Production was never contacted.** The source dump was opened read-only and
its hash and byte size were identical before and after. All clones and scratch
databases were dropped before completion. No commit was made; the working tree
is left uncommitted. Second-tenant onboarding remains blocked.
