# Phase 3U-P2 - Task Tenant Ownership (NOT NULL)

**Verdict: PASS.**

`tasks.tenantId` is now `NOT NULL`. Every application write path already
stamped an owner before this phase; the audit and the disposable-clone
preflight confirmed it, so no behaviour changed. The conversion was proved with
NULL, unknown-owner, cross-tenant-parent, update-repoint, and
holding-deletion tests, plus a full-migration tenancy rehearsal. No backfill was
performed and no row was repaired, deleted, or reassigned.

Second-tenant onboarding remains **BLOCKED** by the remaining nullable tenant
columns.

---

## 1. Scope and non-goals

### In scope

- Audit every task write path and every task relationship for a way to persist
  an unowned or cross-tenant task.
- Preflight `tasks` on a disposable clone of `hms_backup.dump`.
- Convert `tasks.tenantId` from nullable to `NOT NULL` with a fail-fast
  migration.
- Prove the conversion at the database level and with regression tests.
- Run the focused tests, full suite, type check, Prisma validation/generation,
  and the tenancy rehearsal.

### Explicit non-goals

- Converting `booking`, `client`, `invoice`, `receipt`, `ledger`,
  `journalEntry`, or any other still-nullable tenant column.
- Adding a task composite tenant foreign key or a `(tenantId, id)` unique key.
- Changing `tasks.holdingId` nullability or the `ON DELETE SET NULL` behaviour
  of the task parent foreign keys.
- Changing business-number uniqueness, suspended-tenant cleanup, lint debt, or
  the legacy-upload incident.
- Contacting production. Every operation targeted `hms_test`, a disposable
  clone, or a disposable rehearsal database on the local test container.

---

## 2. Baseline

| Gate | Result |
|---|---|
| Full suite before the change | green at the end of Phase 3U-P1 (26 files) |
| New tests added | 7 |
| Full suite after the change | **26 files / 358 tests passed** (single-worker run, 106.36s) |
| Focused `write-path-isolation` suite | **58 / 58 passed** |
| `tsc --noEmit` | clean |
| `prisma validate` | valid |
| `prisma generate` | succeeded |
| Migrations before the change | 23 |
| Migrations after the change | 24 |
| Composite foreign keys before/after | 7 / 7 (unchanged; none added for tasks) |
| `hms_backup.dump` SHA-256 | `911B3C61CE48B37A70254A9325414B4D33521A63A539E97F7965E0E07E1133B6` (unchanged) |

Task foreign keys confirmed before and after:

- `tasks_tenantId_fkey` - organization FK, `ON DELETE RESTRICT`.
- `tasks_holdingId_fkey`, `tasks_bookingId_fkey`,
  `tasks_advertisementId_fkey`, `tasks_assignedToId_fkey` - all
  `ON DELETE SET NULL`.
- `tasks_tenantId_idx` - existing index; untouched.
- No `(tenantId, id)` unique key and no composite FK exists on `tasks`; none was
  added in this phase.

---

## 3. Write-path audit

Every production path that can create a task was read end to end. Git history
was not used; the audit covers current code.

| Path | Mechanism | Owner stamped | Unscoped risk |
|---|---|---|---|
| `POST /api/tasks` (`src/app/api/tasks/route.ts:107`) | `tenantDb(ctx).task.create` | `ctx.organizationId` stated explicitly | none |
| `POST /api/holdings/[id]/inspections` (`src/app/api/holdings/[id]/inspections/route.ts:59`) | `tenantTransaction` -> `tx.task.create` | `ctx.organizationId` stated explicitly | none |
| Cron `scheduleMaintenanceTasks()` (`src/lib/services/maintenance-scheduler.ts:61`) | raw `prisma.task.create` | explicit `holding.tenantId`, and a holding with no owner is skipped fail-closed (line 40) | none |
| Nested holding/booking/advertisement `tasks: { create }` | scoped nested-create stamping (`NESTED_TENANT_CHILDREN`) | delegate stamps; parent refs asserted | no production caller exists |

- Task **updates** (`PUT /api/tasks/[id]`, review, executions) all go through
  scoped delegates; `scopedData` forces the tenant column and the parent
  references are asserted against the active tenant.
- `scripts/seed.ts` only deletes tasks.
- No raw SQL task insert or update exists in application code.

**No defect was found.** No production path can persist a NULL-owned task or a
task attached to a cross-tenant holding, booking, or advertisement. The phase
therefore needed no app-path behaviour fix; the only application change is
explicit `tenantId` typing (section 6).

