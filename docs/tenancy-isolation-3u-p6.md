# Phase 3U-P6 - Receipt Tenant Ownership (NOT NULL)

**Verdict: PASS.**

`receipts.tenantId` is now `NOT NULL`. Every production receipt write path was
audited and already stamps an owner or never touches the ownership column; the
clone preflight found zero receipts and zero violations of any kind. The
conversion was proved with NULL, unknown owner, cross-tenant client/invoice/
ledger create and update, ownership-move, and delete tests, plus a full tenancy
rehearsal. No backfill was performed and no row was repaired, deleted, or
reassigned.

Second-tenant onboarding remains **BLOCKED** by the remaining nullable tenant
columns.

---

## 1. Scope and non-goals

### In scope

- Read-only audit of every receipt write path and relationship.
- Preflight `receipts` on a disposable clone of `hms_backup.dump`.
- Convert `receipts.tenantId` from nullable to `NOT NULL` with a fail-fast
  migration.
- Prove the conversion at the database level and with regression tests.

### Explicit non-goals

- Converting `ledger`, `journalEntry`, or any other still-nullable tenant
  column.
- Adding composite `(tenantId, ...)` foreign keys to `receipts`.
- Changing business-number uniqueness, `ON DELETE` behaviour, suspended-tenant
  cleanup, lint debt, or the legacy-upload incident.
- Contacting production. Every operation targeted `hms_test`, a disposable
  clone, or a disposable rehearsal database on the local test container.

---

## 2. Baseline

| Gate | Result |
|---|---|
| Full suite before the change | 26 files / 391 tests passed (end of Phase 3U-P5) |
| New tests added | 12 |
| Full suite after the change | **26 files / 403 tests passed** (single-worker run, 99.95s) |
| Focused `write-path-isolation` + `tenancy-integrity` suites | **115 / 115 passed** (103 before this phase) |
| `tsc --noEmit` | clean |
| `prisma validate` | valid |
| `prisma generate` | succeeded |
| Migrations before the change | 27 |
| Migrations after the change | 28 |
| `hms_backup.dump` SHA-256 | `911B3C61CE48B37A70254A9325414B4D33521A63A539E97F7965E0E07E1133B6` (unchanged) |

Receipt database objects confirmed before the change (on `hms_test`):

- `receipts_tenantId_fkey` - `ON UPDATE CASCADE ON DELETE RESTRICT`.
- `receipts_clientId_fkey` - `ON UPDATE CASCADE ON DELETE RESTRICT`.
- `receipts_invoiceId_fkey` - `ON UPDATE CASCADE ON DELETE RESTRICT`.
- `receipts_cashBankLedgerId_fkey` - `ON UPDATE CASCADE ON DELETE RESTRICT`.
- `receipts_journalEntryId_fkey` - `ON UPDATE CASCADE ON DELETE SET NULL`.
- Referencing foreign keys: **none** (nothing references a receipt).
- Indexes `receipts_pkey`, `receipts_receiptNumber_key`, `receipts_tenantId_idx`;
  **no** `(tenantId, id)` unique key and no composite FK on `receipts`.

---

## 3. Write-path audit

Every production path that can create or mutate a receipt was read end to end
(API routes, services, nested writes, raw SQL). Git history was not used.

| # | Path | Operation | Authoritative owner | Enforcement | Risk |
|---|---|---|---|---|---|
| 1 | `POST /api/receipts` (`src/app/api/receipts/route.ts:66`) | create | `requireActiveTenant()` -> `tenantTransaction`; the scoped delegate stamps `tenantId` (the parsed payload carries no tenant field a caller could control) | `assertTenantReferences(ctx, receiptRelations(...))` runs before the transaction (line 39); the delegate re-checks `TENANT_PARENT_REFS.receipt` | none |
| 2 | `DELETE /api/receipts/[id]` (`src/app/api/receipts/[id]/route.ts:45`) | delete (plus invoice paidAmount/status revert) | scoped `tenantDb` read + `tenantTransaction` | delegate scopes the delete; ownership column never written | none |
| 3 | `DELETE /api/invoices/[id]` (`src/app/api/invoices/[id]/route.ts:191`) | `receipt.deleteMany` (invoice cleanup inside the same transaction) | `tenantTransaction` | scoped delegate; ownership column never written | none (delete is always possible here, by design, before the invoice row goes) |
| 4 | `createReceiptJournal` (`src/lib/accounting.ts:502`) | `receipt.update` (link `journalEntryId` only) | receives the receipt id and a tenant-scoped `tx` | `tx.receipt.findFirst` re-reads inside the tenant; update is scoped; ownership column never written | none |

