# Phase 3U-P4 - Client Tenant Ownership (NOT NULL)

**Verdict: PASS.**

`clients.tenantId` is now `NOT NULL`. Every production client write path was
audited and already stamps an owner or never touches the ownership column; the
clone preflight found zero NULL owners and zero cross-tenant references. The
conversion was proved with NULL, unknown owner, cross-tenant ledger, update
ownership-move, RESTRICT-deletion, and delete tests, plus a full tenancy
rehearsal. No backfill was performed and no row was repaired, deleted, or
reassigned.

Second-tenant onboarding remains **BLOCKED** by the remaining nullable tenant
columns.

---

## 1. Scope and non-goals

### In scope

- Read-only audit of every client write path and relationship.
- Preflight `clients` on a disposable clone of `hms_backup.dump`.
- Convert `clients.tenantId` from nullable to `NOT NULL` with a fail-fast
  migration.
- Prove the conversion at the database level and with regression tests.
- Assess whether a booking-to-client composite FK is viable as a separate
  future phase.

### Explicit non-goals

- Adding a booking-to-client composite FK (assessed only, not installed).
- Converting `invoice`, `receipt`, `ledger`, `journalEntry`, or any other
  still-nullable tenant column.
- Changing business-number uniqueness, `ON DELETE` behaviour, suspended-tenant
  cleanup, lint debt, or the legacy-upload incident.
- Contacting production. Every operation targeted `hms_test`, a disposable
  clone, or a disposable rehearsal database on the local test container.

---

## 2. Baseline

| Gate | Result |
|---|---|
| Full suite before the change | 26 files / 368 tests passed (end of Phase 3U-P3) |
| New tests added | 11 |
| Full suite after the change | **26 files / 379 tests passed** (single-worker run, 118.49s) |
| Focused `write-path-isolation` suite | **79 / 79 passed** (68 before this phase) |
| `tsc --noEmit` | clean |
| `prisma validate` | valid |
| `prisma generate` | succeeded |
| Migrations before the change | 25 |
| Migrations after the change | 26 |
| `hms_backup.dump` SHA-256 | `911B3C61CE48B37A70254A9325414B4D33521A63A539E97F7965E0E07E1133B6` (unchanged) |

Client database objects confirmed before the change (on `hms_test`):

- `clients_tenantId_fkey` - `ON UPDATE CASCADE ON DELETE RESTRICT`.
- `clients_ledgerId_fkey` - `ON UPDATE CASCADE ON DELETE SET NULL`.
- `clients_cityId_fkey` - `ON UPDATE CASCADE ON DELETE SET NULL`.
- Referenced by `bookings_clientId_fkey`, `invoices_clientId_fkey`, and
  `receipts_clientId_fkey` - all `ON UPDATE CASCADE ON DELETE RESTRICT`.
- Indexes `clients_pkey` and `clients_tenantId_idx`; **no** `(tenantId, id)`
  unique key and no composite FK on `clients`.

---

## 3. Write-path audit

Every production path that can create or mutate a client was read end to end
(API routes, services, cron jobs, server actions, nested writes, raw SQL). Git
history was not used.

| # | Path | Operation | Authoritative owner | Enforcement | Risk |
|---|---|---|---|---|---|
| 1 | `POST /api/clients` (`src/app/api/clients/route.ts:85`) | create (with new ledger) | `requireActiveTenant()` -> explicit `tenantId: ctx.organizationId` added in this phase | `tenantTransaction` scoped tx; delegate stamps and rejects a conflicting caller value | none |
| 2 | `PUT /api/clients/[id]` (`src/app/api/clients/[id]/route.ts:69`) | update | scoped update; schema has no `tenantId` field | delegate forces the tenant in `where`/`data`, re-asserts the `ledgerId` parent ref on re-point | none |
| 3 | `DELETE /api/clients/[id]` (`src/app/api/clients/[id]/route.ts:149`) | delete | scoped | delegate scopes the delete; app-level guards already refuse deletion while bookings/invoices/receipts/ledger rows exist | none (ownership not inferred) |
| 4 | `getOrCreateClientLedger` (`src/lib/accounting.ts:229`) | `client.update` (link `ledgerId` only) | receives a `TenantScopedDb`/`tenantTransaction` client | scoped delegate; ownership column never written | none |