---

## 4. Disposable-clone preflight

`hms_backup.dump` was restored into `hms_p2_clone` (the destructive-operation
guard refuses non-disposable database names; the first candidate name was
refused and the clone was recreated under the accepted pattern). The dump is
pre-tenancy and records 2 migrations; `prisma migrate deploy` applied the
repository migrations for **23 total** - the exact state production will be in
when this migration runs - and read-only checks then passed:

| Check | Result |
|---|---|
| `tasks` rows | 3 |
| NULL `tenantId` | **0** |
| Unknown organization references | **0** |
| Duplicate `(tenantId, id)` (impossible; reported anyway) | **0** |
| Distinct tenants on tasks | 1 |
| Tasks referencing a missing holding / booking / advertisement | **0** |
| Tasks pointing at a parent owned by a different tenant | **0** |
| `task_executions.tenantId` NULL rows | **0** |
| `task_executions` rows whose tenant differs from their task | **0** |
| TENANT/ACTIVE organizations | 1 |
| Still-nullable tenant columns after the 23 migrations | `bookings`, `clients`, `invoices`, `journal_entries`, `ledgers`, `receipts`, `tasks` |

No row was repaired, deleted, or reassigned. The row counts are from the source
dump, not from any cleanup step.

---

## 5. Migration

`prisma/migrations/20261021180000_task_tenant_not_null/migration.sql`

The migration runs `SET LOCAL lock_timeout = '5s'` and a `DO $$` fail-fast
preflight before any DDL. It raises with a counted, explicit message if any of
the following holds:

1. any `tasks."tenantId" IS NULL`;
2. any `tenantId` with no matching `organizations.id`;
3. any task whose `holdingId` points at a holding owned by a different tenant;
4. any task whose `bookingId` points at a booking owned by a different tenant
   (bookings with NULL owners are skipped, because `bookings.tenantId` is still
   nullable);
5. any task whose `advertisementId` points at another tenant's advertisement.

Only then:

```sql
ALTER TABLE "tasks" ALTER COLUMN "tenantId" SET NOT NULL;
```

There is no backfill: a NULL owner would be a defect to report, never to guess.
No column is added or dropped, no index is created, and no foreign key is
changed. `holdingId` stays nullable; deleting a holding still nulls the task's
`holdingId` and never touches its tenant.

---

## 6. Schema and application typing

`prisma/schema.prisma`:

```prisma
tenantId  String        // Phase 3U-P2: NOT NULL; every write path stamps an owner
tenant    Organization  @relation(fields: [tenantId], references: [id])
```

The required relation made the client type `tenantId` as required in every
`task.create`, which surfaced exactly two call sites whose types previously
relied on the scoped delegate silently stamping the column:

- `src/app/api/tasks/route.ts:118` - now states `tenantId: ctx.organizationId`.
- `src/app/api/holdings/[id]/inspections/route.ts:73` - now states
  `tenantId: ctx.organizationId`.

Both previously passed `tsc` against the nullable type and now fail `tsc` (with
`TS2322`) without the explicit value. The stamped value is identical to what the
delegate writes; this is type- and review-visibility, not a behaviour change.

---

## 7. Database-level proof

### Disposable clone

Executed inside a transaction that was rolled back:

| Operation | Result |
|---|---|
| Column nullability after migration | `is_nullable = NO` |
| Raw INSERT with NULL `tenantId` | rejected, SQLSTATE `23502` |
| Raw INSERT with an unknown organization | rejected, SQLSTATE `23503` (`tasks_tenantId_fkey`) |
| Valid same-tenant INSERT | accepted |
| All five task foreign keys after migration | unchanged, same delete actions |
| Composite `tasks_tenant*` keys after migration | exactly `tasks_tenantId_fkey` (b-tree FK); no composite key added |
| Rows persisted by rejected inserts | **0** |

### Final schema re-verified on `hms_test` after the suite

| Check | Result |
|---|---|
| `tasks.tenantId` nullability | `NO` |
| `tasks_tenantId_fkey` delete action | `RESTRICT` (`confdeltype = 'r'`) |
| Four task parent FKs | `SET NULL` (`confdeltype = 'n'`) |
| Remaining composite FKs | all 7 present |
| `holdings_tenantId_id_key` unique index | present |
| Tenant-related FK constraints | 30 (matches pre-phase inventory) |