Also checked and found clean:

- No `receipt.createMany`, `receipt.upsert`, raw `INSERT INTO receipts`, or
  nested `receipts: { create }` anywhere in `src/` or `scripts/`.
- No receipt writes in server actions, cron jobs, or webhooks (none exist);
  `scripts/seed.ts` only calls `receipt.deleteMany()`; `scripts/db-verify.ts`
  and `scripts/tenancy-integrity.ts` reference receipts read-only.
- `receipts/[id]/print` and the receipts list route are read-only.
- `receiptSchema` (`src/lib/validations.ts:312`) has no `tenantId` field.
- The invoice delete path removes receipts explicitly (`deleteMany`) before
  deleting the invoice, so the `receipts_invoiceId_fkey` RESTRICT never fires
  from that route - it fires only for raw SQL deletes (proved in P5 tests).

**No defect was found.** No production path can persist a NULL-owned receipt,
and the scoped delegate rejects creating or re-pointing a receipt to another
tenant's client, invoice, ledger, or journal entry. No production code change
was needed in this phase (section 6).

### Application validation vs database enforcement

The receipt's tenant-scoped parent references (`TENANT_PARENT_REFS.receipt` ->
`clientId`, `invoiceId`, `cashBankLedgerId`, `journalEntryId`) are guarded by
the **application** (route-level `assertTenantReferences` plus the scoped
delegate -> `TenantScopeError`, and `receiptRelations` in
`src/lib/tenancy/relations.ts:86`), not by the database: `receipts` carries no
composite `(tenantId, ...)` foreign key. A raw SQL receipt row pointing at
another tenant's invoice or ledger would still be accepted by PostgreSQL. The
migration and tests do not claim otherwise; the composite FK is deferred to a
separate phase (section 11).

---

## 4. Disposable-clone preflight

`hms_backup.dump` was restored into `hms_clone_3u_p6` (disposable naming
pattern enforced by the destructive-operation guard). The dump is pre-tenancy
and records 2 migrations; `prisma migrate deploy` closed history to **27 total
- the exact state production will be in when this migration runs**. Read-only
checks then passed:

| Check | Result |
|---|---|
| `receipts` rows | 0 |
| NULL `tenantId` | **0** |
| Unknown organization references | **0** |
| Distinct tenants on receipts | 0 (no rows) |
| Missing client / invoice / ledger references | **0** |
| Receipts whose tenant differs from their invoice's tenant | **0** |
| Receipts whose tenant differs from their client's tenant | **0** |
| Receipts whose tenant differs from their ledger's tenant (non-NULL ledgers) | **0** |
| Receipts whose tenant differs from their journal entry's tenant (non-NULL journals) | **0** |
| Receipts under a NULL-owned invoice / client / ledger | **0** |
| Duplicate `(tenantId, id)` (impossible; reported anyway) | **0** |

The production dump contains no receipts at all (its business data is the
legacy booking/accounting core). Parent states on the clone were verified for
context: 1 client, 1 invoice, 3 ledgers, 1 organization. No row was repaired,
deleted, or reassigned.

---

## 5. Migration

`prisma/migrations/20261021220000_receipt_tenant_not_null/migration.sql`

The migration runs `SET LOCAL lock_timeout = '5s'` and a `DO $$` fail-fast
preflight before any DDL. It raises with a counted, explicit message if any of
the following holds:

1. any `receipts."tenantId" IS NULL`;
2. any `tenantId` with no matching `organizations.id`;
3. any receipt whose tenant differs from its invoice's tenant
   (`invoices.tenantId` is `NOT NULL` as of Phase 3U-P5);
4. any receipt whose tenant differs from its client's tenant
   (`clients.tenantId` is `NOT NULL` as of Phase 3U-P4);
5. any receipt whose tenant differs from its ledger's tenant - **only** where
   the ledger itself carries an owner (`ledgers.tenantId` is still nullable).
   A NULL-owned ledger is treated as an unresolved legacy state (the
   `UNTENANTED_PARENT` class), **not** as a known cross-tenant owner, and is
   neither repaired nor treated as a violation by this migration;
