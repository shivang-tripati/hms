# Phase 3U-P5 - Invoice Tenant Ownership (NOT NULL)

**Verdict: PASS.**

`invoices.tenantId` is now `NOT NULL`. Every production invoice write path was
audited and already stamps an owner or never touches the ownership column; the
clone preflight found zero NULL owners and zero cross-tenant references. The
conversion was proved with NULL, unknown owner, cross-tenant client/booking
create and update, ownership-move, RESTRICT-deletion, and cascade tests, plus a
full tenancy rehearsal. No backfill was performed and no row was repaired,
deleted, or reassigned.

Second-tenant onboarding remains **BLOCKED** by the remaining nullable tenant
columns.

---

## 1. Scope and non-goals

### In scope

- Read-only audit of every invoice write path and relationship.
- Preflight `invoices` on a disposable clone of `hms_backup.dump`.
- Convert `invoices.tenantId` from nullable to `NOT NULL` with a fail-fast
  migration.
- Prove the conversion at the database level and with regression tests.

### Explicit non-goals

- Converting `receipt`, `ledger`, `journalEntry`, or any other still-nullable
  tenant column.
- Adding composite `(tenantId, clientId)` / `(tenantId, bookingId)` foreign keys
  to `invoices`.
- Changing business-number uniqueness, `ON DELETE` behaviour, suspended-tenant
  cleanup, lint debt, or the legacy-upload incident.
- Contacting production. Every operation targeted `hms_test`, a disposable
  clone, or a disposable rehearsal database on the local test container.

---

## 2. Baseline

| Gate | Result |
|---|---|
| Full suite before the change | 26 files / 379 tests passed (end of Phase 3U-P4) |
| New tests added | 12 |
| Full suite after the change | **26 files / 391 tests passed** (single-worker run, 105.22s) |
| Focused `write-path-isolation` suite | **91 / 91 passed** (79 before this phase) |
| `tsc --noEmit` | clean |
| `prisma validate` | valid |
| `prisma generate` | succeeded |
| Migrations before the change | 26 |
| Migrations after the change | 27 |
| `hms_backup.dump` SHA-256 | `911B3C61CE48B37A70254A9325414B4D33521A63A539E97F7965E0E07E1133B6` (unchanged) |

Invoice database objects confirmed before the change (on `hms_test`):

- `invoices_tenantId_fkey` - `ON UPDATE CASCADE ON DELETE RESTRICT`.
- `invoices_clientId_fkey` - `ON UPDATE CASCADE ON DELETE RESTRICT`.
- `invoices_bookingId_fkey` - `ON UPDATE CASCADE ON DELETE RESTRICT`.
- `invoices_hsnCodeId_fkey` - `ON UPDATE CASCADE ON DELETE RESTRICT`.
- `invoices_journalEntryId_fkey` - `ON UPDATE CASCADE ON DELETE SET NULL`.
- Referenced by `invoice_items_invoiceId_fkey` (`ON DELETE CASCADE`) and
  `receipts_invoiceId_fkey` (`ON DELETE RESTRICT`).
- Indexes `invoices_pkey`, `invoices_invoiceNumber_key`,
  `invoices_clientId_idx`, `invoices_bookingId_idx`, `invoices_status_idx`,
  `invoices_tenantId_idx`, `invoices_invoiceDate_idx`; **no** `(tenantId, id)`
  unique key and no composite FK on `invoices`.

---

## 3. Write-path audit

Every production path that can create or mutate an invoice was read end to end
(API routes, services, nested writes, raw SQL). Git history was not used.

