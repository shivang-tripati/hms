# Phase 3U-P7 - Ledger Tenant Ownership (NOT NULL)

**Verdict: PASS.**

`ledgers.tenantId` is now `NOT NULL`. Every production ledger write path was
audited; all of them already stamped an owner through the scoped delegate or now
state it explicitly from the row that owns it (`ctx.organizationId`,
`client.tenantId`, `vendor.tenantId`). The clone preflight found 3 ledgers, zero
NULL owners, zero unknown owners, and zero cross-tenant references of any kind.
The conversion was proved with NULL, unknown owner, cross-tenant client,
journal-line, ownership-move, duplicate-code, and delete tests, plus a full
tenancy rehearsal. No backfill was performed and no row was repaired, deleted,
or reassigned.

Second-tenant onboarding remains **BLOCKED** by the single remaining nullable
tenant column (`journal_entries`).

---

## 1. Scope and non-goals

### In scope

- Read-only audit of every ledger write path and relationship.
- Preflight `ledgers` on a disposable clone of `hms_backup.dump`.
- Convert `ledgers.tenantId` from nullable to `NOT NULL` with a fail-fast
  migration.
- Prove the conversion at the database level and with regression tests.

### Explicit non-goals

- Converting `journal_entries.tenantId` (the last still-nullable tenant column).
- Adding composite `(tenantId, ...)` foreign keys to `ledgers`.
- Enforcing or changing the self-referencing `parentId` hierarchy beyond the
  tenant-ownership check the migration performs.
- Changing business-number uniqueness, `ON DELETE` behaviour, suspended-tenant
  cleanup, lint debt, or the legacy-upload incident.
- Contacting production. Every operation targeted `hms_test`, a disposable
  clone, or a disposable rehearsal database on the local test container.

---

## 2. Baseline

| Gate | Result |
|---|---|
| Full suite before the change | 26 files / 403 tests passed (end of Phase 3U-P6) |
| New tests added | 12 |
| Full suite after the change | **26 files / 415 tests passed** (single-worker run, 126.07s) |
| Focused `write-path-isolation` + `tenancy-integrity` suites | **127 / 127 passed** (115 before this phase) |
| `tsc --noEmit` | clean |
| `prisma validate` | valid |
| `prisma generate` | succeeded |
| Migrations before the change | 28 |
| Migrations after the change | 29 |
| `hms_backup.dump` SHA-256 | `911B3C61CE48B37A70254A9325414B4D33521A63A539E97F7965E0E07E1133B6` (unchanged) |

Ledger database objects confirmed before the change (on `hms_test`):

- `ledgers_tenantId_fkey` - `ON UPDATE CASCADE ON DELETE RESTRICT`.
- `ledgers_parentId_fkey` (self) - `ON UPDATE CASCADE ON DELETE SET NULL`.
- Referencing foreign keys (7): `clients_ledgerId_fkey` (SET NULL),
  `journal_lines_ledgerId_fkey` (RESTRICT), `ledgers_parentId_fkey` (self,
  SET NULL), `payments_cashBankLedgerId_fkey` (RESTRICT),
  `payments_liabilityLedgerId_fkey` (SET NULL),
  `receipts_cashBankLedgerId_fkey` (RESTRICT), `vendors_ledgerId_fkey`
  (RESTRICT).
- Indexes `Ledger_tenantId_code_key` (unique `tenantId`, `code`), `ledgers_pkey`,
  `ledgers_tenantId_idx`; **no** composite FK on `ledgers` in either direction.

---

## 3. Write-path audit

Every production path that can create or mutate a ledger was read end to end
(API routes, services, nested writes, raw SQL). Git history was not used.

