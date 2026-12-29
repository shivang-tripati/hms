# Phase 3M — Tenant Capability Boundary & Next Proven NOT NULL Batch

**Verdict: PASS WITH BLOCKERS.**

Applies to the declared scope only. **Second-tenant onboarding remains BLOCKED.**

This phase closed the `tenantTx` export, fixed two real raw-client escape paths, converted three more models, and prepared the composite-key prerequisites. Fourteen of 23 tenant-owned models are now `tenantId NOT NULL`; nine remain nullable with a stated reason each.

---

## 1. Baseline and final verification

| Gate | Baseline (Phase 3L) | Final (Phase 3M) |
|---|---|---|
| `npm test` | 325 passed / 26 files | **331 passed / 26 files** |
| `npx tsc --noEmit` | clean | clean |
| `npm run build` | compiled | compiled successfully |
| `npx prisma validate` | valid | valid |
| `npx prisma generate` | generated | generated |
| Static guards | 20 passed | **23 passed** |
| Route scope inventory | 1 unscoped, 0 unexpected | 1 unscoped, 0 unexpected |
| `rehearse:tenancy` (real clone) | PASS, 0 violations | **PASS, 0 violations, business data unchanged** |
| Migrations | 14 | 16 |

**Flakiness, stated honestly.** The first baseline run failed on
`nested-read-isolation.test.ts > analytics overview carries no other tenant's tagged rows`
with `Error: timeout exceeded when trying to connect` — the recurring container
symptom, not an assertion failure; the file passes 16/16 in isolation. It
recurred on two later full runs before a clean one. Every reported failure in
this phase was of that kind and is recorded rather than smoothed over.

`db:verify` against `hms_test` reports `CROSS_TENANT_FK` on `holding_photos`,
which is a deliberate negative-test fixture. The authoritative result is the
clone rehearsal: **0 violations**.

---

## 2. Transaction capability-boundary changes

### `tenantTx` is now private

`tenantTx(rawTx, ctx)` is no longer exported from `src/lib/tenancy/repository.ts`.
`tenantTransaction(ctx, callback, db?)` is the sole entry point for tenant-scoped
interactive transactions.

This was possible without touching accounting: `src/lib/accounting.ts` only
*mentions* `tenantTx` in a doc comment — it receives an already-open scoped
client and never constructs one. The eleven call sites across ten routes were
migrated in Phase 3L; the three test suites that constructed transactions
directly were migrated here.

### Two real escape paths found and fixed

**a) Invoice routes passed the raw singleton into a tenant-facing guard.**
`invoices/route.ts` and `invoices/[id]/route.ts` both called
`assertBookingsNotAlreadyBilled(prisma, ...)` from a tenant-resolved request
handler. That helper reads `invoice.findFirst({ ... })` with no tenant predicate
— every tenant's invoices — and its error message discloses the matching
`invoiceNumber`, which could belong to another tenant.

Fixed at the root: `_invoice-helpers.ts` now types both helpers as
`ScopedDb = Pick<TenantScopedDb, "booking" | "invoice">`, so passing the raw
client is a compile error, and both call sites pass the scoped client. The
duplicate-booking check is now genuinely per-tenant, which is also the correct
business rule.

**b) `SystemAccountManager` read ledgers globally by default.**
`getAccount(accountType, tx = prisma, tenantId?)` defaulted its client to the raw
singleton, and `getWhereClause` matches on business flags only
(`isRevenue`, `isCash`, …) with **no tenant predicate of its own**. An unscoped
caller would receive the first matching ledger across every tenant.

Fixed at the query level rather than by trusting the caller's client:
`getWhereClause` now takes the tenant and adds it to every branch, and
`getAccount` **fails closed** when no tenant is supplied. The `createAccount`
code lookup was scoped the same way. The one remaining `prisma` use in the file
is `validateSystemAccounts`, an explicitly global health diagnostic that
documents its own cross-tenant semantics.

### Static guards

