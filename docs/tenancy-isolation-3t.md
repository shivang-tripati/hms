# Phase 3T - Maintenance and Ownership Composite Tenant Foreign Keys

**Verdict: PASS WITH BLOCKERS.**

`maintenance_records` and `ownership_contracts` now each have a
database-enforced composite foreign key from `(tenantId, holdingId)` to
`holdings(tenantId, id)`. A row can no longer reference a holding owned by
another tenant, even through raw SQL. Both constraints were preflighted on a
disposable clone and proved with positive, cross-tenant, and RESTRICT-deletion
tests. The full suite passes when run with a single worker, and the tenancy
rehearsal passes.

Second-tenant onboarding remains **BLOCKED** by the remaining nullable tenant
columns. No further holding-child composite FK with a non-null `tenantId`
remains eligible.

---

## 1. Scope and non-goals

### In scope

- Preflight the existing `maintenance_records`, `ownership_contracts`, and
  `holdings` rows on a disposable clone of `hms_backup.dump`.
- Install both composite foreign keys with the same delete semantics as the
  existing single-column holding foreign keys.
- Prove same-tenant inserts still work.
- Prove cross-tenant inserts fail with SQLSTATE `23503`.
- Prove deleting a referenced holding remains blocked.
- Run the focused tests, full suite, type check, Prisma validation/generation,
  and the tenancy rehearsal.

### Explicit non-goals

- Converting any remaining nullable tenant column.
- Changing Prisma relations, business-number uniqueness, cleanup jobs, uploads,
  or onboarding behaviour.
- Changing the `ownership_contracts` vendor foreign key or its
  `ON DELETE SET NULL` behaviour.
- Fixing repository-wide lint debt or the legacy-upload incident.
- Contacting production. Every operation targeted `hms_test`, a disposable
  clone, or a disposable rehearsal database on the local test container.

---

## 2. Baseline

| Gate | Result |
|---|---|
| Full suite before the change | 26 files / 343 tests passed (final Phase 3S run) |
| Migrations before the change | 20 |
| Composite foreign keys before the change | 5 |
| New tests added | 6 |
| Full suite after the change | 26 files / 349 tests passed (single-worker run) |
| `tsc --noEmit` | clean |
| `prisma validate` | valid |
| `prisma generate` | succeeded |
| `hms_backup.dump` SHA-256 | `911B3C61CE48B37A70254A9325414B4D33521A63A539E97F7965E0E07E1133B6` |

Existing objects confirmed before adding the new constraints:

- `maintenance_records_holdingId_fkey` - single-column FK,
  `ON UPDATE CASCADE ON DELETE RESTRICT`.
- `maintenance_records_tenantId_fkey` - organization FK,
  `ON UPDATE CASCADE ON DELETE RESTRICT`.
- `ownership_contracts_holdingId_fkey` - single-column FK,
  `ON UPDATE CASCADE ON DELETE RESTRICT`.
- `ownership_contracts_tenantId_fkey` - organization FK,
  `ON UPDATE CASCADE ON DELETE RESTRICT`.
- `ownership_contracts_vendorId_fkey` - `ON DELETE SET NULL`; untouched.
- `holdings_tenantId_id_key` - unique, valid, non-partial index on
  `(tenantId, id)`.
- Both child `tenantId` and `holdingId` columns are `text NOT NULL`.
- The five existing composite FKs:
  - `holding_photos_tenant_holding_fkey`
  - `inspection_photos_tenant_inspection_fkey`
  - `suggestion_photos_tenant_suggestion_fkey`
  - `task_execution_photos_tenant_execution_fkey`
  - `inspections_tenant_holding_fkey`

After this phase there are **7** composite FKs. The count was verified on both
the clone and `hms_test`.

---

## 3. Disposable-clone preflight

`hms_backup.dump` was restored into `hms_clone_3t`. The dump recorded 2
migrations; `prisma migrate deploy` applied the remaining repository migrations
for **20 total**. The two Phase 3T migrations were then applied, bringing the
clone to **22 migrations**.

Preflight results before adding the constraints:

| Check | Result |
|---|---|
| `maintenance_records` rows | 0 |
| `ownership_contracts` rows | 0 |
| NULL `tenantId` or `holdingId` in either table | **0** |
| Rows referencing a missing holding | **0** |
| Rows whose tenant differs from their holding | **0** |
| `holdings` rows | 1 |
| Holdings with NULL tenant | **0** |
| Holdings with an unknown organization | **0** |
| Duplicate `(tenantId, id)` holdings | **0** |
| Usable unique `(tenantId, id)` index | **present** |
| Child column types | all `text`, all `NOT NULL` |