6. any receipt whose tenant differs from its journal entry's tenant - only
   where the journal entry carries an owner (`journal_entries.tenantId` is
   still nullable).

Only then:

```sql
ALTER TABLE "receipts" ALTER COLUMN "tenantId" SET NOT NULL;
```

No backfill, no data repair, no index or FK added or dropped, and no `ON DELETE`
action changed.

---

## 6. Schema and application changes

`prisma/schema.prisma`:

```prisma
tenantId   String        // Phase 3U-P6: NOT NULL; every write path stamps an owner
tenant     Organization  @relation(fields: [tenantId], references: [id])
```

The required relation surfaced exactly these sites; each was fixed minimally
(6 typed test sites, no production sites):

- `tests/int/accounting.test.ts` (1),
  `tests/int/journal-tenancy.test.ts` (1),
  `tests/int/nested-and-transactions.test.ts` (1),
  `tests/int/slice0-document-routes.test.ts` (1),
  `tests/int/tenancy-integrity.test.ts` (1), and
  `tests/int/write-path-isolation.test.ts` (1, the Phase 3U-P5 RESTRICT-deletion
  receipt) now state the owner explicitly on `receipt.create`.

**No production change was required or made.** All four receipt write paths
already stamp or never touch the ownership column: the POST route creates
through the scoped `tenantTransaction` (the delegate stamps the payload; the
schema has no `tenantId` field, so nothing a caller sends can conflict), and
the delete/update paths never write ownership. `src/lib/accounting.ts` was
unchanged (the journal link updates `journalEntryId` only). This is the
smallest production diff of the P3-P6 series: zero production lines changed.

---

## 7. Database-level proof

### Disposable clone (`hms_clone_3u_p6`, 28 migrations)

| Operation | Result |
|---|---|
| Column nullability after migration | `is_nullable = NO` |
| Raw INSERT with NULL `tenantId` | rejected, SQLSTATE `23502` |
| Raw INSERT with an unknown organization | rejected, SQLSTATE `23503` (`receipts_tenantId_fkey`) |
| Valid same-tenant INSERT | accepted; visible inside the transaction; rolled back cleanly (0 rows persisted) |
| Receipt foreign keys after migration | unchanged (`tenantId`/`clientId`/`invoiceId`/`cashBankLedgerId` RESTRICT, `journalEntryId` SET NULL) |
| Referencing foreign keys after migration | none (0), unchanged |
| Composite keys on `receipts` after migration | 0; only single-column FKs |
| Indexes after migration | unchanged (3: `receipts_pkey`, `receipts_receiptNumber_key`, `receipts_tenantId_idx`) |
| Preserved SQL-only objects | all 7 composite FKs present; `holdings_tenantId_id_key` present |
| P3/P4/P5/P6 migrated tables | `tasks`, `bookings`, `clients`, `invoices`, `receipts` all `NO` |
| Integrity invariants (NULL, unknown, cross invoice/client/ledger) | all 0 |

### Final schema re-verified on `hms_test` after the suite

| Check | Result |
|---|---|
| `receipts.tenantId` nullability | `NO` |
| Migrations applied | 28 |
| Remaining composite FKs | all 7 present |
| `holdings_tenantId_id_key` | present |
| Remaining nullable tenant columns | `journal_entries`, `ledgers` |

---

## 8. Automated tests

Added to `tests/int/write-path-isolation.test.ts` in the
`Phase 3U-P6: receipts.tenantId NOT NULL` block (12 tests):

1. `receipts.tenantId` reports `is_nullable = NO` in `information_schema`.
2. A scoped create stamps the active tenant, persists it, and keeps the
   same-tenant invoice/client/ledger links.
3. A raw INSERT with NULL `tenantId` fails with Prisma `P2010` /
   `originalCode 23502`, and nothing is persisted.
4. A raw INSERT with an unknown organization fails with `P2010` /
   `originalCode 23503`, and nothing is persisted.
5. **Application-level:** a scoped create linking another tenant's client is
   rejected with `TenantScopeError`.
6. **Application-level:** a scoped create linking another tenant's invoice is
   rejected with `TenantScopeError`.