| # | Path | Operation | Authoritative owner | Enforcement | Risk |
|---|---|---|---|---|---|
| 1 | `POST /api/accounting/ledgers` (`src/app/api/accounting/ledgers/route.ts:49`) | create | `requireActiveTenant()` -> scoped `ledger.create`; now also states `tenantId: ctx.organizationId` explicitly | scoped delegate + typed by the now-required column | none |
| 2 | `POST /api/accounting/vendors` (`src/app/api/accounting/vendors/route.ts:89,100`) | create payable group + personal ledger | scoped `ledger.create`; both state `tenantId: ctx.organizationId` | scoped delegate | none |
| 3 | `POST /api/clients` (`src/app/api/clients/route.ts:61,73`) | create debtors group + personal ledger (inside `tenantTransaction`) | scoped `tx.ledger.create`; both state `tenantId: ctx.organizationId` | scoped delegate | none |
| 4 | `getOrCreateClientLedger` (`src/lib/accounting.ts:212`; callers `:340` invoice, `:458` receipt) | create AR ledger (+ attach to client) | takes `tenantId` from the caller's client row (`invoice.client` / `receipt.client`) | scoped `tx`; typed relation to the client | none |
| 5 | `getOrCreateVendorLedger` (`src/lib/accounting.ts:262`; caller `:555` payment) | create AP ledger (+ attach to vendor) | takes `tenantId` from the vendor row (`payment.vendor`) | scoped `tx`; typed relation to the vendor | none |
| 6 | `SystemAccountManager.getAccount` (`src/lib/system-accounts.ts:238`) | create system account | explicit `tenantId` argument; **fails closed** when it is missing (Phase 3E) | explicit value + system-account lookup | none |
| 7 | `PUT/DELETE /api/accounting/ledgers/[id]` (`src/app/api/accounting/ledgers/[id]/route.ts:20,168,212,233,252,282`) | update / delete | scoped `tenantDb`; ownership column never written | delegate scopes reads/writes | none |
| 8 | `PATCH /api/clients/[id]` (`src/app/api/clients/[id]/route.ts:75`) | `tx.ledger.update` (link/rename only) | scoped `tx` | ownership column never written | none |
| 9 | `scripts/seed.ts:31` / `scripts/seed-test.ts:115,132` | `deleteMany` / upserts | explicit `tenantOrg.id` in every seed write | seed data only | none |

Also checked and found clean:

- No `ledger.upsert`, `ledger.createMany`, raw `INSERT INTO ledgers`, or nested
  `ledgers: { create }` anywhere in `src/` outside the paths above.
- `SystemAccountManager.getAccount`'s create is the only "system" ledger writer
  and already fails closed without a tenant (proved by the existing Phase 3E
  test).
- `ledgerSchema` (`src/lib/validations.ts`) has no `tenantId` field, so nothing
  a caller sends can conflict with the delegate-stamped owner.
- `scripts/seed-test.ts` carried a "repair any ledger left un-stamped by an
  earlier run" `updateMany({ where: { tenantId: null } })`; the constraint makes
  that state unreachable, and the pass was removed as genuinely dead code.

**No defect was found.** No production path could persist a NULL-owned ledger,
and the scoped delegate rejects creating or re-pointing a ledger to another
tenant's parents. Six create call-sites across four production files now state
the owner explicitly (section 6) - required by the type system, not by a
behavioural bug.

### Application validation vs database enforcement

The ledger's tenant-scoped parent references (`TENANT_PARENT_REFS`:
`client.ledgerId`, `vendor.ledgerId`, `receipt.cashBankLedgerId`,
`payment.cashBankLedgerId` / `liabilityLedgerId`, `journalLine.ledgerId`) are
guarded by the **application** (scoped delegate -> `TenantScopeError`), not by
the database: `ledgers` carries no composite `(tenantId, ...)` foreign key. The
self-referencing `parentId` hierarchy has no dedicated guard (no
`TENANT_PARENT_REFS` entry), which is unchanged by this phase; the migration
does verify that no existing parent link crosses tenants. A raw SQL ledger row
pointing at another tenant's parent would still be accepted by PostgreSQL. The
migration and tests do not claim otherwise; composite FKs are deferred to a
separate phase (section 11).

---

## 4. Disposable-clone preflight

`hms_backup.dump` was restored into `hms_clone_3u_p7` (disposable naming
pattern enforced by the destructive-operation guard). The dump is pre-tenancy
and records 2 migrations; `prisma migrate deploy` closed history to **28 total -
the exact state production will be in when this migration runs**. Read-only
checks then passed:

| Check | Result |
|---|---|
| `ledgers` rows | 3 |
| NULL `tenantId` | **0** |
| Unknown organization references | **0** |
| Distinct tenants on ledgers | 1 |
| Clients whose tenant differs from their ledger's tenant | **0** |
| Vendors whose tenant differs from their ledger's tenant | **0** |
| Receipts whose tenant differs from their ledger's tenant | **0** |
| Payments whose tenant differs from their cash/bank ledger's tenant | **0** |
| Payments whose tenant differs from their liability ledger's tenant | **0** |
| Journal lines whose tenant differs from their ledger's tenant | **0** |
| Ledgers whose parent belongs to a different tenant | **0** |
| Ledgers under a NULL-owned parent | **0** |
| Children under a NULL-owned ledger (unresolved legacy state) | **0** |
| Missing ledger rows for clients / vendors | **0** |
| Duplicate `(tenantId, code)` (impossible; reported anyway) | **0** |

No row was repaired, deleted, or reassigned.

---

## 5. Migration

`prisma/migrations/20261021230000_ledger_tenant_not_null/migration.sql`

The migration runs `SET LOCAL lock_timeout = '5s'` and a `DO $$` fail-fast
preflight before any DDL. It raises with a counted, explicit message if any of
the following holds:

1. any `ledgers."tenantId" IS NULL`;
2. any `tenantId` with no matching `organizations.id`;
3. any client whose tenant differs from its ledger's tenant
   (`clients.tenantId` is `NOT NULL` as of Phase 3U-P4);
4. any vendor whose tenant differs from its ledger's tenant
   (`vendors.tenantId` is `NOT NULL`);
5. any receipt whose tenant differs from its ledger's tenant
   (`receipts.tenantId` is `NOT NULL` as of Phase 3U-P6);
6. any payment whose tenant differs from its cash/bank or liability ledger's
   tenant (`payments.tenantId` is `NOT NULL`);
7. any journal line whose tenant differs from its ledger's tenant
   (`journal_lines.tenantId` is `NOT NULL`);
8. any ledger whose parent belongs to a different tenant.

All five child-side columns in checks 3-7 and the ledger side itself are total
once check 1 has passed, so these checks compare `tenantId` values directly -
there is no nullable side left that could be an unresolved legacy state. The
self-parent check (8) is likewise a full comparison because both rows are
ledgers, hence both owned after check 1.

Only then:

```sql
ALTER TABLE "ledgers" ALTER COLUMN "tenantId" SET NOT NULL;
```

No backfill, no data repair, no index or FK added or dropped, and no `ON DELETE`
action changed.

---

## 6. Schema and application changes

`prisma/schema.prisma`:

```prisma
tenantId          String        // Phase 3U-P7: NOT NULL; every write path stamps an owner
tenant            Organization  @relation(fields: [tenantId], references: [id])
```

The required column and relation surfaced exactly 24 typed sites, each fixed
minimally:

- **Production (6 sites, 4 files):**
  - `src/app/api/accounting/ledgers/route.ts` - `{ ...parsed, tenantId: ctx.organizationId }`.
  - `src/app/api/accounting/vendors/route.ts` - the "Sundry Creditors" group create now states `tenantId: ctx.organizationId` (the personal ledger already did).
  - `src/app/api/clients/route.ts` - both the "Sundry Debtors" group and the personal AR ledger create now state `tenantId: ctx.organizationId`.
  - `src/lib/accounting.ts` - `getOrCreateClientLedger` / `getOrCreateVendorLedger` take `tenantId: string` from the client/vendor row they are already given and write it explicitly; callers were unchanged because `invoice.client` / `receipt.client` / `payment.vendor` already carry it.
- **Scripts (1 site):** `scripts/seed-test.ts` - the unreachable NULL-ledger repair pass removed.
- **Test fixtures (2 helpers):** `tests/helpers/fixtures.ts` `payablesLedgerId` and `cashLedgerId` now throw when no tenant is available instead of falling back to writing an un-owned row.
- **Tests (15 sites):** `tests/int/accounting.test.ts` (4), `tests/int/journal-tenancy.test.ts` (1), `tests/int/nested-and-transactions.test.ts` (1), `tests/int/slice4-relations.test.ts` (1), `tests/int/tenancy-integrity.test.ts` (1), and `tests/int/write-path-isolation.test.ts` (7) now state the owner explicitly.