Also checked and found clean:

- No nested `clients: { create }` writes anywhere in `src/`; no `createMany`,
  `upsert`, or raw-SQL client write in `src/` or `scripts/`; `scripts/seed.ts`
  only calls `booking.deleteMany()`.
- No server actions other than `src/actions/auth.ts`; no webhooks exist in the
  repository.
- Prisma references to clients: `Booking.clientId` (required),
  `Invoice.clientId` (required), `Receipt.clientId` (required) - none of these
  can create a client.
- Historical backfill `20261015100100_backfill_legacy_tenant` stamps
  `clients.tenantId` for legacy rows; it is a migration, not a runtime path.

**No defect was found.** No production path can persist a NULL-owned client,
and the scoped delegate rejects creating or re-pointing a client to another
tenant's ledger. The only production change needed was stating the owner
explicitly in the clients POST route (section 6).

### Application validation vs database enforcement

The client's tenant-scoped parent reference (`TENANT_PARENT_REFS.client`
-> `ledgerId`) is guarded by the **application** (scoped delegate ->
`TenantScopeError`), not by the database: `clients` carries no composite
`(tenantId, ledgerId)` foreign key. A raw SQL client row pointing at another
tenant's ledger would still be accepted by PostgreSQL. The migration and tests
do not claim otherwise; the composite FK is deferred to a separate phase
(section 11).

---

## 4. Disposable-clone preflight

`hms_backup.dump` was restored into `hms_clone_3u_p4` (disposable naming
pattern enforced by the destructive-operation guard). The dump is pre-tenancy
and records 2 migrations; `prisma migrate deploy` closed history to **25 total
- the exact state production will be in when this migration runs**. Read-only
checks then passed:

| Check | Result |
|---|---|
| `clients` rows | 1 |
| NULL `tenantId` | **0** |
| Unknown organization references | **0** |
| Distinct tenants on clients | 1 |
| Clients with a missing ledger reference | **0** |
| Clients whose tenant differs from their ledger's tenant (non-NULL ledgers) | **0** |
| Clients whose tenant differs from their bookings' tenant | **0** |
| Bookings under a client with NULL owner | **0** |
| Clients whose tenant differs from their invoices' tenant | **0** |
| Invoices under a client with NULL owner | **0** |
| Clients whose tenant differs from their receipts' tenant | **0** |
| Receipts under a client with NULL owner | **0** |
| Duplicate `(tenantId, id)` (impossible; reported anyway) | **0** |

No row was repaired, deleted, or reassigned. The row counts are from the source
dump, not from any cleanup step.

---

## 5. Migration

`prisma/migrations/20261021200000_client_tenant_not_null/migration.sql`

The migration runs `SET LOCAL lock_timeout = '5s'` and a `DO $$` fail-fast
preflight before any DDL. It raises with a counted, explicit message if any of
the following holds:

1. any `clients."tenantId" IS NULL`;
2. any `tenantId` with no matching `organizations.id`;
3. any client whose `ledgerId` points at a ledger owned by a different tenant
   (clients with NULL owners and NULL ledgers are skipped; `ledgers.tenantId`
   is still nullable);
4. any client whose tenant differs from a booking that references it
   (`bookings.tenantId` is `NOT NULL`);
5. any client whose tenant differs from an invoice that references it
   (invoices with NULL owners are skipped, because `invoices.tenantId` is still
   nullable);
6. any client whose tenant differs from a receipt that references it (receipts
   with NULL owners are skipped for the same reason).

Only then:

```sql
ALTER TABLE "clients" ALTER COLUMN "tenantId" SET NOT NULL;
```

No backfill, no data repair, no index or FK added or dropped, and no `ON DELETE`
action changed.