7. **Application-level:** a scoped create linking another tenant's ledger is
   rejected with `TenantScopeError`.
8. **Application-level:** an update re-pointing a receipt at another tenant's
   ledger is rejected and the row is unchanged.
9. **Application-level:** an update moving a receipt to another tenant is
   rejected and ownership is unchanged.
10. Deleting a receipt with no blocking children still succeeds.
11. The receipt foreign keys are preserved exactly and `receipts_tenant*` names
    contain only `receipts_tenantId_fkey` - no composite key was added.
12. There are no referencing foreign keys (nothing references a receipt).

The cross-tenant tests are explicitly labelled application-level; the
database-level negative tests assert SQLSTATE codes from real PostgreSQL
errors. Existing coverage that already proves neighbouring invariants remains
in place and passing: the P5 RESTRICT test (invoice deletion blocked while a
receipt references it), `accounting.test.ts` (receipt journal creation and
invoice paidAmount/status flow), `journal-tenancy.test.ts` (receipt journal
ownership), and the scoped-delegate suites.

### Pre-existing tests adapted to the new constraint (assertions unchanged)

One test surface described a state that the constraint now makes impossible.
It was re-pointed at a still-reachable shape; no assertion was removed or
weakened:

- `tests/int/tenancy-integrity.test.ts` - `NULL_TENANT_ID` detection moved from
  `receipts` to `ledgers` (still nullable). The test still plants a real
  un-owned row and asserts the verifier reports it. The `UNTENANTED_PARENT`
  receipt -> ledger shape is unaffected (the ledger side remains nullable and
  is the mutated row), and no other suite needed adaptation.

---

## 9. Verification

| Gate | Result |
|---|---|
| `npx prisma validate` | valid |
| `npx prisma generate` | succeeded |
| `npx tsc --noEmit` | clean |
| Focused `write-path-isolation` + `tenancy-integrity` suites | **115 / 115 passed** |
| Full Vitest suite, single worker | **26 files / 403 tests passed** (99.95s) |
| `npm run rehearse:tenancy` | **PASS**, migration history closed (28 migrations, including `20261021220000_receipt_tenant_not_null`), clone restore OK, business data unchanged, tenant coverage complete, legacy role mapping correct, settings cardinality PASS, tenant integrity 23 tables / 34 relationships / **0 violations** |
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
| Clone database | `hms_clone_3u_p6` dropped |
| Rehearsal database | `hms_rehearsal` dropped |
| Final database inventory | `hms_test` (plus the container's internal `postgres`) only |

---

## 11. Receipt-to-parent composite FK: viability

Not yet installable as a single phase. On the receipt side the prerequisites
hold (`receipts."clientId"`, `receipts."invoiceId"`, and
`receipts."cashBankLedgerId"` are required and `receipts."tenantId"` is
`NOT NULL` as of this phase), but the blocking prerequisite is on the **parent**
side: neither `clients` nor `invoices` has a `(tenantId, id)` unique key, which
a composite FK requires. `ledgers` and `journal_entries` are additionally
still nullable and carry no unique tenant key, which makes their composite FKs
premature until those conversions land.

A future, explicitly scoped phase would first add the parent unique keys
(modelled the same way as `holdings_tenantId_id_key`, which is created manually
and not represented in Prisma), then install the composite FKs with
`ON DELETE RESTRICT ON UPDATE CASCADE` to match current behaviour. Not covered
in this phase, by instruction.

---

## 12. Remaining blockers

- **Second-tenant onboarding remains BLOCKED.**
- **Two tenant columns remain nullable:** `journal_entries`, `ledgers`
  (verified after this phase). Every other tenant-owned model is `NOT NULL`.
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
columns: `ledgers` and `journal_entries` remain. `ledgers` is the natural next
conversion (it is the last nullable parent of the receipt tree and is
referenced by receipts whose ownership is now guaranteed); `journal_entries`
follows last, since its ownership edges flow through the ledger side of the
accounting model and through `journalLine`.

```text
receipts.tenantId  nullable -> NOT NULL  [converted 2026-10-21]
```

---

**Production was never contacted.** The source dump was opened read-only and
its hash and byte size were identical before and after. All clones and scratch
databases were dropped before completion. No commit was made; the working tree
is left uncommitted. Second-tenant onboarding remains blocked.
