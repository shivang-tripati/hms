# Phase 3L — Nested-Write Enforcement & Transaction Boundary

**Verdict: PASS WITH BLOCKERS.**

Applies to the declared scope only. **Second-tenant onboarding remains BLOCKED.**

This phase closed the nested-write bypass Phase 3K identified, removed the raw transaction client from every route, and converted the two models that were blocked specifically by that bypass. Eleven of 23 tenant-owned models are now `tenantId NOT NULL`; twelve remain nullable with a stated reason each.

---

## 1. Nested-write inventory and enforcement status

Enumerated by scanning `src/app/api` and `src/lib` for every nested Prisma verb under a tenant-owned root: `create`, `createMany`, `connect`, `connectOrCreate`, `update`, `updateMany`, `upsert`, `delete`, `deleteMany`, `set`, plus relation reassignment.

| Call site | Verb | Child model | Phase 3K status | Phase 3L status |
|---|---|---|---|---|
| `accounting/journal-entries/route.ts:100` | `create` | `journalLine` | hand-stamped | **centrally enforced** |
| `lib/accounting.ts:412,491,591` | `create` | `journalLine` | hand-stamped | **centrally enforced** |
| `invoices/route.ts:101` | `createMany` | `invoiceItem` | hand-stamped | **centrally enforced** |
| `invoices/[id]/route.ts:120` | `createMany` | `invoiceItem` | hand-stamped | **centrally enforced** |
| `holdings/[id]/inspections/route.ts:84` | `create` | `taskExecutionPhoto` | hand-stamped | **centrally enforced** |
| `tasks/[id]/executions/route.ts:83` | `create` | `taskExecutionPhoto` | hand-stamped | **centrally enforced** |
| `location-suggestions/route.ts:75` | `create` | `suggestionPhoto` | hand-stamped | **centrally enforced** |
| `suggestions/route.ts:73` | `create` | `suggestionPhoto` | hand-stamped | **centrally enforced** |
| `location-suggestions/route.ts:67,70` / `suggestions/route.ts:66,69` | `connect` | `city`, `user` | n/a — shared/identity | deliberately untouched |

No nested `connect`, `set`, `connectOrCreate`, `update`, `updateMany`, `upsert`, `delete` or `deleteMany` exists in application code. The attach verbs were nevertheless **unenforced**, which is the vulnerability in §2.

Type-level bypasses found: `src/lib/accounting.ts:98` passes `build(entryNumber) as never` into `tx.journalEntry.create`, which suppresses Prisma's checked input entirely. It is a compile-time escape only — the runtime payload still passes through the delegate and is now nested-enforced — and it is left in place rather than risk a broad accounting refactor.

---

## 2. Vulnerabilities found

### 2.1 Nested attach was completely unenforced

`TENANT_PARENT_REFS` (Phase 3K) inspects top-level scalar FK columns. Relation keys like `lines`, `items`, `photos` were never examined, and Prisma applies nested writes itself, so nothing else looked at them either.

The practical escape was `connect`: unlike nested `update`/`delete`, Prisma does **not** constrain a connect target to the root's existing children, so a foreign id could be attached to another tenant's row.

Reproduction (now a regression test):

```ts
// Tenant A's journal entry, Tenant B's journal line
A.db.journalEntry.update({
  where: { id: mine.id },
  data: { lines: { connect: [{ id: foreignLineId }] } },
})
```

Before Phase 3L this resolved and re-parented B's line onto A's entry. It now throws:

```
Cannot connect "journalLine" id "..." onto "journalEntry.lines":
no "journalLine" row with that id belongs to tenant "..."
```

### 2.2 Nested creates relied on manual stamping

Every nested create site in application code already wrote `tenantId` by hand (Phase 3I/3E work), so **no live exploit existed in shipped code**. The defect was that this was a convention with nothing enforcing it — any new nested write, or any payload spread that reordered keys, would silently produce a NULL tenant. It is now structural rather than conventional.

### 2.3 Eight routes could still obtain the raw transaction client

`tenantTx(rawTx, ctx)` hands business logic the raw Prisma client. Eleven call sites across ten routes used it. A static guard added this phase immediately found three more (`tasks/[id]/review`, and `$transaction` inside four `[id]` routes) that an earlier non-recursive glob had missed.

---

## 3. Central enforcement

### The map

`NESTED_TENANT_CHILDREN` in `src/lib/tenancy/models.ts` maps parent delegate → relation field → child delegate, covering all 24 tenant-owned list relations. Shared (`city`, `holdingType`, `hsnCode`) and identity (`user`) relations are deliberately absent, so legitimate cross-tenant connects keep working.

### The mechanism

`enforceNested()` in `src/lib/tenancy/scoped-delegate.ts` runs on `create`, `createMany`, `createManyAndReturn`, `update`, `updateMany`, `updateManyAndReturn` and both branches of `upsert`, on both `tenantDb` and `tenantTx`.

It is **not** a generic recursive JSON rewriter. It only touches relations listed in the map, and only these verbs:

| Verb | Action | Why |
|---|---|---|
| `create`, `createMany`, `upsert`'s `create` | stamp `tenantId` on every child; throw on a conflicting value | the delegate does not stamp nested rows |
| `connect`, `set` | resolve each referenced id through the tenant-scoped client; throw if absent | Prisma does not constrain attach targets to the root's children |
| `connectOrCreate` | same ownership check via a new `locates` resolver that distinguishes *belongs to nobody* (a legitimate create) from *belongs to someone else* (an attack); stamps the `create` half | as above |
| `update`, `updateMany`, `upsert`'s update half, `delete`, `deleteMany`, `disconnect` | **untouched** | Prisma constrains these to rows already related to the scoped root, so they cannot reach another tenant |

Nothing was rejected outright — no unsupported nested operation exists in application code, so no fail-closed path needed introducing. If one is added later it will be visible in the drift guard's model comparison.

### Guards added

- `tests/static/tenant-write-paths.test.ts` parses `prisma/schema.prisma` and fails if **any** tenant-owned list relation is missing from `NESTED_TENANT_CHILDREN`. This caught a real omission: `holding.bookings -> booking`, which I had missed. The schema is the authority, so the map cannot silently drift.
- A second guard fails if the map ever lists a shared or identity model, which would break legitimate connects.
- The existing `TENANT_PARENT_REFS` ↔ `TENANT_RELATIONS` drift guard is unchanged and still passes.

---

## 4. Transaction boundary

### Change

New `tenantTransaction(ctx, callback, db?)` in `src/lib/tenancy/repository.ts`. It calls the same `db.$transaction`, wraps the client with `tenantTx`, and **never hands the raw client to the callback**. Rollback, isolation and nested operations are unchanged.

All eleven call sites across ten routes migrated: `clients`, `clients/[id]`, `holdings`, `holdings/[id]`, `holdings/[id]/inspections`, `invoices`, `invoices/[id]`, `receipts`, `receipts/[id]`, `accounting/payments`, `tasks/[id]/executions`, `tasks/[id]/review`.

Two call sites used the raw client for a nested-booking check; both now pass the **scoped** `tx`, which is strictly better — `assertBookingsBelongToClient` now runs tenant-scoped automatically.

Result: `$transaction(` and `rawTx` no longer appear in any tenant-owned route. The raw client exists only inside `src/lib/tenancy/repository.ts`.

### Guards added

- `tests/static/no-raw-transaction.test.ts` fails if any tenant-owned route contains `$transaction(` or the identifier `rawTx` (comments and block comments stripped first).
- A second guard fails if any file under `src/lib` outside `repository.ts` opens its own interactive transaction.

### Bypasses that remain technically possible

Stated plainly, because a TypeScript signature is not a runtime boundary:

1. **`tenantTx` is still exported.** `src/lib/accounting.ts` and the accounting helpers receive an already-open transaction from a caller and are typed against it. A future call site could still pass a raw client into `tenantTx`. No route does today; the static guard prevents one appearing in a route, but not in `src/lib`.
2. **Raw SQL.** `$queryRaw`/`$executeRaw` are still reachable on the scoped client, which passes through non-delegate members. Guarded against in routes by `tests/static/tenant-write-paths.test.ts`, not prevented structurally.
3. **The import itself.** Any module can `import { prisma } from "@/lib/db"`. Enforcement is by static guard and review, not by making the singleton unreachable.

What is genuinely closed: ordinary route-level business logic can no longer obtain an unrestricted transaction client.

---

## 5. Regression tests

Seven new integration tests in `tests/int/write-path-isolation.test.ts`, all against the real database:

1. a nested child create that omitted `tenantId` is stamped with the active tenant
2. a nested child create carrying a conflicting `tenantId` is refused
3. a nested `connect` of another tenant's existing child is refused
4. a nested `connect` of the **same** tenant's child still succeeds
5. a failed nested operation persists nothing — neither the root nor the nested child
6. `tenantTx` refuses a conflicting nested `tenantId` inside a real transaction
7. `tenantTx` stamps and commits a valid nested create

Plus four static guards (schema-coverage, shared-model exclusion, route raw-client, lib-transaction confinement).

`tests/int/legacy-uploads.test.ts` is unchanged, including the assertion that a tenantless upload reference is never adopted.

---

## 6. Model-by-model NOT NULL decisions

### Converted (2)

| Model | Reason |
|---|---|
| `invoiceItem` | Nested-only — a repository scan finds **no** `invoiceItem.create/update/upsert` anywhere. Written solely as `items: { createMany }` inside `tx.invoice.create`, now centrally stamped. Parents (`invoice`, `booking`) validated by `TENANT_PARENT_REFS` plus route-level `invoiceRelations`. |
| `journalLine` | Nested-only — no direct create anywhere. Written solely as `lines: { create }` inside `tx.journalEntry.create` in the journal-entries route and the three accounting helpers. `ledgerId` validated by route-level `assertTenantReferences` per line. |

Both were deferred in Phase 3K *specifically* because nested writes bypassed the delegate. That reason no longer applies. Honest caveat: `journal_lines` is empty in the current backup, so that table is proven by write-path analysis rather than existing data.