---

## 6. Schema and application changes

`prisma/schema.prisma`:

```prisma
tenantId   String        // Phase 3U-P4: NOT NULL; every write path stamps an owner
tenant     Organization  @relation(fields: [tenantId], references: [id])
```

The required relation surfaced exactly these sites; each was fixed minimally
(18 in total):

- `src/app/api/clients/route.ts` - the create now states
  `tenantId: ctx.organizationId` explicitly. The scoped transaction already
  stamped it at runtime; stating it keeps the create type- and
  review-visible and is the only production change in this phase.
- `tests/helpers/fixtures.ts` - `createClient` now resolves the scoped
  `organizationId` from the client it is given and throws if the client is not
  tenant-scoped. Callers already passed a scoped client.
- 16 typed test `client.create` sites updated to state the owner:
  `tests/int/journal-tenancy.test.ts` (1),
  `tests/int/nested-and-transactions.test.ts` (3),
  `tests/int/nested-read-isolation.test.ts` (1),
  `tests/int/slice0-document-routes.test.ts` (1),
  `tests/int/slice4-relations.test.ts` (1),
  `tests/int/tenancy-integrity.test.ts` (1),
  `tests/int/write-path-isolation.test.ts` (8, including the Phase 3U-P3
  `bookingParents` helper).

No production client write path needed a behavioural change: all four paths
already stamped or never touched the ownership column. `src/lib/accounting.ts`
was unchanged (the client-ledger link updates `ledgerId` only).

---

## 7. Database-level proof

### Disposable clone (`hms_clone_3u_p4`, 26 migrations)

| Operation | Result |
|---|---|
| Column nullability after migration | `is_nullable = NO` |
| Existing row after migration | owner still present (1 / 1 rows with a tenant) |
| Raw INSERT with NULL `tenantId` | rejected, SQLSTATE `23502` |
| Raw INSERT with an unknown organization | rejected, SQLSTATE `23503` (`clients_tenantId_fkey`) |
| Valid same-tenant INSERT | accepted; visible inside the transaction; rolled back cleanly (0 rows persisted) |
| Client foreign keys after migration | unchanged (`tenantId` RESTRICT, `ledgerId`/`cityId` SET NULL) |
| Referencing foreign keys after migration | unchanged (`bookings`/`invoices`/`receipts` `clientId` all RESTRICT) |
| Composite keys on `clients` after migration | 0; only single-column FKs |
| Preserved SQL-only objects | all 7 composite FKs present; `holdings_tenantId_id_key` present |
| Integrity scan (NULL, unknown, cross-ledger/booking/invoice/receipt) | all 0 |

### Final schema re-verified on `hms_test` after the suite

| Check | Result |
|---|---|
| `clients.tenantId` nullability | `NO` |
| Migrations applied | 26 |
| Remaining composite FKs | all 7 present |
| `holdings_tenantId_id_key` | present |
| Remaining nullable tenant columns | `invoices`, `journal_entries`, `ledgers`, `receipts` |

---

## 8. Automated tests

Added to `tests/int/write-path-isolation.test.ts` in the
`Phase 3U-P4: clients.tenantId NOT NULL` block (11 tests):

1. `clients.tenantId` reports `is_nullable = NO` in `information_schema`.
2. A scoped create stamps the active tenant, persists it, and keeps the
   same-tenant ledger link.
3. A raw INSERT with NULL `tenantId` fails with Prisma `P2010` /
   `originalCode 23502`, and nothing is persisted.
4. A raw INSERT with an unknown organization fails with `P2010` /
   `originalCode 23503`, and nothing is persisted.
5. **Application-level:** a scoped create linking another tenant's ledger is
   rejected with `TenantScopeError`.
6. **Application-level:** an update re-pointing a client at another tenant's
   ledger is rejected and the row is unchanged.
7. **Application-level:** an update moving a client to another tenant is
   rejected and ownership is unchanged.
8. Deleting a client referenced by a booking is rejected with SQLSTATE
   `23503`, and both rows remain.