No row was repaired, deleted, or reassigned. The zero maintenance and ownership
row counts are from the source dump, not from a cleanup step.

---

## 4. Migrations

Both migrations are additive and run a fail-fast preflight before any DDL.

### Maintenance

`prisma/migrations/20261021150000_maintenance_record_tenant_fkey/migration.sql`

The preflight checks every applicable ownership and parent-row condition,
including NULL child columns, orphaned holdings, cross-tenant parents, holdings
with NULL or unknown organizations, duplicate parent composite keys, and the
usable unique index. Any failure raises before DDL. It does not guess ownership.

```sql
ALTER TABLE "maintenance_records"
    ADD CONSTRAINT "maintenance_records_tenant_holding_fkey"
    FOREIGN KEY ("tenantId", "holdingId")
    REFERENCES "holdings" ("tenantId", id)
    ON DELETE RESTRICT ON UPDATE CASCADE;
```

### Ownership

`prisma/migrations/20261021160000_ownership_contract_tenant_fkey/migration.sql`

The preflight repeats the same checks for `ownership_contracts`.

```sql
ALTER TABLE "ownership_contracts"
    ADD CONSTRAINT "ownership_contracts_tenant_holding_fkey"
    FOREIGN KEY ("tenantId", "holdingId")
    REFERENCES "holdings" ("tenantId", id)
    ON DELETE RESTRICT ON UPDATE CASCADE;
```

Both existing single-column holding FKs are retained. The new constraints keep
the existing RESTRICT deletion semantics, so a holding with a maintenance
record or ownership contract still cannot be deleted. The vendor FK and its
`ON DELETE SET NULL` behaviour are unchanged. Both child columns were already
`NOT NULL`; no column type or nullability was changed.

---

## 5. Database-level proof

### Disposable clone

Inside a transaction that was rolled back:

| Operation | Result |
|---|---|
| Insert maintenance record with matching tenant and holding | accepted |
| Insert ownership contract with matching tenant and holding | accepted |
| Maintenance record with a different tenant's holding | rejected, SQLSTATE `23503` |
| Ownership contract with a different tenant's holding | rejected, SQLSTATE `23503` |
| Constraint named by the maintenance rejection | `maintenance_records_tenant_holding_fkey` |
| Constraint named by the ownership rejection | `ownership_contracts_tenant_holding_fkey` |
| Rows persisted by either rejected insert | **0** |
| Delete the referenced holding (maintenance case) | rejected, SQLSTATE `23503` |
| Delete the referenced holding (ownership case) | rejected, SQLSTATE `23503` |
| Constraint named by the maintenance delete | `maintenance_records_holdingId_fkey` |
| Constraint named by the ownership delete | `ownership_contracts_holdingId_fkey` |
| Record, contract, and holding after the rejected deletes | all still present |
| Rows after rollback | 0 maintenance, 0 ownership, 1 holding |

The cross-tenant cases satisfy both single-column FKs, so only the new
composite FKs can reject them. For the RESTRICT cases PostgreSQL reports the
existing single-column holding FK first; the tests therefore assert SQLSTATE
`23503` and the table-constraint prefix rather than only the new constraint
name.

### Proof correction

The first delete attempt reused the source dump's existing holding. That holding
is referenced by a booking, so PostgreSQL correctly blocked the delete through
`bookings_holdingId_fkey` before reaching the maintenance or ownership FK. The
proof was corrected by creating fresh holdings with no other references
(`3t-hold-a` and `3t-hold-b`). The final delete tests are therefore specific to
the two relationships under test.

---

## 6. Automated tests

Added to `tests/int/write-path-isolation.test.ts` in the
`Phase 3T: maintenance and ownership composite tenant foreign keys` block:

1. Accepts a maintenance record whose holding belongs to the same tenant.
2. Rejects a cross-tenant maintenance holding with SQLSTATE `23503` and
   `maintenance_records_tenant_holding_fkey`, and persists nothing.
3. Keeps deletion of a holding referenced by a maintenance record blocked with
   SQLSTATE `23503`, and leaves both rows present.
4. Accepts an ownership contract whose holding belongs to the same tenant.
5. Rejects a cross-tenant ownership holding with SQLSTATE `23503` and
   `ownership_contracts_tenant_holding_fkey`, and persists nothing.
6. Keeps deletion of a holding referenced by an ownership contract blocked with
   SQLSTATE `23503`, and leaves both rows present.

The negative tests use raw SQL with both tenants and both parent holdings
already present. The RESTRICT tests also use raw SQL because Prisma's typed
delete error does not expose SQLSTATE `23503` in its message.

No application code, Prisma schema, or existing FK was changed. The existing
`ownership_contracts_vendorId_fkey` remains `ON DELETE SET NULL`.