---

## 8. Automated tests

Added to `tests/int/write-path-isolation.test.ts` in the
`Phase 3U-P2: tasks.tenantId NOT NULL` block (7 tests):

1. `tasks.tenantId` reports `is_nullable = NO` in `information_schema`.
2. A scoped create stamps the active tenant and the value is persisted.
3. A raw INSERT with NULL `tenantId` fails with Prisma `P2010` /
   `originalCode 23502`, and nothing is persisted.
4. A raw INSERT with an unknown organization fails with `P2010` /
   `originalCode 23503`, and nothing is persisted.
5. A scoped create attaching another tenant's holding is rejected with
   `TenantScopeError` before reaching the database.
6. Updating a task to re-point at another tenant's holding is rejected and the
   row is unchanged (`holdingId` still null, tenant unchanged).
7. Deleting a referenced holding nulls the task's `holdingId` but never the
   tenant, and the foreign-key definitions are preserved exactly:
   `tasks_tenantId_fkey` RESTRICT, the four parent FKs SET NULL, and
   `tasks_tenant*` names contain only `tasks_tenantId_fkey`.

---

## 9. Verification

| Gate | Result |
|---|---|
| `npx prisma validate` | valid |
| `npx prisma generate` | succeeded |
| `npx tsc --noEmit` | clean |
| Focused `write-path-isolation` suite | **58 / 58 passed** |
| Full Vitest suite, single worker | **26 files / 358 tests passed** (106.36s) |
| `npm run rehearse:tenancy` | **PASS**, 24 migrations applied, clone restore OK, business data unchanged, tenant coverage complete, legacy role mapping correct, settings cardinality PASS, tenant integrity 23 tables / 34 relationships / 0 violations |
| Rehearsal source dump | reported unchanged by the rehearsal itself |
| `hms_backup.dump` SHA-256 after all work | `911B3C61CE48B37A70254A9325414B4D33521A63A539E97F7965E0E07E1133B6` (identical, 86549 bytes) |
| Scratch database inventory after cleanup | `hms_test` only |
| Clone database | `hms_p2_clone` dropped |
| Rehearsal database | `hms_rehearsal` dropped |

The full suite ran with `--maxWorkers=1`. Repository-wide lint was not a
passing gate before this phase and was not changed by it; the known pre-existing
total remains **1491 problems (1202 errors, 289 warnings)** from Phase 3Q.

---

## 10. Prisma drift note

This phase models the change in the Prisma schema (required relation), so
`prisma migrate diff` will not try to re-nullify the column. The manually
managed database objects remain outside the schema and must be preserved by
hand, together with:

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

## 11. Remaining blockers

- **Second-tenant onboarding remains BLOCKED.**
- **Six tenant columns remain nullable:** `bookings`, `clients`, `invoices`,
  `journal_entries`, `ledgers`, `receipts` (counted on the clone after the
  Phase 3U-P1 and 3U-P2 conversions). The next conversion is `booking` (and
  with it the `booking` composite FK candidate, whose `holdingId` is already
  `NOT NULL`).
- **No composite FK is possible for tasks in this phase.** A task may reference
  a holding, a booking, or an advertisement; a valid composite key would need
  the parent columns non-null, which `holdingId`/`bookingId` are not.
- **Prisma does not model the manually managed database constraints.** The
  seven composite FKs and the holdings unique index must survive future
  `migrate diff` runs.
- **Suspended-tenant holdings can still have `status` changed by cleanup.** No
  ownership impact; lifecycle policy is unresolved.
- **Repository-wide lint still fails** with pre-existing debt.
- **Legacy uploads remain an open operational incident.**
- **Business numbers remain globally unique.**
- **Host-side Docker connection acquisition is intermittently slow.** It
  affected default-worker full-suite runs historically; it is not a schema or
  tenancy defect.

---

## 12. Next safest step

Do not enable second-tenant onboarding yet. Continue the nullable tenant
columns one model at a time, each with its own preflight, fail-fast migration,
and focused tests. `booking` is the next candidate and also unlocks the next
composite FK; `ledger` remains explicitly blocked pending its full write-site
audit.

```text
tasks.tenantId  nullable -> NOT NULL  [converted 2026-10-21]
```

---

**Production was never contacted.** The source dump was opened read-only and its
hash was identical before and after. All clones and scratch databases were
dropped before completion. The working tree was left uncommitted.
