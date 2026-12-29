# Phase 3U-P3 - Booking Tenant Ownership (NOT NULL)

**Verdict: PASS.**

`bookings.tenantId` is now `NOT NULL`. Every production booking write path was
audited and already stamps an owner; the clone preflight found zero NULL owners
and zero cross-tenant references. The conversion was proved with NULL, unknown
owner, cross-tenant parent, update-repoint, RESTRICT-deletion, and delete tests,
plus a full tenancy rehearsal. No backfill was performed and no row was
repaired, deleted, or reassigned.

Second-tenant onboarding remains **BLOCKED** by the remaining nullable tenant
columns.

---

## 1. Scope and non-goals

### In scope

- Read-only audit of every booking write path and relationship.
- Preflight `bookings` on a disposable clone of `hms_backup.dump`.
- Convert `bookings.tenantId` from nullable to `NOT NULL` with a fail-fast
  migration.
- Prove the conversion at the database level and with regression tests.
- Assess whether a booking-to-holding composite FK is viable as a separate
  future phase.

### Explicit non-goals

- Adding the booking composite FK (assessed only, not installed).
- Converting `client`, `invoice`, `receipt`, `ledger`, `journalEntry`, or any
  other still-nullable tenant column.
- Changing business-number uniqueness, `ON DELETE` behaviour, suspended-tenant
  cleanup, lint debt, or the legacy-upload incident.
- Contacting production. Every operation targeted `hms_test`, a disposable
  clone, or a disposable rehearsal database on the local test container.

---

## 2. Baseline

| Gate | Result |
|---|---|
| Full suite before the change | 26 files / 358 tests passed (end of Phase 3U-P2) |
| New tests added | 10 |
| Full suite after the change | **26 files / 368 tests passed** (single-worker run, 111.67s) |
| Focused `write-path-isolation` suite | **68 / 68 passed** |
| `tsc --noEmit` | clean |
| `prisma validate` | valid |
| `prisma generate` | succeeded |
| Migrations before the change | 24 |
| Migrations after the change | 25 |
| `hms_backup.dump` SHA-256 | `911B3C61CE48B37A70254A9325414B4D33521A63A539E97F7965E0E07E1133B6` (unchanged) |

Booking database objects confirmed before the change (on `hms_test`):

- `bookings_clientId_fkey` - `ON UPDATE CASCADE ON DELETE RESTRICT`.
- `bookings_holdingId_fkey` - `ON UPDATE CASCADE ON DELETE RESTRICT`.
- `bookings_tenantId_fkey` - `ON UPDATE CASCADE ON DELETE RESTRICT`.
- `bookings_bookingNumber_key` unique; indexes on `clientId`, `holdingId`,
  `status`, `(startDate, endDate)`, `createdAt`, `tenantId`.
- No `(tenantId, id)` unique key and no composite FK on `bookings`.

---

## 3. Write-path audit

Every production path that can create or mutate a booking was read end to end
(API routes, services, cron jobs, scheduled jobs, server actions, nested writes,
raw SQL). Git history was not used.

| # | Path | Operation | Authoritative owner | Enforcement | Risk |
|---|---|---|---|---|---|
| 1 | `POST /api/bookings` (`src/app/api/bookings/route.ts:80`) | create | `requireActiveTenant()` -> explicit `tenantId: ctx.organizationId` | scoped delegate stamps, asserts `clientId`/`holdingId`, holding looked up scoped and must be `AVAILABLE` | none |
| 2 | `PUT /api/bookings/[id]` (`src/app/api/bookings/[id]/route.ts:78`) | update | scoped update; schema has no `tenantId` field | delegate forces the tenant in `where`/`data`, re-asserts parent refs on re-point | none |
| 3 | `DELETE /api/bookings/[id]` (`bookings/[id]/route.ts:108`) | delete | scoped | delegate scopes the delete | none (ownership not inferred) |
| 4 | `POST /api/advertisements` (`src/app/api/advertisements/route.ts:48`) | `booking.update` (status only) | booking fetched via scoped lookup first | scoped delegate; ownership column never written | none |
| 5 | Cron `GET /api/cron/cleanup` (`src/app/api/cron/cleanup/route.ts:73`) | `booking.updateMany` (status only) | platform job, intentional unscoped client | rows addressed by id from its own query; ownership column never written; NULL-owner skip became dead code after this phase | none |
| 6 | `POST /api/tasks/[id]/review` (`src/app/api/tasks/[id]/review/route.ts:100`) | `(tx as any).booking.update` (counts/status only) | `tenantTransaction` scoped tx; booking id comes from a scoped task/advertisement | scoped transaction; ownership column never written | none |

Also checked and found clean:

- No `createMany`, `upsert`, `updateMany`, or raw-SQL booking write outside the
  sites above. `scripts/seed.ts` only calls `booking.deleteMany()`.
- No server actions other than `src/actions/auth.ts`.
- No webhooks exist in the repository.
- Historical backfill `20261015100100_backfill_legacy_tenant` stamps
  `bookings.tenantId` for legacy rows; it is a migration, not a runtime path.
