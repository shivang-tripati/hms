# Phase 3K — Remaining Tenant Ownership Closure

**Verdict: PASS WITH BLOCKERS.**

Verdict applies to the declared scope only. **Second-tenant onboarding remains BLOCKED.**

This phase closed a real, exploitable cross-tenant hole, converted a second five-model group to `tenantId NOT NULL`, and corrected a stale claim in the Phase 3J report. Nine of 23 tenant-owned models are now `NOT NULL`; fourteen remain nullable with a stated reason each.

---

## 1. Models audited and their status

### Converted this phase (PROVEN → `NOT NULL`)

| Model | Write paths enumerated | Status |
|---|---|---|
| `inspection` | `POST /api/inspections` | **PROVEN** |
| `maintenanceRecord` | `POST /api/maintenance` | **PROVEN** |
| `advertisement` | `POST /api/advertisements`, `PUT /api/advertisements/[id]`, `PUT /api/bookings/[id]` (ad re-point) | **PROVEN** |
| `ownershipContract` | `POST /api/contracts`, `PUT /api/contracts/[id]` | **PROVEN** |
| `locationSuggestion` | `POST /api/location-suggestions`, `POST /api/suggestions`, `PUT /api/location-suggestions/[id]`, `PUT /api/suggestions/[id]`, `PUT /api/suggestions/[id]/status`, `PUT /api/holdings` (in a transaction) | **PROVEN** |

Converted from the 19 audited models. The other 14 are listed in §4.

### Why these five qualified

Not because their data was clean — every one of the 23 had zero NULL rows. They qualified on **write-path proof**:

1. **Every create/update path is enumerated and goes through the scoped client.** A repository-wide scan for `create | createMany | createManyAndReturn | upsert | update | updateMany | updateManyAndReturn` across `src/` and `scripts/` found exactly three raw-Prisma write sites in the whole application: the documented `cron/cleanup` platform job, `maintenance-scheduler` (Phase 3J, stamps `holding.tenantId`), and `scripts/seed-test.ts` (stamps `tenantOrg.id`). None of them writes these five models.
2. **The delegate forces and protects `tenantId`.** `scopedData` overwrites `null` and throws on a conflicting non-null value, so ownership cannot be supplied or cleared through it.
3. **Parent references are ownership-validated** — see §2.
4. **No nested-create bypass.** `location_suggestions` creates `suggestion_photos`, already `NOT NULL` since 3J and stamped at both call sites. The other four create no nested children.
5. **No `tenantId: null` anywhere** in `src/` or `scripts/` except a `where` clause in the test seed script.

---

## 2. The vulnerability found and fixed

### Cross-tenant re-parent via `update`

Phase 3J enforced `TENANT_PARENT_REFS` on **create** only. `update`, `updateMany`, `updateManyAndReturn` and the update branch of `upsert` stamped `tenantId` but never re-checked a parent reference. Because a foreign key is validated by id alone, Tenant A could move its own record onto Tenant B's parent.

Proven against the live test database before fixing — Tenant A's scoped client, its own row, Tenant B's holding:

```
A.db.inspection.update({ where: { id: mine.id }, data: { holdingId: hB2.id } })
→ resolved; row persisted as  tenantId = A , holdingId = B
```

### Fix

Root cause, in `src/lib/tenancy/scoped-delegate.ts`: `assertParentRefs` now runs on `update`, `updateMany`, `updateManyAndReturn` and the `upsert` update branch, alongside the existing create-path checks. Both `tenantDb` and `tenantTx` already supply the resolver, so transactions resolve parents inside the transaction.

Property enforced: **a write cannot attach a tenant-owned record to a parent outside its tenant, on any write verb, in or out of a transaction.**

### Regression tests

`tests/int/write-path-isolation.test.ts`:
- `update` cannot re-parent an inspection onto another tenant's holding — asserts both the throw and that the stored row is unchanged.
- `updateMany` is checked too, not just `update`.

The Phase 3J static drift guard (`TENANT_PARENT_REFS` ↔ `TENANT_RELATIONS`) still passes and was not weakened.

---

## 3. Migration and preflight

`prisma/migrations/20261017120000_leaf_group_tenant_not_null/migration.sql`

Fail-fast pre-flight, repairs nothing: counts `tenantId IS NULL` across the five tables → `RAISE EXCEPTION`; counts `tenantId` values with no matching organization → `RAISE EXCEPTION`. Then five `SET NOT NULL`.