| # | Path | Operation | Authoritative owner | Enforcement | Risk |
|---|---|---|---|---|---|
| 1 | `POST /api/invoices` (`src/app/api/invoices/route.ts:86`) | create with nested items | `requireActiveTenant()` -> explicit `tenantId: ctx.organizationId` added in this phase | `tenantTransaction` scoped tx; delegate stamps and rejects a conflicting caller value; items nested and stamped explicitly | none |
| 2 | `POST /api/invoices` (`src/app/api/invoices/route.ts:120`) | create (pass-through branch) | same `tenantTransaction` | payload is passed as `rest`; the scoped delegate stamps `tenantId` before the write; no caller-controlled `tenantId` (schema has no such field) | none |
| 3 | `PUT /api/invoices/[id]` (`src/app/api/invoices/[id]/route.ts:99,133,145`) | update (header, replace items, totals) | scoped update; `invoiceUpsertPayloadSchema` has no `tenantId` field | delegate forces the tenant in `where`/`data` and re-asserts parent refs (`TENANT_PARENT_REFS.invoice`); ownership column never written | none |
| 4 | `DELETE /api/invoices/[id]` (`src/app/api/invoices/[id]/route.ts:206`) | delete (`invoiceItem.deleteMany` then invoice delete) | scoped | delegate scopes the delete; receipts `RESTRICT` blocks deletion while invoiced | none (ownership not inferred) |
| 5 | `POST /api/receipts` (`src/app/api/receipts/route.ts:86`) | `invoice.update` (paidAmount, status) | scoped transaction | scoped delegate; ownership column never written | none |
| 6 | `DELETE /api/receipts/[id]` (`src/app/api/receipts/[id]/route.ts:38`) | `invoice.update` (revert paidAmount, status) | scoped transaction | scoped delegate; ownership column never written | none |
| 7 | `createInvoiceJournal` (`src/lib/accounting.ts:423`) | `invoice.update` (link `journalEntryId` only) | receives a tenant-scoped client | scoped delegate; ownership column never written | none |

Also checked and found clean:

- No `INSERT INTO invoices` (or any raw invoice write) anywhere in `src/` or
  `scripts/`; `invoiceItem.create` appears only nested inside invoice creates.
- No nested `invoices: { create }` writes from any other model; no invoice
  writes in server actions, cron jobs, or webhooks (none exist).
- Prisma references to invoices: `InvoiceItem.invoiceId` (required) and
  `Receipt.invoiceId` (required) - neither can create an invoice.
- The historical backfill `20261015100100_backfill_legacy_tenant` stamps
  `invoices.tenantId` for legacy rows; it is a migration, not a runtime path.

**No defect was found.** No production path can persist a NULL-owned invoice,
and the scoped delegate rejects creating or re-pointing an invoice to another
tenant's client/booking/journal entry. The only production change needed was
stating the owner explicitly in the line-item branch of the invoices POST route
(section 6).

### Application validation vs database enforcement

The invoice's tenant-scoped parent references (`TENANT_PARENT_REFS.invoice` ->
`clientId`, `bookingId`, `journalEntryId`) are guarded by the **application**
(scoped delegate -> `TenantScopeError`, plus the relations verifier), not by the
database: `invoices` carries no composite `(tenantId, ...)` foreign key. A raw
SQL invoice row pointing at another tenant's client or booking would still be
accepted by PostgreSQL. The migration and tests do not claim otherwise; the
composite FK is deferred to a separate phase (section 11).

---

## 4. Disposable-clone preflight

`hms_backup.dump` was restored into `hms_clone_3u_p5` (disposable naming
pattern enforced by the destructive-operation guard). The dump is pre-tenancy
and records 2 migrations; `prisma migrate deploy` closed history to **26 total
- the exact state production will be in when this migration runs**. Read-only
checks then passed:

| Check | Result |
|---|---|
| `invoices` rows | 1 |
| `invoice_items` rows | 1 |
| Receipts referencing an invoice | 0 |
| NULL `tenantId` | **0** |
| Unknown organization references | **0** |
| Distinct tenants on invoices | 1 |
| Missing client / booking / HSN references | **0** |
| Invoices whose tenant differs from their client's tenant | **0** |
| Invoices whose tenant differs from their booking's tenant | **0** |
| Invoices whose tenant differs from their journal entry's tenant (non-NULL journals) | **0** |
| Invoice items belonging to a different tenant than their invoice | **0** |
| Receipts (non-NULL owners) belonging to a different tenant than their invoice | **0** |
| Invoice items under a NULL-owned invoice | **0** |
| Receipts under a NULL-owned invoice | **0** |
| Duplicate `(tenantId, id)` (impossible; reported anyway) | **0** |

No row was repaired, deleted, or reassigned. The row counts are from the source
dump, not from any cleanup step.

---

## 5. Migration

`prisma/migrations/20261021210000_invoice_tenant_not_null/migration.sql`

The migration runs `SET LOCAL lock_timeout = '5s'` and a `DO $$` fail-fast
preflight before any DDL. It raises with a counted, explicit message if any of
the following holds:

1. any `invoices."tenantId" IS NULL`;
2. any `tenantId` with no matching `organizations.id`;
3. any invoice whose tenant differs from its client's tenant
   (`clients.tenantId` is `NOT NULL` as of Phase 3U-P4);