- `tenantTx` may not be imported or called outside `repository.ts` (comments stripped before matching).
- No tenant-owned route may contain `$transaction(` or the identifier `rawTx`.
- No file under `src/lib` outside `repository.ts` may open its own interactive transaction.
- **Singleton-import inventory**: every module importing `@/lib/db` must match a documented entry with a stated reason. New importers fail the build until classified.
- **Raw SQL** is prohibited outside `src/lib/tenancy` (was route-only in Phase 3G). Raw SQL exists only in the three tenancy infrastructure modules.

### Bypasses that remain technically possible

A TypeScript export boundary is not a runtime sandbox, and I do not claim otherwise:

1. **The Prisma singleton is still importable.** Any module can `import { prisma } from "@/lib/db"`. Enforcement is by static guard and review. The guard makes the list explicit and prevents silent growth; it does not make the import impossible.
2. **`SystemAccountManager` is still `tx: any`.** Its queries are now tenant-filtered by a required parameter, so the risk is closed at the query, but the type permits any client.
3. **`tenantTx` could be re-exported.** A static guard fails if it is imported or called outside the infrastructure module, but it is not `private` in a module-system sense.
4. **Runtime tampering.** A caller could monkey-patch the Prisma client. Out of scope and not claimed.

What is genuinely closed: **ordinary route-level and business-service code can no longer obtain an unrestricted transaction client**, and tenant-owned reads that previously ran unscoped now carry an explicit tenant predicate.

---

## 3. Raw Prisma and raw SQL guard coverage

| Surface | Guard | Result |
|---|---|---|
| `$transaction` / `rawTx` in routes | `no-raw-transaction` | 0 offenders |
| Interactive transactions outside tenancy infra | `no-raw-transaction` | 0 offenders |
| `tenantTx` outside tenancy infra | `no-raw-transaction` | 0 offenders |
| Prisma-singleton imports | `no-raw-transaction` | all classified (cron/cleanup, master-data, users, billing UI, auth, `src/lib/tenancy`, maintenance-scheduler, accounting) |
| Raw SQL in routes **and** `src/lib` | `no-raw-transaction` | confined to `src/lib/tenancy` |
| Nested-write coverage vs schema | `tenant-write-paths` | 0 uncovered |
| Shared/identity wrongly tenant-enforced | `tenant-write-paths` | 0 |
| `TENANT_PARENT_REFS` ↔ integrity relations | `tenant-write-paths` | 0 drift |

Remaining documented singleton importers are all justified: platform cron,
shared master-data and identity routes (no `tenantId` by design), the billing UI,
auth, tenancy infrastructure itself, the maintenance scheduler, and accounting.

---

## 4. The 12-model write-path proof matrix

| Model | Write paths | Status | Evidence / blocker |
|---|---|---|---|
| `companySettings` | `PUT /api/settings` (update-or-create), `settings-init.ts` (create) | **FIXED — NEEDS VERIFICATION** | All scoped; PUT deletes `tenantId` then relies on the delegate. Write paths are sound, but it is the anchor table for the legacy backfill (below). |
| `taskExecution` | 2 creates, 2 updates, all scoped | **PROVEN → converted** | Parent `taskId` validated on create *and* update; nested photos already `NOT NULL` + centrally stamped. |
| `payment` | 1 create, 1 journal back-link update | **PROVEN → converted** | All three parents in `TENANT_PARENT_REFS` + route-level `paymentRelations`. |
| `vendor` | 5 sites, all scoped | **PROVEN → converted** | `ledgerId` validated; `cityId` shared by design; nested relations centrally enforced. |
| `booking` | 4 scoped + `cron/cleanup` raw `updateMany` (status only) | **BLOCKED** | Write paths are sound, but the legacy-backfill regression suite creates NULL-tenant bookings. |
| `holding` | 10 scoped + raw cron `updateMany` | **BLOCKED** | Parent of six tenant-owned relations; also the source `maintenance-scheduler` copies `task.tenantId` from. |
| `task` | 6 scoped + **raw** `prisma.task.create` in the platform scheduler | **BLOCKED** | The scheduler copies `holding.tenantId`; until `holding` is `NOT NULL` that copy can still yield NULL. Ordering dependency, not a defect. |
| `client` | 3 scoped + `accounting.ts` ledgerId update | **BLOCKED** | `ledgerId` is assigned later by the journal flow, so ownership of that link depends on which context created the ledger. |
| `invoice` | 9 sites incl. transactional nested items | **BLOCKED** | Larger transactional surface; back-referenced from `receipt`; numbering still global. |
| `receipt` | 4 sites, transactional | **BLOCKED** | References `invoice` + `journalEntry`; its delete path removes journal rows. |
| `ledger` | 18 sites + auto-creation | **BLOCKED** | `SystemAccountManager` auto-creates rows; ownership depends on the caller's tenant argument. Query now fails closed without one, but the API is still `any`-typed and the surface is the largest. |
| `journalEntry` | 2 updates, 3 deletes, 1 accounting create | **BLOCKED** | Ordering with journal-line creation and cross-references from three child tables were not re-proved end to end this phase. |