`system-accounts.ts:238` already passed an explicit `tenantId` (Phase 3E) and
needed no change; its update path (`:141`) only touches `isActive`.

---

## 7. Database-level proof

### Disposable clone (`hms_clone_3u_p7`, 29 migrations)

| Operation | Result |
|---|---|
| Column nullability after migration | `is_nullable = NO` |
| Raw INSERT with NULL `tenantId` | rejected, SQLSTATE `23502` |
| Raw INSERT with an unknown organization | rejected, SQLSTATE `23503` (`ledgers_tenantId_fkey`) |
| Valid same-tenant INSERT | accepted; visible inside the transaction; rolled back cleanly (3 ledgers / 0 NULL persisted) |
| Ledger foreign keys after migration | unchanged (`tenantId` RESTRICT, self `parentId` SET NULL) |
| Referencing foreign keys after migration | all 7 unchanged with their delete actions |
| Composite keys on `ledgers` after migration | 0 in both directions; only single-column FKs |
| Indexes after migration | unchanged (3: `Ledger_tenantId_code_key`, `ledgers_pkey`, `ledgers_tenantId_idx`) |
| Preserved SQL-only objects | all 7 composite FKs present; `holdings_tenantId_id_key` present |
| Ledger ownership invariants (NULL, unknown, cross client/vendor/receipt/payment/journal-line/parent) | all 0 |

### Final schema re-verified on `hms_test` after the suite

| Check | Result |
|---|---|
| `ledgers.tenantId` nullability | `NO` |
| Migrations applied | 29 |
| Remaining nullable tenant columns | `journal_entries` only |
| Remaining composite FKs | all 7 present |
| `holdings_tenantId_id_key` | present |
| Ledger ownership invariants | all 0 |

---

## 8. Automated tests

Added to `tests/int/write-path-isolation.test.ts` in the
`Phase 3U-P7: ledgers.tenantId NOT NULL` block (12 tests):

1. `ledgers.tenantId` reports `is_nullable = NO` in `information_schema`.
2. A scoped create stamps the active tenant and keeps the
   `parentId` hierarchy intact.
3. A raw INSERT with NULL `tenantId` fails with Prisma `P2010` /
   `originalCode 23502`, and nothing is persisted.
4. A raw INSERT with an unknown organization fails with `P2010` /
   `originalCode 23503`, and nothing is persisted.
5. **Application-level:** a scoped create linking a client to another tenant's
   ledger is rejected with `TenantScopeError`.
6. **Application-level:** an update re-pointing a client at another tenant's
   ledger is rejected and the row is unchanged.
7. **Application-level:** a scoped journal-line create against another tenant's
   ledger is rejected with `TenantScopeError`.
8. **Application-level:** an update moving a ledger to another tenant is
   rejected and ownership is unchanged.
9. An update (rename / deactivate) and a delete of a ledger with no blocking
   children still succeed.
10. A duplicate `code` within the same tenant is rejected while the same `code`
    under a different tenant is accepted.
11. The ledger foreign keys are preserved exactly and `ledgers_tenant*` names
    contain only `ledgers_tenantId_fkey` - no composite key was added.
12. Every referencing foreign key and its delete action is intact (7 of them,
    including the self-reference).

The cross-tenant tests are explicitly labelled application-level; the
database-level negative tests assert SQLSTATE codes from real PostgreSQL
errors. Existing coverage that already proves neighbouring invariants remains
in place and passing: `accounting.test.ts` (client/vendor ledger reuse,
system-account deactivation, balancing), `journal-tenancy.test.ts` (ledger
ownership in journals), and the scoped-delegate suites.

### Pre-existing tests adapted to the new constraint (assertions unchanged)

Three test surfaces described states that the constraint now makes impossible.
They were re-pointed at still-reachable shapes; no assertion was removed or
weakened:

- `tests/int/tenancy-integrity.test.ts` - `NULL_TENANT_ID` detection moved from
  `ledgers` to `journal_entries` (the last nullable model), and the synthetic
  tenant fixture now creates a journal entry + line so the mutation and its
  cleanup are real. The test still plants a row with a NULL owner and asserts
  the verifier reports it.