---

## 7. Verification

| Gate | Result |
|---|---|
| Focused `write-path-isolation` suite | **50 / 50 passed** |
| Focused `nested-read-isolation` suite | **16 / 16 passed** |
| Full Vitest suite, single worker | **26 files / 349 tests passed** (125.07s) |
| `tsc --noEmit` | clean |
| `prisma validate` | schema valid |
| `prisma generate` | succeeded |
| `npm run rehearse:tenancy -- --dump hms_backup.dump` | **PASS**, 22 migrations, 23 tenant-owned tables, 34 relationships, 0 violations |
| Clone schema after migrations | 22 migrations; 7 composite FKs; both new FKs validated; 0 maintenance / 0 ownership / 1 holding; holdings unique index valid |
| Final `hms_test` schema | 22 migrations; 7 composite FKs; both new FKs validated; 0 NULL/orphaned rows; holdings unique index valid |
| Scratch database inventory after cleanup | `hms_test` only |
| Rehearsal database | `hms_rehearsal` dropped |
| Clone database | `hms_clone_3t` dropped |
| `hms_backup.dump` SHA-256 after cleanup | `911B3C61CE48B37A70254A9325414B4D33521A63A539E97F7965E0E07E1133B6` (unchanged) |

The rehearsal reported no unexpected business-data changes. The clone's
business row counts were unchanged by the proof.

### Test and infrastructure flakiness

Two default-worker full-suite attempts completed **348 / 349** with a 30-second
timeout in the existing analytics test
(`tests/int/nested-read-isolation.test.ts`). The failing file passes in
isolation (**16 / 16**). Live PostgreSQL sampling during the timeout showed no
active query, no blocked lock, and no more than two non-idle backends, matching
the host-side Docker connection-acquisition issue documented in Phase 3S. The
same full suite passed **349 / 349** with `--maxWorkers=1`. No assertion was
changed or weakened.

The rehearsal completed on its first Phase 3T attempt and dropped its database
cleanly.

### Lint

Repository-wide lint was not a passing gate before this phase and was not
changed by it; the known pre-existing total remains **1491 problems (1202
errors, 289 warnings)** from Phase 3Q.

---

## 8. Prisma drift note

Both new composite FKs are installed as SQL only. Prisma's schema is not
restructured into compound relations, so `prisma migrate diff` may report the
constraints as removable. They must be preserved by hand, together with:

- `holding_photos_tenant_holding_fkey`
- `inspection_photos_tenant_inspection_fkey`
- `suggestion_photos_tenant_suggestion_fkey`
- `task_execution_photos_tenant_execution_fkey`
- `inspections_tenant_holding_fkey`
- `maintenance_records_tenant_holding_fkey`
- `ownership_contracts_tenant_holding_fkey`
- the Phase 3Q `holdings_tenantId_id_key` unique index

`prisma validate` and `prisma generate` both pass. Do not run a destructive
`prisma migrate diff` against a database containing these manually managed
objects.

---

## 9. Remaining blockers

- **Second-tenant onboarding remains BLOCKED.**
- **Eight tenant columns remain nullable:** `booking`, `companySettings`,
  `task`, `client`, `invoice`, `receipt`, `ledger`, `journalEntry`.
- **No further holding-child composite FK with a non-null `tenantId` is
  eligible.** The Phase 3T constraints close the remaining pair identified in
  Phase 3S; `booking` has a non-null `holdingId` but a nullable `tenantId`.
- **Prisma does not model the manually managed database constraints.** The
  seven composite FKs and the holdings unique index must survive future
  `migrate diff` runs.
- **Suspended-tenant holdings can still have `status` changed by cleanup.** No
  ownership impact; lifecycle policy is unresolved.
- **Repository-wide lint still fails** with pre-existing debt.
- **Legacy uploads remain an open operational incident.**
- **Business numbers remain globally unique.**
- **Cross-suite database pollution exists outside the tests fixed so far.**
- **Host-side Docker connection acquisition is intermittently slow.** It
  affected default-worker full-suite runs; it is not a schema or tenancy defect.

---

## 10. Next safest step

Do not enable second-tenant onboarding yet. The remaining work is the eight
nullable tenant columns, one model at a time, each with its own preflight,
backfill/cardinality checks, migration, and focused tests. Any change to
business-number uniqueness or cleanup policy needs a separate design decision.

```text
maintenance_records (tenantId, holdingId) -> holdings (tenantId, id)  [installed]
ownership_contracts (tenantId, holdingId) -> holdings (tenantId, id)  [installed]
```

---

**Production was never contacted.** The source dump was opened read-only and its
hash was identical before and after. All clones and scratch databases were
dropped before completion. The working tree was left uncommitted.