---

## 5. Models converted

`prisma/migrations/20261017140000_simple_group_tenant_not_null/migration.sql`

| Model | Rows in backup | NULL | Unknown | Evidence |
|---|---|---|---|---|
| `task_executions` | 4 | 0 | 0 | 4 scoped sites; parent validated on create+update; nested photos pre-enforced |
| `payments` | 0 | 0 | 0 | 2 scoped sites; 3 parents validated |
| `vendors` | 0 | 0 | 0 | 5 scoped sites; `ledgerId` validated |

Fail-fast pre-flight (NULL count → `RAISE EXCEPTION`; unknown-tenant count → `RAISE EXCEPTION`), then three `SET NOT NULL`. Nothing backfilled or renumbered.

Database-level proof on the **real** clone:

```
REJECTED-23502: payments
REJECTED-23502: vendors
ERROR: null value in column "tenantId" of relation "task_executions" violates not-null constraint
vendors=1            (tenant-stamped insert succeeded)
task_executions=1    (tenant-stamped insert succeeded)
leaked rows: 0
```

### A conversion I attempted and reverted

I initially added `company_settings` and `bookings` to this batch; both are
sound on write paths. Running the suite showed they break
`tests/int/tenancy-backfill.test.ts`, which exercises the Phase 3B legacy
backfill by **creating NULL-tenant rows** and derives the legacy tenant *from*
`company_settings`. Converting them makes that fixture impossible to build.

Rather than delete or weaken that coverage, both were reverted to nullable this
phase. The backfill remains the safety net for genuinely legacy NULL rows on the
models that still permit them. This is recorded in the migration header so the
next phase does not re-attempt it blindly.

---

## 6. Models left nullable (9)

| Model | Precise blocker |
|---|---|
| `holding` | Parent of six relations; source of `task.tenantId` for the platform scheduler. |
| `task` | Scheduler copies `holding.tenantId`; ordering dependency on `holding`. |
| `booking` | Legacy-backfill fixture requires NULL-tenant rows to be creatable. |
| `companySettings` | Same backfill fixture; it is the backfill's anchor table. |
| `client` | `ledgerId` assigned later by the accounting journal flow. |
| `invoice` | Nine sites, transactional, back-referenced from `receipt`. |
| `receipt` | Transactional; delete path removes journal rows. |
| `ledger` | Eighteen sites plus auto-creation through an `any`-typed manager. |
| `journalEntry` | Journal-line creation ordering not re-proved this phase. |

---

## 7. Composite-key dependency matrix

**Status: prerequisites installed. No composite FOREIGN KEY exists.**

`prisma/migrations/20261017150000_composite_tenant_keys/migration.sql` adds
`UNIQUE (tenantId, id)` to nine tables.