- `tests/int/tenancy-integrity.test.ts` - `UNTENANTED_PARENT` moved from the
  receipt -> ledger edge to the journal-line -> journal-entry edge (the only
  remaining nullable parent), preserving the exact shape: a tenant-owned child
  referencing an un-owned parent.
- `tests/int/accounting.test.ts` - "does NOT reuse a ledger the tenant does not
  own" previously simulated the state with a NULL-tenant "orphan" ledger. It now
  uses a ledger owned by a **real second tenant** (the true cross-tenant shape
  the guard exists for) and keeps the original assertions: the journal does not
  reuse the foreign ledger, and the fresh ledger used is owned by the active
  tenant.

---

## 9. Verification

| Gate | Result |
|---|---|
| `npx prisma validate` | valid |
| `npx prisma generate` | succeeded |
| `npx tsc --noEmit` | clean |
| Focused `write-path-isolation` + `tenancy-integrity` suites | **127 / 127 passed** |
| Full Vitest suite, single worker | **26 files / 415 tests passed** (126.07s) |
| `npm run rehearse:tenancy` | **PASS**, migration history closed (29 migrations, including `20261021230000_ledger_tenant_not_null`), clone restore OK, business data unchanged, tenant coverage complete, legacy role mapping correct, settings cardinality PASS, tenant integrity 23 tables / 34 relationships / **0 violations** |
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
| Clone database | `hms_clone_3u_p7` dropped |
| Rehearsal database | `hms_rehearsal` dropped |
| Final database inventory | `hms_test` (plus the container's internal `postgres`) only |

---

## 11. Ledger-to-parent composite FK: viability

Still not installable, but the blockers moved. On the child side every
referencing column is now `NOT NULL` with a `NOT NULL` owner
(`clients.ledgerId`, `journal_lines.ledgerId`, `payments.*LedgerId`,
`receipts.cashBankLedgerId`, etc.). The blocking prerequisite is on the
**parent** side: `ledgers` has no `(tenantId, id)` unique key, which a
composite FK requires. A future, explicitly scoped phase would first add that
key (modelled the same way as `holdings_tenantId_id_key`, which is created
manually and not represented in Prisma), then install the composite FKs with
`ON DELETE RESTRICT ON UPDATE CASCADE` to match current behaviour. The
self-referencing `parentId` edge would need the same treatment, and it currently
has no application-level guard either - a policy decision deferred with it. Not
covered in this phase, by instruction.

---

## 12. Remaining blockers

- **Second-tenant onboarding remains BLOCKED.**
- **One tenant column remains nullable:** `journal_entries` (verified after
  this phase). Every other tenant-owned model is `NOT NULL`.
- **Prisma does not model the manually managed database constraints.** The
  seven composite FKs and the holdings unique index must survive future
  `migrate diff` runs.
- **The ledger self-parent hierarchy has no tenant guard** beyond the one-time
  migration check.
- **Suspended-tenant holdings can still have `status` changed by cleanup.** No
  ownership impact; lifecycle policy is unresolved.
- **Repository-wide lint still fails** with pre-existing debt.
- **Legacy uploads remain an open operational incident.**
- **Business numbers remain globally unique.**

---

## 13. Next safest step

Do not enable second-tenant onboarding yet. One nullable tenant column remains:
`journal_entries`. It is the last conversion and the most entangled: its
ownership edges flow through `journal_lines` (already owned) and the
invoice/receipt/payment link columns, and the two re-pointed integrity tests
already exercise it as the target of the `NULL_TENANT_ID` and
`UNTENANTED_PARENT` checks. After that conversion, the onboarding decision can
finally be re-evaluated.

```text
ledgers.tenantId  nullable -> NOT NULL  [converted 2026-10-21]
journal_entries.tenantId  nullable -> NOT NULL  [only one remaining]
```

---

**Production was never contacted.** The source dump was opened read-only and
its hash and byte size were identical before and after. All clones and scratch
databases were dropped before completion. No commit was made; the working tree
is left uncommitted. Second-tenant onboarding remains blocked.