- Prisma schema references to bookings: `Advertisement.bookingId` (required),
  `Invoice.bookingId` (required), `InvoiceItem.bookingId` (optional),
  `Task.bookingId` (optional). None of these can create a booking.

**No defect was found.** No production path can persist a NULL-owned booking,
and the scoped delegate rejects a booking attached to another tenant's client
or holding. The only application change needed was one dead guard that the
newly required type made invalid (section 6).

### Application validation vs database enforcement

Cross-tenant booking parents are guarded by the **application** (scoped
delegate `assertParentRefs` -> `TenantScopeError`), not by the database: no
composite `(tenantId, holdingId)` / `(tenantId, clientId)` foreign key exists
on `bookings`. A raw SQL insert with a cross-tenant holding would still be
accepted by PostgreSQL. The migration and tests do not claim otherwise; the
composite FK is deferred to a separate phase (section 11).

---

## 4. Disposable-clone preflight

`hms_backup.dump` was restored into `hms_clone_3u_p3` (disposable naming
pattern enforced by the destructive-operation guard). The dump is pre-tenancy
and records 2 migrations; `prisma migrate deploy` closed history to **24 total
- the exact state production will be in when this migration runs**. Read-only
checks then passed:

| Check | Result |
|---|---|
| `bookings` rows | 1 |
| NULL `tenantId` | **0** |
| Unknown organization references | **0** |
| Distinct tenants on bookings | 1 |
| Missing holding / missing client | **0 / 0** |
| Bookings whose tenant differs from their holding's tenant | **0** |
| Bookings whose tenant differs from their client's tenant (non-NULL clients) | **0** |
| Bookings under a holding with NULL owner | **0** |
| Bookings under a client with NULL owner | **0** |
| Duplicate `(tenantId, id)` (impossible; reported anyway) | **0** |
| Child rows cross-tenant vs their booking (`advertisements`, `tasks`, `invoices`, `invoice_items`) | **0** |

No row was repaired, deleted, or reassigned. The row counts are from the source
dump, not from any cleanup step.

---

## 5. Migration

`prisma/migrations/20261021190000_booking_tenant_not_null/migration.sql`

The migration runs `SET LOCAL lock_timeout = '5s'` and a `DO $$` fail-fast
preflight before any DDL. It raises with a counted, explicit message if any of
the following holds:

1. any `bookings."tenantId" IS NULL`;
2. any `tenantId` with no matching `organizations.id`;
3. any booking whose `holdingId` points at a holding owned by a different
   tenant (`holdings.tenantId` is `NOT NULL`, so this comparison is total);
4. any booking whose `clientId` points at a client owned by a different tenant
   (clients with NULL owners are skipped, because `clients.tenantId` is still
   nullable).

Only then:

```sql
ALTER TABLE "bookings" ALTER COLUMN "tenantId" SET NOT NULL;
```

No backfill, no data repair, no index or FK added or dropped, and no `ON DELETE`
action changed.

---

## 6. Schema and application changes

`prisma/schema.prisma`:

```prisma
tenantId       String        // Phase 3U-P3: NOT NULL; every write path stamps an owner
tenant         Organization  @relation(fields: [tenantId], references: [id])
```

The required relation surfaced exactly these type sites; each was fixed
minimally:

- `src/app/api/cron/cleanup/route.ts` - the `tenantId: { not: null }` filter is
  dead on a non-nullable column and Prisma rejects it at compile time. Removed
  the filter and the now-always-empty NULL-owner reporting block; the job never
  wrote an ownership column and still does not.
- `tests/helpers/fixtures.ts` - `createBooking` now requires `tenantId` (it
  already wrote a scoped-stamped row at runtime). Callers updated:
  `tests/int/accounting.test.ts` (1 site), `tests/int/booking-availability.test.ts`
  (4 sites).

No production booking write path needed a behavioural change: all six paths
already stamp or never touch the ownership column.

---

## 7. Database-level proof

### Disposable clone (`hms_clone_3u_p3`, 25 migrations)

| Operation | Result |
|---|---|
| Column nullability after migration | `is_nullable = NO` |
| Raw INSERT with NULL `tenantId` | rejected, SQLSTATE `23502` |
| Raw INSERT with an unknown organization | rejected, SQLSTATE `23503` (`bookings_tenantId_fkey`) |
| Valid same-tenant INSERT | accepted; owner stamped; transaction rolled back cleanly |
| All three booking foreign keys after migration | unchanged, all `ON DELETE RESTRICT` |
| Composite `bookings_tenant*` keys after migration | only the single-column `bookings_tenantId_fkey`; no composite key added |
| Delete the holding referenced by the existing booking | rejected, SQLSTATE `23503` (`bookings_holdingId_fkey`); booking and holding both still present |
| Rows persisted by rejected inserts | **0** |

### Final schema re-verified on `hms_test` after the suite