9. Deleting a client with no blocking children still succeeds.
10. The client foreign keys are preserved exactly and `clients_tenant*` names
    contain only `clients_tenantId_fkey` - no composite key was added.
11. The referencing foreign keys are preserved exactly: only
    `bookings_clientId_fkey`, `invoices_clientId_fkey`, and
    `receipts_clientId_fkey`, all `ON DELETE RESTRICT`.

The cross-tenant tests are explicitly labelled application-level; the
database-level negative tests assert SQLSTATE codes from real PostgreSQL
errors.

### Pre-existing tests adapted to the new constraint (assertions unchanged)

Three test surfaces described states that the constraint now makes impossible.
They were re-pointed at still-reachable shapes; no assertion was removed or
weakened:

- `tests/int/tenancy-integrity.test.ts` - `NULL_TENANT_ID` detection moved from
  `clients` to `invoices` (still nullable); `UNTENANTED_PARENT` detection moved
  from the booking -> client edge to the receipt -> ledger edge (ledgers still
  nullable). Both still plant a real un-owned row and assert the verifier
  reports it.
- `tests/int/legacy-uploads.test.ts` - the classifier property "a NULL tenantId
  is not proof of ownership" can no longer be produced through schema paths
  (every `REFERENCE_FIELDS` table is now `tenantId NOT NULL`). The test now
  drops the `NOT NULL` constraint on the disposable test database, inserts a
  raw legacy row, runs the classifier, and restores the constraint (after
  deleting the row) in `finally`. The assertions are unchanged:
  `classification !== "proven-owned"` and `owningTenantId === undefined`.

---

## 9. Verification

| Gate | Result |
|---|---|
| `npx prisma validate` | valid |
| `npx prisma generate` | succeeded |
| `npx tsc --noEmit` | clean |
| Focused `write-path-isolation` suite | **79 / 79 passed** |
| Full Vitest suite, single worker | **26 files / 379 tests passed** (118.49s) |
| `npm run rehearse:tenancy` | **PASS**, migration history closed (26 migrations, including `20261021200000_client_tenant_not_null`), clone restore OK, business data unchanged, tenant coverage complete, legacy role mapping correct, settings cardinality PASS, tenant integrity 23 tables / 34 relationships / **0 violations** |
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
| Clone database | `hms_clone_3u_p4` dropped |
| Rehearsal database | `hms_rehearsal` dropped |
| Final database inventory | `hms_test` (plus the container's internal `postgres`) only |

---

## 11. Booking-to-client composite FK: viability

Partially eligible, not yet installable as a single phase. On the bookings
side the prerequisites now hold:

- `bookings."clientId"` is `NOT NULL` (required relation).
- `bookings."tenantId"` is `NOT NULL` (Phase 3U-P3).
- `clients."tenantId"` is `NOT NULL` as of this phase.

The blocking prerequisite is on the **parent** side: `clients` has no
`(tenantId, id)` unique key, which a composite FK requires. A future,
explicitly scoped phase would first add `clients_tenantId_id_key` (modelled the
same way as `holdings_tenantId_id_key`, which is created manually and not
represented in Prisma), then install the composite FK with
`ON DELETE RESTRICT ON UPDATE CASCADE` to match current behaviour. Not covered
in this phase, by instruction.

---

## 12. Remaining blockers

- **Second-tenant onboarding remains BLOCKED.**
- **Four tenant columns remain nullable:** `invoices`, `journal_entries`,
  `ledgers`, `receipts` (verified after this phase).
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
and focused tests. `invoice` is the natural next conversion (it is a required
parent of receipts); `ledgers`, `journal_entries`, and `receipts` follow.

```text
clients.tenantId  nullable -> NOT NULL  [converted 2026-10-21]
```

---

**Production was never contacted.** The source dump was opened read-only and
its hash and byte size were identical before and after. All clones and scratch
databases were dropped before completion. No commit was made; the working tree
is left uncommitted. Second-tenant onboarding remains blocked.
