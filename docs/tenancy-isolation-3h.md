# Tenant Isolation — Phase 3H (Nested Reads & Cross-Tenant Relationship Isolation)

**Verdict: PASS WITH BLOCKERS** — the most severe leak found so far is closed and
proven; composite FKs are deferred with evidence; nested-read coverage is
broadened but not complete.

**Second-tenant onboarding remains BLOCKED.**

Prerequisites: `3g`, `3f`, `3e` reports.

---

## 1. Files created / modified

**Created**

- `tests/int/nested-read-isolation.test.ts` (16 tests)
- `docs/tenancy-isolation-3h.md`

**Modified**

- `src/lib/reports.ts` — all 11 exports now REQUIRE a tenant-scoped client
- `src/lib/tenancy/nested.ts` — fake `assertCountsTenantOwned` replaced with a
  real, recomputing assertion
- `src/app/api/reports/{clients,overview,holdings,maintenance,tasks}/route.ts`
  — **authentication + tenant scope added**
- `src/app/api/{clients,bookings,tasks,holdings,contracts}/[id]/route.ts` —
  nested tree assertions added
- `tests/static/route-auth-map.test.ts` — four routes reclassified

No migration was added. No Prisma schema change. No backup file touched.

---

## 2. The critical finding

**Four report endpoints had NO authentication and NO tenant context, and returned
every tenant's data.**

| Route | Before | Data exposed |
|---|---|---|
| `GET /api/reports/clients` | no auth, raw `prisma` | clients, bookings, invoices |
| `GET /api/reports/overview` | no auth, raw `prisma` | invoice/booking/client/holding/task/maintenance aggregates |
| `GET /api/reports/holdings` | no auth, raw `prisma` | holding occupancy + summary |
| `GET /api/reports/maintenance` | no auth, raw `prisma` | maintenance records, upcoming tasks, monthly costs |

All 11 functions in `src/lib/reports.ts` used the module-level raw `prisma`.
`GET /api/reports/tasks` resolved a tenant but its three helpers still bypassed it.

**Why it survived three prior phases:** `tests/static/route-auth-map.test.ts`
classified them as `"none"` and listed them in `KNOWN_GAPS` — i.e. the static
guard recorded them as *known and accepted* rather than failing. The guard was
working as written; the classification was the defect.

**Fix:** every report function now takes `db: TenantScopedDb` as a **required**
first parameter with no default. An unscoped fallback would silently restore the
leak, so the compiler forces all five call sites to pass `tenantDb(ctx)`. Each
route is now wrapped with `withErrorHandling` + `requireActiveTenant` and asserts
the result tree.

The route map now expects `"wrapped:ANY"` for all five, and they were removed
from `KNOWN_GAPS`.

---

## 3. Nested-read inventory — actual counts

Built from the current repository, not carried over.

- **72** `route.ts` files; **69** touch tenant-owned models
- **63** import from `@/lib/tenancy/repository`
- **6** do not: `cron/cleanup` (platform, deliberate), `users` ×2 (identity),
  `master-data` ×6 (shared reference data — correct, `City`/`HoldingType`/
  `HsnCode` have no `tenantId`)
- Before this phase: **5** routes asserted a nested tree. Now **10**
  (financial 5 + clients/bookings/tasks/holdings/contracts `[id]` + the 5
  reports).

**Corrected in this phase:** the 5 report routes (unauthenticated → scoped) and
5 detail routes (`[id]` tree assertions).

**Still unasserted (deferred):** list routes returning nested relations —
`holdings`, `bookings`, `tasks`, `advertisements`, `contracts`, `clients`,
`inspections`, `maintenance`, `suggestions`, `location-suggestions`,
`accounting/{ledgers,vendors,payments,journal-entries}` and
`dashboard`, plus `invoices/[id]/annexure`.

These are *scoped roots with unscoped relations*, which is the same class of
risk the assertions now cover elsewhere. They are the top item in §8.

---

## 4. `_count`, aggregates, grouping, pagination

- **12 relation `_count` usages** exist, all counting tenant-owned relations.
- Prisma's `_count` is **not** filtered by the root `where`. Proven, not assumed:
  `tests/int/nested-read-isolation.test.ts` asserts the reported total equals a
  tenant-scoped recount.
- The previous `assertCountsTenantOwned()` was a **no-op** (`void counts; void ctx;`).
  It is **removed** and replaced by `assertRelationCountsTenantOwned()`, which
  recomputes each declared relation with a caller-supplied tenant-scoped count
  and throws `TenantScopeError` on any mismatch. It is a real assertion — a
  test proves it rejects a total of 9999.
- Aggregates: `invoice.aggregate`, `journalLine.aggregate` ×2,
  `maintenanceRecord.aggregate` — all now on the scoped client.
- Grouping: `task.groupBy` ×2 scoped; the three in `lib/reports.ts` are now
  scoped because the whole module takes the scoped client.
- Pagination: Prisma 7 has no `findManyAndCount`; routes pair `findMany` +
  `count`, and both are tenant-scoped. Proven by test.