**Why this is provably safe:** `id` is already the `PRIMARY KEY` of every one of
these tables, so no two rows can share an id. `UNIQUE (tenantId, id)` is
therefore strictly weaker than the existing primary key and cannot be violated by
any data, whatever the tenant values. It adds no write restriction. The
pre-flight still verifies the no-duplicates claim empirically rather than
assuming it.

Verified on the real clone — all nine: `uniq(tenantId,id)=true notNull=true`.

### Pairs whose BOTH sides are now `NOT NULL` — composite-FK eligible

| Child | Column | Parent |
|---|---|---|
| `payments` | `vendorId` | `vendors` |
| `ownership_contracts` | `vendorId` | `vendors` |
| `inspection_photos` | `inspectionId` | `inspections` |
| `task_execution_photos` | `executionId` | `task_executions` |
| `suggestion_photos` | `suggestionId` | `location_suggestions` |

### Pairs still blocked — 27 of 32

Every remaining parent (`holdings`, `clients`, `bookings`, `tasks`, `invoices`,
`ledgers`, `journal_entries`, `receipts`) still has a nullable `tenantId`. A
composite FK over a nullable parent column would permit a NULL match and so
would not enforce anything. Each is blocked on converting its parent first.

### What is NOT done

Prisma cannot express a multi-column relation without restructuring these
relations into compound keys, which is broad and explicitly out of scope for this
phase. **No composite foreign key has been installed or verified.** These unique
keys are the prerequisite only.

---

## 8. Migration preflight, integrity and rehearsal results

- `20261017140000_simple_group_tenant_not_null` — pre-flight aborts on NULL or unknown tenant; applied cleanly; 23502 rejection proven per table on the real clone.
- `20261017150000_composite_tenant_keys` — pre-flight aborts on any duplicate `(tenantId, id)` group; applied cleanly; all nine indexes verified present.
- `npm run rehearse:tenancy -- --dump hms_backup.dump` → **PASS**, 0 violations, business data unchanged.
- Rehearsal clone dropped; only `hms_test` remains.

---

## 9. Backup immutability and production isolation

`hms_backup.dump` SHA-256 `911B3C61CE48B37A70254A9325414B4D33521A63A539E97F7965E0E07E1133B6` — **identical to the Phase 3L reading** and unmodified in git. No production connection was made at any point. All schema verification used `hms_test` or a disposable clone restored from the backup. No records were deleted, reassigned or renumbered; the rehearsal's own "business data unchanged" check confirms this.

**Lint:** 182 problems (129 errors, 53 warnings) versus the Phase 3L baseline of 177 / 129 / 48. **Errors unchanged.** The warning increase is entirely from new code this phase; two pre-existing unused-import warnings (`requireActiveTenant` in `settings/route.ts`, `auth` in `invoices/[id]/route.ts`) were left alone as unrelated cleanup.

---

## 10. Remaining blockers

- **Nine models remain nullable** — per-model reasons in §6.
- **No composite foreign key exists.** Unique keys are installed; the FKs require Prisma compound-relation restructuring and are future work.
- **The Prisma singleton is still importable** anywhere in `src`. Classified and guarded, not prevented.
- **`SystemAccountManager` remains `any`-typed.** Its queries now fail closed without a tenant, but the signature is not narrowed.
- **Business numbers unchanged and out of scope** — global uniqueness remains. No tenant-local numbering was introduced.
- **No platform-admin role exists.** Tenant lifecycle is a service, not an HTTP route.
- **Legacy uploads unchanged.** Phase 3G's CDN/proxy cache purge, 12 missing referenced files, 33 orphaned database references, and ownership reconciliation for the 87 quarantined files remain open.
- **Test-container flakiness persists** — `timeout exceeded when trying to connect` under parallel load. Not a correctness issue, but it makes full-suite runs non-deterministic and should be addressed (larger pool, or serialising the heaviest integration file).

**Second-tenant onboarding remains BLOCKED.**