4. any invoice whose tenant differs from its booking's tenant
   (`bookings.tenantId` is `NOT NULL` as of Phase 3U-P3);
5. any invoice whose tenant differs from its journal entry's tenant (journal
   entries with NULL owners are skipped; `journal_entries.tenantId` is still
   nullable);
6. any invoice item whose tenant differs from its invoice's tenant
   (`invoice_items.tenantId` has been `NOT NULL` since Phase 3J);
7. any receipt (non-NULL owner) whose tenant differs from its invoice's tenant
   (`receipts.tenantId` is still nullable).

Only then:

```sql
ALTER TABLE "invoices" ALTER COLUMN "tenantId" SET NOT NULL;
```

No backfill, no data repair, no index or FK added or dropped, and no `ON DELETE`
action changed.

---

## 6. Schema and application changes

`prisma/schema.prisma`:

```prisma
tenantId   String        // Phase 3U-P5: NOT NULL; every write path stamps an owner
tenant     Organization  @relation(fields: [tenantId], references: [id])
```

The required relation surfaced exactly these sites; each was fixed minimally
(11 in total):

- `src/app/api/invoices/route.ts` - the line-item create now states
  `tenantId: ctx.organizationId` explicitly. The scoped transaction already
  stamped it at runtime; stating it keeps the create type- and
  review-visible and is the only production change in this phase. The
  pass-through branch (line 120) passes `rest` straight through and was left
  behaviourally unchanged: the same scoped delegate injects the owner, and the
  P5 tests cover scoped stamping end to end.
- `tests/helpers/fixtures.ts` - `createSentInvoice` now resolves the scoped
  `organizationId` from the client it is given and throws if the client is not
  tenant-scoped. Callers already passed a scoped client.
- 9 typed test `invoice.create` sites updated to state the owner:
  `tests/int/accounting.test.ts` (1, reusing `existingInvoice.tenantId`),
  `tests/int/journal-tenancy.test.ts` (1),
  `tests/int/nested-and-transactions.test.ts` (1),
  `tests/int/nested-read-isolation.test.ts` (1),
  `tests/int/slice0-document-routes.test.ts` (1),
  `tests/int/tenancy-integrity.test.ts` (1),
  `tests/int/write-path-isolation.test.ts` (3, including the `invoiceData`
  helper).

No production invoice write path needed a behavioural change: all seven paths
already stamped or never touched the ownership column. `src/lib/accounting.ts`
was unchanged (the journal link updates `journalEntryId` only).

---

## 7. Database-level proof

### Disposable clone (`hms_clone_3u_p5`, 27 migrations)

| Operation | Result |
|---|---|
| Column nullability after migration | `is_nullable = NO` |
| Raw INSERT with NULL `tenantId` | rejected, SQLSTATE `23502` |
| Raw INSERT with an unknown organization | rejected, SQLSTATE `23503` (`invoices_tenantId_fkey`) |
| Valid same-tenant INSERT | accepted; visible inside the transaction; rolled back cleanly (0 rows persisted) |
| Invoice foreign keys after migration | unchanged (`tenantId`/`clientId`/`bookingId`/`hsnCodeId` RESTRICT, `journalEntryId` SET NULL) |
| Referencing foreign keys after migration | unchanged (`invoice_items` CASCADE, `receipts` RESTRICT) |
| Composite keys on `invoices` after migration | 0; only single-column FKs |
| Indexes after migration | unchanged (7, including `invoices_tenantId_idx`) |
| Preserved SQL-only objects | all 7 composite FKs present; `holdings_tenantId_id_key` present |
| P3/P4/P5 migrated tables | `tasks`, `bookings`, `clients`, `invoices` all `NO` |
| Integrity invariants (NULL, unknown, cross client/booking, cross items) | all 0 |

### Final schema re-verified on `hms_test` after the suite

| Check | Result |
|---|---|
| `invoices.tenantId` nullability | `NO` |
| Migrations applied | 27 |
| Remaining composite FKs | all 7 present |
| `holdings_tenantId_id_key` | present |
| Remaining nullable tenant columns | `journal_entries`, `ledgers`, `receipts` |

---

## 8. Automated tests

Added to `tests/int/write-path-isolation.test.ts` in the
`Phase 3U-P5: invoices.tenantId NOT NULL` block (12 tests):

1. `invoices.tenantId` reports `is_nullable = NO` in `information_schema`.
2. A scoped create stamps the active tenant, persists it, and keeps the
   same-tenant client/booking links.