Verified on a disposable clone restored from `hms_backup.dump`:

```
advertisements|NO   inspections|NO   location_suggestions|NO
maintenance_records|NO   ownership_contracts|NO

table                 rows  null tenant
inspections               1        0
maintenance_records       0        0
advertisements            1        0
ownership_contracts       0        0
location_suggestions      1        0
```

Database-level rejection proven on the **real** clone for all five tables:

```
REJECTED-23502: inspections
REJECTED-23502: maintenance_records
REJECTED-23502: advertisements
REJECTED-23502: ownership_contracts
REJECTED-23502: location_suggestions
leaked rows: 0
```

**Honest caveat:** `maintenance_records` and `ownership_contracts` are empty in the current backup. For those two, the conversion is proven by write-path analysis, not by existing data. Stated rather than glossed over.

### Schema-driven source changes

Prisma now requires `tenantId` explicitly in create payloads, so four routes were updated. Two use nested-relation syntax and therefore need the **checked** input (`tenant: { connect }`, not a scalar `tenantId`):

- `src/app/api/advertisements/route.ts`, `src/app/api/contracts/route.ts` — scalar `tenantId: ctx.organizationId`
- `src/app/api/location-suggestions/route.ts`, `src/app/api/suggestions/route.ts` — `tenant: { connect: { id: ctx.organizationId } }`

`src/app/api/cron/cleanup/route.ts`: the `tenantId: { not: null }` guards on `advertisement` and `ownershipContract` were removed — dead once the columns are `NOT NULL`, and Prisma rejects that filter on a non-nullable column. The equivalent guards on `booking` and `holding` remain, because those are still nullable.

---

## 4. Models deliberately left nullable (14)

| Model | Precise reason |
|---|---|
| `holding` | Parent of most other models. Converting it before its children removes the reference point used to validate the other groups. Also the target of the invoice→holding and booking→holding chains. |
| `client` | Created in `/api/clients` with a client-supplied `ledgerId`; its AR ledger is auto-created later inside the accounting journal flow (`createInvoiceJournal` / `createReceiptJournal`), which runs in its own path. Needs the accounting chain proven end-to-end first. |
| `booking` | Parent of `advertisement`, `invoice`, `invoiceItem`, `task`. Same ordering constraint as `holding`. |
| `task` | Parent of `taskExecution`; also written by the platform cron path (`maintenance-scheduler`), which needs its own full-path proof. |
| `taskExecution` | Created nested under `task` in two routes and directly in a third; holds the `taskExecutionPhoto` children. Its own URL columns are the last reachable place a tenantless upload reference can exist (see §5). |
| `invoice` | Created both directly and nested-item inside a transaction in two routes; back-referenced from `receipt`. Numbering is still global (out of scope). |
| `invoiceItem` | Always created **nested** under `invoice`, so it bypasses the delegate entirely and relies on explicit per-row stamping plus route-level `invoiceRelations` validation. Needs the nested-create surface itself hardened first. |
| `receipt` | Created inside a transaction and back-referenced to `invoice` and `journalEntry`; the delete path also removes journal rows. |
| `ledger` | Auto-created by `SystemAccountManager` and by the client-AR-ledger flow inside journal helpers. Ownership of an auto-created row depends on which context created it. |
| `journalEntry` | Created in a transaction by the accounting helpers; back-referenced from `invoice`, `receipt`, `payment`. |
| `journalLine` | Always nested under `journalEntry`. Same nested-bypass caveat as `invoiceItem`; its `ledgerId` is validated at the route, not by the delegate. |
| `vendor` | Created in `/api/accounting/vendors`; referenced by `ownershipContract`, `payment` and `holding`. |
| `payment` | Created in a transaction; references `vendor` and two ledgers. |
| `companySettings` | Singleton per tenant with a unique constraint; PUT is an upsert-shaped update that explicitly deletes `tenantId` from the payload before merging. Needs its own path proof rather than the create-path proof applied here. |

None of these is blocked by unknown or ambiguous data — all have zero NULL and zero unknown tenant references. They are held back on **write-path proof**, which is the distinction this phase enforced.

---

## 5. Report / export reads

Phase 3J's report claimed "six read-only report/export routes still use raw Prisma without an assertion." **That claim was stale.** Verified against the actual source:

| Route | Auth | Raw Prisma | Nested-read enforcement |
|---|---|---|---|
| `reports/overview`, `clients`, `holdings`, `maintenance`, `tasks` | `requireActiveTenant` | none | `assertTenantOwnedTree` |
| `reports/gst` | `requireActiveTenant` | none | asserted |
| `export/pdf`, `export/excel` | `auth()` session check | none | n/a — they read no tenant data and return `400 No data to export` |

A repository-wide scan for raw Prisma **reads** across every tenant-owned model in every route returns exactly one hit: `cron/cleanup`, the documented platform job. **No fix was required, and nothing was suppressed.** The scan is unchanged and still reports `1 unscoped route; 0 unexpected`.

---

## 6. Test fixture corrected, not weakened

`tests/int/legacy-uploads.test.ts` proved that a URL reference with no tenant is never adopted as owned. It built that shape with a NULL-tenant `advertisement`, which the 3K migration makes impossible.

The property is still security-relevant and still reachable, so it was moved to `task_executions.frontViewUrl` — an inventory reference field on a model that remains nullable. The assertion is unchanged: `classification !== "proven-owned"` and `owningTenantId === undefined`. No assertion was removed.

---

## 7. Verification results

| Gate | Result |
|---|---|
| `npx tsc --noEmit` | clean |
| `npm test` | **314 passed / 26 files** (was 308/26) |
| `npm run build` | compiled successfully |
| `npx prisma validate` | valid |
| `npx prisma generate` | generated (v7.4.0) |
| Static guards (`tests/static`) | 3 files passed; route inventory `1 unscoped, 0 unexpected` |
| `npm run rehearse:tenancy -- --dump hms_backup.dump` | **PASS**, 0 violations on the real production clone, business data unchanged |
| `npm run db:verify -- verify` | `OK — no tenant integrity violations found`, all 64 relationship checks PASS |

**On `db:verify`:** it runs against the disposable `hms_test` database, whose contents depend on which suites last ran. Some suites deliberately create NULL-tenant and cross-tenant fixtures to prove the detectors fire, so a run immediately after them can report findings that are the test data, not drift. The authoritative integrity result is the rehearsal against the clone restored from `hms_backup.dump`: **0 violations**.

**Backup integrity:** `hms_backup.dump` SHA-256 `911B3C61CE48B37A70254A9325414B4D33521A63A539E97F7965E0E07E1133B6`, unmodified; `git status` reports no change to it. No production connection was made at any point. The rehearsal clone `hms_rehearsal` was dropped after verification; only `hms_test` remains.

**Lint:** 176 problems (129 errors, 47 warnings) across `src/app/api src/lib tests scripts` — **identical to the Phase 3J baseline**, so this phase introduced no new lint. Pre-existing debt was not mixed in.

---

## 8. Remaining blockers

- **Composite tenant foreign keys — not implemented.** Prerequisites: no parent table has `UNIQUE (tenantId, id)`; that must be added before a composite FK can reference it. Nullable tenant columns would only give partial enforcement, so most parents must be converted first. Safe candidates once that holds: `holding_photos`, `inspection_photos`, `task_execution_photos`, `suggestion_photos` (all four sides already `NOT NULL`). Broad restructuring is out of scope this phase.
- **Raw transaction-client access — still open.** `tenantTx(rawTx, ctx)` takes the raw Prisma client, so a caller can bypass it. Enforcement is compile-time and static, **not** impossible by construction. Phase 3K did not change this and does not claim otherwise.
- **Business numbers — unchanged and out of scope.** `invoiceNumber`, `receiptNumber`, `bookingNumber`, `contractNumber` and related columns remain globally unique. No approved product decision for tenant-local numbering.
- **Fourteen models remain nullable**, for the per-model reasons in §4.
- **Nested-create bypass.** `invoiceItem` and `journalLine` are written as nested children and so never reach the delegate; they depend on explicit per-row stamping plus route-level validation. Hardening the delegate to cover nested payloads is the natural next step.
- **Legacy uploads — unchanged.** Phase 3G's external CDN/proxy cache purge, 12 missing referenced files, 33 orphaned database references, and ownership reconciliation for the 87 quarantined files remain open operational blockers.
- **No platform-admin role exists.** Tenant lifecycle is a service, not an HTTP route.

**Second-tenant onboarding remains BLOCKED.**