Shared reference data (`city`, `holdingType`, `hsnCode`) has no `tenantId` by
design and is **not** counted or asserted — verified by a test that includes all
three and expects no rejection.

---

## 5. Composite constraints — added vs deferred

**Added: none.** **Deferred, with evidence.**

Read-only preflight against the disposable clone of the real backup:

| Relation | non-null FK | NULL child tenantId | **cross-tenant** | NULL FK |
|---|---|---|---|---|
| `invoice_items.invoiceId → invoices` | 1 | 0 | **0** | 0 |
| `task_executions.taskId → tasks` | 4 | 0 | **0** | 0 |
| `inspection_photos.inspectionId → inspections` | 3 | 0 | **0** | 0 |
| `suggestion_photos.suggestionId → location_suggestions` | 1 | 0 | **0** | 0 |
| `task_execution_photos.executionId → task_executions` | 10 | 0 | **0** | 0 |
| `receipts.invoiceId → invoices` | 0 | 0 | **0** | 0 |
| `payments.vendorId → vendors` | 0 | 0 | **0** | 0 |

**Data is clean — 0 cross-tenant references.** So this is not blocked by data.

Deferred because of three schema-level reasons:

1. **No parent has `UNIQUE (tenantId, id)`** — verified: **0** models carry it.
   A composite FK requires that key on the parent, so ~20 parent tables would
   each need a new unique index.
2. **Prisma cannot express it without restructuring relations.** It would need
   `fields: [tenantId, parentId] / references: [tenantId, id]`, which conflicts
   with the existing single-column relations on the same pair. That is a broad
   schema redesign, exactly what the brief says to defer rather than force.
3. **It would be partial protection anyway.** `tenantId` is still nullable on all
   23 models. Postgres `MATCH SIMPLE` treats a NULL child column as *satisfied*,
   so the constraint would not fire for NULL-tenant rows — and NULL-tenant rows
   are precisely the ones the integrity verifier flags.

Adding it now would create migration risk and a false sense of completeness
without full protection. **Deferred to a dedicated phase that starts with the
`NOT NULL` readiness gate.**

---

## 6. Transactions and helper boundaries

- `reports.ts` no longer imports `prisma` at all — the raw-client dependency is
  structurally removed from the module, not merely unused.
- Existing compile-time protection (`TenantScopedDb` is structurally distinct
  from a raw transaction client) and `tests/static/no-raw-transaction.test.ts`
  remain green.
- Verified by test: a `tenantTx` client inside `$transaction` cannot read another
  tenant's client.

No new static checks were added: no new bypass was demonstrated, and adding
broad heuristics would create false positives.

---

## 7. Tests and verification

| Check | Result |
|---|---|
| `npm test` | **284 passed / 24 files** (3G: 269 / 23) |
| `npx tsc --noEmit` | clean |
| `npx prisma validate` | valid |
| `npx prisma generate` | Prisma Client v7.4.0 |
| ESLint `src/app/api` + `src/lib` | **155 (123 errors, 32 warnings)** — **identical to the 3G baseline** |
| `npm run build` | compiled successfully |
| Route inventory | 1 unscoped route (`cron/cleanup`, approved), 0 unexpected |
| Tenancy integrity verifier | **0 violations** (23 tables, 34 relationships) |
| Disposable-clone rehearsal | **PASS** |
| Composite-FK preflight (read-only) | 0 cross-tenant, 0 NULL child tenants |
| Backup immutability | `hms_backup.dump` unmodified, 0 git changes |
| Production | **never contacted** |

New test file covers all 13 required behaviours: nested cross-tenant reads,
`_count` inference, aggregates, grouping, pagination totals, foreign relations,
missing ownership, transactional scope, shared reference data, same-tenant
nested reads, and the Phase 3F/3G upload and integrity suites continue to pass.

**Pre-existing vs regressions:** no regressions. As in Phase 3G, one full-suite
run failed with `timeout exceeded when trying to connect` — a transient
container connection timeout, also observed in 3G; the immediately following run
passed 24/24. Reported, not hidden.

---

## 8. Remaining gaps and blockers

1. **List routes still return unasserted nested relations** (~15 routes, §3).
   Scoped root, unscoped relations — same risk class. **Top blocker.**
2. **No composite tenant FKs** (§5). Cross-tenant references remain possible;
   only detected after the fact by the integrity verifier.
3. **`tenantId` still nullable on all 23 models.** A missed stamp yields an
   invisible row, not an error.
4. **Business-number uniqueness unresolved** — invoice/receipt/booking/payment/
   journal numbers remain globally unique.
5. **No active-tenant selection** — multi-membership users get
   `AmbiguousTenantMembershipError`.
6. **Phase 3G deployment items still outstanding** — external CDN purge and
   legacy-file reconciliation are not verifiable from this repository.
7. **`tenantTx` still receives the raw client** — prevented by types and a
   static guard, not by construction.
8. **No platform-admin role** — lifecycle management remains service-only.

**HMS is still not fully tenant-isolated.** Items 1–5 are onboarding blockers.

**Second-tenant onboarding remains BLOCKED** pending a separate end-to-end
tenancy-readiness review.