| Check | Result |
|---|---|
| `bookings.tenantId` nullability | `NO` |
| Booking FK delete actions | `RESTRICT` / `RESTRICT` / `RESTRICT` |
| Migrations applied | 25 |
| Remaining composite FKs | all 7 present |
| `holdings_tenantId_id_key` | present |

---

## 8. Automated tests

Added to `tests/int/write-path-isolation.test.ts` in the
`Phase 3U-P3: bookings.tenantId NOT NULL` block (10 tests):

1. `bookings.tenantId` reports `is_nullable = NO` in `information_schema`.
2. A scoped create stamps the active tenant and persists it.
3. A raw INSERT with NULL `tenantId` fails with Prisma `P2010` /
   `originalCode 23502`, and nothing is persisted.
4. A raw INSERT with an unknown organization fails with `P2010` /
   `originalCode 23503`, and nothing is persisted.
5. **Application-level:** a scoped create attaching another tenant's holding is
   rejected with `TenantScopeError`.
6. **Application-level:** a scoped create attaching another tenant's client is
   rejected with `TenantScopeError`.
7. **Application-level:** an update re-pointing a booking at another tenant's
   holding is rejected and the row is unchanged.
8. Deleting a holding referenced by a booking is rejected with SQLSTATE
   `23503`, and both rows remain.
9. Deleting a booking with no blocking children still succeeds.
10. The booking foreign keys are preserved exactly (`tenantId`/`holdingId`/
    `clientId` all RESTRICT) and `bookings_tenant*` names contain only
    `bookings_tenantId_fkey` - no composite key was added.

The cross-tenant tests are explicitly labelled application-level; the
database-level negative tests assert SQLSTATE codes from real PostgreSQL
errors.

---

## 9. Verification

| Gate | Result |
|---|---|
| `npx prisma validate` | valid |
| `npx prisma generate` | succeeded |
| `npx tsc --noEmit` | clean |
| Focused `write-path-isolation` suite | **68 / 68 passed** |
| Full Vitest suite, single worker | **26 files / 368 tests passed** (111.67s) |
| `npm run rehearse:tenancy` | **PASS**, migration history closed (25 migrations), clone restore OK, business data unchanged, tenant coverage complete, legacy role mapping correct, settings cardinality PASS, tenant integrity 23 tables / 34 relationships / **0 violations** |
| Rehearsal source dump | reported unchanged by the rehearsal itself |
| `hms_backup.dump` SHA-256 after all work | `911B3C61CE48B37A70254A9325414B4D33521A63A539E97F7965E0E07E1133B6` (identical, 86549 bytes) |

No flaky or baseline failures occurred in this phase. Repository-wide lint was
not a passing gate before this phase and was not changed by it; the known
pre-existing total remains **1491 problems (1202 errors, 289 warnings)** from
Phase 3Q. No check above is claimed as passed unless it actually ran and
passed.

---

## 10. Cleanup and final inventory

| Item | Result |
|---|---|
| Clone database | `hms_clone_3u_p3` dropped |
| Rehearsal database | `hms_rehearsal` dropped |
| Final database inventory | `hms_test` (plus the container's internal `postgres`) only |

---

## 11. Booking-to-holding composite FK: viability

The relationship **is eligible** for a separate, explicitly scoped future
phase. Prerequisites already hold:

- `bookings."holdingId"` is `NOT NULL` (required relation).
- `bookings."tenantId"` is `NOT NULL` as of this phase.
- `holdings_tenantId_id_key` is a valid unique index on `(tenantId, id)`.
- The existing delete semantics are `RESTRICT` on both sides, so the composite
  FK (`ON DELETE RESTRICT ON UPDATE CASCADE`) would match the current
  behaviour.

Not covered in this phase, by instruction. The booking-to-client composite FK
is **not** yet viable: `clients.tenantId` is still nullable and `clients` has
no `(tenantId, id)` unique key.

---

## 12. Remaining blockers

- **Second-tenant onboarding remains BLOCKED.**
- **Five tenant columns remain nullable:** `clients`, `invoices`,
  `journal_entries`, `ledgers`, `receipts` (verified after this phase).
- **Prisma does not model the manually managed database constraints.** The
  seven composite FKs and the holdings unique index must survive future
  `migrate diff` runs.
- **Suspended-tenant holdings can still have `status` changed by cleanup.** No
  ownership impact; lifecycle policy is unresolved.
- **Repository-wide lint still fails** with pre-existing debt.
- **Legacy uploads remain an open operational incident.**
- **Business numbers remain globally unique.**

---

## 13. Next safest step

Do not enable second-tenant onboarding yet. Continue the nullable tenant
columns one model at a time, each with its own preflight, fail-fast migration,
and focused tests. `client` is the natural next conversion (it is a required
parent of bookings); after that, the booking-to-holding composite FK becomes an
explicitly scoped phase of its own.

```text
bookings.tenantId  nullable -> NOT NULL  [converted 2026-10-21]
```

---

**Production was never contacted.** The source dump was opened read-only and
its hash and byte size were identical before and after. All clones and scratch
databases were dropped before completion. No commit was made; the working tree
is left uncommitted. Second-tenant onboarding remains blocked.