3. A raw INSERT with NULL `tenantId` fails with Prisma `P2010` /
   `originalCode 23502`, and nothing is persisted.
4. A raw INSERT with an unknown organization fails with `P2010` /
   `originalCode 23503`, and nothing is persisted.
5. **Application-level:** a scoped create linking another tenant's client is
   rejected with `TenantScopeError`.
6. **Application-level:** a scoped create linking another tenant's booking is
   rejected with `TenantScopeError`.
7. **Application-level:** an update re-pointing an invoice at another tenant's
   client is rejected and the row is unchanged.
8. **Application-level:** an update moving an invoice to another tenant is
   rejected and ownership is unchanged.
9. Deleting an invoice referenced by a receipt is rejected with SQLSTATE
   `23503`, and both rows remain with ownership intact.
10. Deleting an invoice with nested items and no blocking children still
    succeeds and cascades the items.
11. The invoice foreign keys are preserved exactly and `invoices_tenant*` names
    contain only `invoices_tenantId_fkey` - no composite key was added.
12. The referencing foreign keys are preserved exactly: only
    `invoice_items_invoiceId_fkey` (CASCADE) and `receipts_invoiceId_fkey`
    (RESTRICT).

The cross-tenant tests are explicitly labelled application-level; the
database-level negative tests assert SQLSTATE codes from real PostgreSQL
errors.

### Pre-existing tests adapted to the new constraint (assertions unchanged)

One test surface described a state that the constraint now makes impossible.
It was re-pointed at a still-reachable shape; no assertion was removed or
weakened:

- `tests/int/tenancy-integrity.test.ts` - `NULL_TENANT_ID` detection moved from
  `invoices` to `receipts` (still nullable). The test still plants a real
  un-owned row and asserts the verifier reports it. No other suite needed
  adaptation: the Phase 3U-P4 `legacy-uploads` constraint-drop simulation and
  the receipt -> ledger `UNTENANTED_PARENT` shape are unaffected.

---

## 9. Verification

| Gate | Result |
|---|---|
| `npx prisma validate` | valid |
| `npx prisma generate` | succeeded |
| `npx tsc --noEmit` | clean |
| Focused `write-path-isolation` suite | **91 / 91 passed** |
| Full Vitest suite, single worker | **26 files / 391 tests passed** (105.22s) |
| `npm run rehearse:tenancy` | **PASS**, migration history closed (27 migrations, including `20261021210000_invoice_tenant_not_null`), clone restore OK, business data unchanged, tenant coverage complete, legacy role mapping correct, settings cardinality PASS, tenant integrity 23 tables / 34 relationships / **0 violations** |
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
| Clone database | `hms_clone_3u_p5` dropped |
| Rehearsal database | `hms_rehearsal` dropped |
| Final database inventory | `hms_test` (plus the container's internal `postgres`) only |

---

## 11. Invoice-to-parent composite FK: viability

Not yet installable as a single phase. On the invoice side the prerequisites
hold (`invoices."clientId"` and `invoices."bookingId"` are required and
`invoices."tenantId"` is `NOT NULL` as of this phase), but the blocking
prerequisite is on the **parent** side: neither `clients` nor `bookings` has a
`(tenantId, id)` unique key, which a composite FK requires. `journal_entries`
is additionally nullable, which makes an `(tenantId, journalEntryId)` composite
FK semantically awkward while rows can legitimately have no tenant.

A future, explicitly scoped phase would first add `clients_tenantId_id_key`
and `bookings_tenantId_id_key` (modelled the same way as
`holdings_tenantId_id_key`, which is created manually and not represented in
Prisma), then install the composite FKs with `ON DELETE RESTRICT ON UPDATE
CASCADE` to match current behaviour. Not covered in this phase, by
instruction.

---

## 12. Remaining blockers

- **Second-tenant onboarding remains BLOCKED.**
- **Three tenant columns remain nullable:** `journal_entries`, `ledgers`,
  `receipts` (verified after this phase).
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
and focused tests. `receipt` is the natural next conversion (its invoice parent
and client are required and already `NOT NULL`, and it is the last child node of
the invoice tree); `ledgers` and `journal_entries` follow.

```text
invoices.tenantId  nullable -> NOT NULL  [converted 2026-10-21]
```

---

**Production was never contacted.** The source dump was opened read-only and
its hash and byte size were identical before and after. All clones and scratch
databases were dropped before completion. No commit was made; the working tree
is left uncommitted. Second-tenant onboarding remains blocked.