### Left nullable (12)

| Model | Exact blocker |
|---|---|
| `holding` | Root parent of six tenant-owned relations; also the reference point used to validate them. |
| `booking` | Parent of `advertisement`, `invoice`, `invoiceItem`, `task`. Same ordering constraint. |
| `task` | Parent of `taskExecution`; also written by the platform cron path, which needs its own end-to-end proof. |
| `taskExecution` | Created nested under `task` in two routes and directly in a third — a mixed surface. Holds `taskExecutionPhoto` children. |
| `client` | `ledgerId` is auto-assigned later by the accounting journal flow, so ownership of that link depends on which context created the ledger. |
| `invoice` | Created both directly and with nested items; back-referenced from `receipt`; numbering still global. |
| `receipt` | Transactional; references `invoice` and `journalEntry`; its delete path also removes journal rows. |
| `ledger` | Auto-created by `SystemAccountManager` and by the client-AR-ledger flow inside the journal helpers. |
| `journalEntry` | Transactional; back-referenced from `invoice`, `receipt`, `payment`. |
| `vendor` | Referenced by `ownershipContract`, `payment` and `holding`. |
| `payment` | Transactional; references `vendor` and two ledgers. |
| `companySettings` | Singleton upsert whose PUT explicitly deletes `tenantId` from the payload before merging. Needs its own path proof. |

None is blocked by ambiguous data — all have zero NULL and zero unknown tenant references. Each is held back on write-path proof.

---

## 7. Migration and database rejection

`prisma/migrations/20261017130000_nested_child_tenant_not_null/migration.sql` — fail-fast pre-flight (NULL count → `RAISE EXCEPTION`; unknown-tenant count → `RAISE EXCEPTION`), then two `SET NOT NULL`. Nothing backfilled or renumbered.

Verified on a clone restored from `hms_backup.dump`:

```
invoice_items=NO     journal_lines=NO
invoice_items | 1 row | 0 null
journal_lines | 0 row | 0 null
```

Database-level rejection on the **real** clone:

```
REJECTED-23502: invoice_items
ERROR: null value in column "tenantId" of relation "journal_lines" violates not-null constraint
leaked rows: 0
```

Schema updated to `String` for both. The route call sites already stated `tenantId` explicitly, so no application change was required there; four test fixtures were updated.

---

## 8. Verification results

| Gate | Result |
|---|---|
| `npm test` | **325 passed / 26 files** (was 314/26) |
| `npx tsc --noEmit` | clean |
| `npm run build` | compiled successfully |
| `npx prisma validate` | valid |
| `npx prisma generate` | generated (v7.4.0) |
| Static guards (`tests/static`) | 3 files passed; route inventory `1 unscoped, 0 unexpected` |
| `npm run rehearse:tenancy -- --dump hms_backup.dump` | **PASS**, 0 violations on the real production clone, business data unchanged |

**`npm run db:verify` on `hms_test`** reported `CROSS_TENANT_FK` on `holding_photos` (4 rows). These are deliberate negative-test fixtures: the suites that prove the detectors fire create exactly those shapes, and `hms_test` is recreated per run so the result depends on which suites ran last. The authoritative result is the clone rehearsal: **0 violations**.

**Backup immutability:** `hms_backup.dump` SHA-256 `911B3C61CE48B37A70254A9325414B4D33521A63A539E97F7965E0E07E1133B6`, identical to the Phase 3K reading, unmodified in git. No production connection was made at any point. The rehearsal clone was dropped; only `hms_test` remains.

**Lint:** 177 problems (129 errors, 48 warnings). Errors are **identical** to the Phase 3K baseline (129). This phase orphaned ten `import { prisma }` statements when routes stopped opening transactions; those were removed. The single remaining warning increase is from new test code. Pre-existing unused-variable debt was left alone as unrelated cleanup.

---

## 9. Remaining blockers

- **Twelve models remain nullable** — per-model reasons in §6.
- **`tenantTx` is still exported**, so `src/lib` code holding an open transaction could obtain a scoped wrapper around a raw client. Routes cannot. See §4 for the three bypasses that remain technically possible.
- **Raw SQL** is reachable on the scoped client, guarded statically rather than structurally.
- **Composite tenant foreign keys — still not implemented.** Prerequisites: no parent table has `UNIQUE (tenantId, id)`. Now that eleven models are `NOT NULL`, the four photo tables are the first fully-safe candidates on both sides (`holding_photos` ↔ `holdings` needs `holdings` converted first, so the pair is not yet eligible). No composite FK exists; nothing in this phase should be read as claiming otherwise.
- **Business numbers** — unchanged and out of scope. Global uniqueness remains.
- **No platform-admin role exists.** Tenant lifecycle is a service, not an HTTP route.
- **Legacy uploads — unchanged.** Phase 3G's CDN/proxy cache purge, 12 missing referenced files, 33 orphaned database references, and ownership reconciliation for the 87 quarantined files remain open.

**Second-tenant onboarding remains BLOCKED.**