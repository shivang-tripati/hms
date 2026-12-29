# Phase 3J — staged `tenantId NOT NULL`, write-path closure, and relationship enforcement

Status: **complete for its declared scope.** Second-tenant onboarding remains **BLOCKED** — see "Not proved" below.

Scope of this phase: (a) close the last unscoped nested reads, (b) convert only the tenant-owned models whose data and write paths are actually proven, (c) enforce cross-tenant parent references on every create, (d) re-verify against the real backup.

---

## 1. Readiness matrix — all 23 tenant-owned models

Measured on a disposable clone restored from `hms_backup.dump` before the migration ran.

| Model | Table | NULL tenant | Unknown tenant | Converted |
|---|---|---|---|---|
| holdingPhoto | holding_photos | 0 | 0 | **YES** |
| taskExecutionPhoto | task_execution_photos | 0 | 0 | **YES** |
| inspectionPhoto | inspection_photos | 0 | 0 | **YES** |
| suggestionPhoto | suggestion_photos | 0 | 0 | **YES** |
| companySettings | company_settings | 0 | 0 | no |
| holding | holdings | 0 | 0 | no |
| ownershipContract | ownership_contracts | 0 | 0 | no |
| client | clients | 0 | 0 | no |
| booking | bookings | 0 | 0 | no |
| advertisement | advertisements | 0 | 0 | no |
| task | tasks | 0 | 0 | no |
| taskExecution | task_executions | 0 | 0 | no |
| inspection | inspections | 0 | 0 | no |
| maintenanceRecord | maintenance_records | 0 | 0 | no |
| invoice | invoices | 0 | 0 | no |
| invoiceItem | invoice_items | 0 | 0 | no |
| receipt | receipts | 0 | 0 | no |
| ledger | ledgers | 0 | 0 | no |
| journalEntry | journal_entries | 0 | 0 | no |
| journalLine | journal_lines | 0 | 0 | no |
| vendor | vendors | 0 | 0 | no |
| payment | payments | 0 | 0 | no |
| locationSuggestion | location_suggestions | 0 | 0 | no |

**Data was clean for all 23. Only 4 were converted.** Clean data is necessary but not sufficient: `NOT NULL` also requires that every write path can supply the value. The remaining 19 are held back until each one's create/update paths are individually proven, exactly as Phase 3I found for nested writes.

### Why these four

1. All four are **leaf** records written only from a tenant-scoped parent.
2. Every write site was fixed in Phase 3I; the scoped delegate stamps the root, and the Phase 3I guard fails if an unstamped nested photo write returns.
3. `tests/static/tenant-write-paths.test.ts` fails if an unstamped nested photo write, a platform-service create, a raw `prisma` write in a tenant route, or raw SQL in a route reappears.

---

## 2. The migration

`prisma/migrations/20261017090000_photo_group_tenant_not_null/migration.sql`

Fail-fast pre-flight (aborts, repairs nothing):

- counts `tenantId IS NULL` across the four tables → `RAISE EXCEPTION` if > 0
- counts `tenantId` values with no matching organization → `RAISE EXCEPTION` if > 0

Then four `ALTER TABLE ... SET NOT NULL`. Nothing is backfilled, nothing is renumbered, no existing id or business value is touched.

Verified by `tests/int/write-path-isolation.test.ts` against the live database, not just the schema annotation:

```
Raw query failed. Code: `23502`. Message: `null value in column "tenantId"
of relation "holding_photos" violates not-null constraint`
```

The same insert succeeds when a tenant is supplied, and the stored `tenantId` is the active tenant.

---

## 3. Real bug found and fixed: cross-tenant parent attach on create

**This was a live data-integrity hole, not a theoretical one.**

The scoped delegate forced the root `tenantId` on every write but never checked that a referenced parent belonged to the same tenant. Because a foreign key is validated by id alone, this produced a row owned by Tenant A hanging off a parent owned by Tenant B.

Proven before fixing — Tenant A's scoped client, Tenant B's holding:

```json
{ "holdingId": "cmvbujynl000f38vt8melv5ob",   // Tenant B
  "tenantId":  "cmvbup3du0000dsvtebduu73b",   // Tenant A
  "id":        "cmvbujynv000g38vtz1jgugzm" }
```

The database accepted it. Two affected routes, both passing a raw request body straight into `create`:

- `src/app/api/inspections/route.ts` — `scoped.inspection.create({ data: body })`
- `src/app/api/maintenance/route.ts` — `scoped.maintenanceRecord.create({ data: body })`

### Fix

Root cause, not the two symptom sites. `TENANT_PARENT_REFS` in `src/lib/tenancy/models.ts` enumerates every tenant-owned parent reference (34 pairs, matching the integrity checker). `tenantScopedDelegate` now resolves each top-level scalar parent id through the tenant-scoped client before `create`, `createMany`, `createManyAndReturn` and the create branch of `upsert`, and throws `TenantScopeError` when the parent is not in the tenant. Both `tenantDb` and `tenantTx` supply the resolver; the transaction variant resolves inside the transaction, so a parent created earlier in the same transaction is visible.

Nested `create` payloads are deliberately not checked — the parent row does not exist yet, so there is nothing to resolve; the parent's own create is what gets checked.

### Guard

`tests/static/tenant-write-paths.test.ts` now fails if any relation checked by `scripts/tenancy-integrity.ts` is missing from `TENANT_PARENT_REFS`. Dropping an entry silently re-opens that column, so the two lists cannot drift apart.

### Test fixtures that were themselves doing the bug

Enforcement surfaced four fixtures that had been relying on the leak — each looked up a parent globally with raw `prisma` and attached it to a private tenant's row. All now resolve within their own tenant:

- `cashLedgerId(prisma)` → scoped client (8 call sites across 5 files)
- `accounting.test.ts` — liability ledger created via `prisma.ledger.create` → `T.db`
- `nested-and-transactions.test.ts` — receipt pointed at the seeded global cash ledger → this tenant's own ledger
- `slice4-relations.test.ts` — vendor's payable ledger found globally → found/created within tenant B

---

## 4. Also fixed in this phase

- `src/lib/services/maintenance-scheduler.ts` — the platform cron created tasks with a NULL tenant. It now stamps `holding.tenantId` from the authoritative holding.
- Nested reads: an unasserted-read scan over `include` / `select` / `count` / `aggregate` / `groupBy` went from **34 routes to 0**. Every tenant-facing read either asserts its tree or resolves through a tenant-scoped root.

---

## 5. Verification

| Gate | Result |
|---|---|
| `npx tsc --noEmit` | clean |
| `npm test` | **308 passed / 26 files** |
| `npm run build` | compiled successfully |
| `npm run rehearse:tenancy -- --dump hms_backup.dump` | **PASS**, 0 violations on the real production clone, business data unchanged |
| `npm run db:verify -- verify` | see note below |
| Route scope inventory | 1 unscoped route, 0 unexpected (the documented `cron/cleanup` platform job) |
| Backup immutability | unchanged |

**On `db:verify`:** run against the disposable `hms_test` database it reports findings — `CROSS_TENANT_FK`, `NULL_TENANT_ID`, `NON_TENANT_OWNER`. These are deliberate fixtures: `tests/int/legacy-uploads.test.ts` exists specifically to prove that a reference with no tenant is never adopted by one, so it creates exactly those shapes. The authoritative check is the rehearsal against the real backup clone, which reports **0 violations**. Do not read the `hms_test` findings as production data.

Two runs during this phase died on the known flaky-container symptom (`ERR_IPC_CHANNEL_CLOSED` in a vitest worker) rather than a test failure; both were rerun to completion and passed.

ESLint: 176 problems (129 errors, 47 warnings) across `src/app/api src/lib tests scripts`. The files changed in this phase contribute one pre-existing warning — `NESTED_WRITE_RE` in `tests/static/tenant-write-paths.test.ts` is dead code from Phase 3I, left untouched to avoid unrelated churn.

---

## 6. Not proved — carries forward

- **19 tenant-owned models still have a nullable `tenantId`.** Converting them requires proving each one's create/update paths, not just clean data.
- **Composite tenant foreign keys are still not in place.** No parent has `UNIQUE (tenantId, id)`, Prisma relation restructuring is broad, and nullable tenant columns would only give partial enforcement. The Phase 3J fix is application-level, matching the existing `assertTenantReferences` approach.
- **`tenantTx(rawTx, ctx)` still receives the raw Prisma client.** Callers can bypass it. The restriction is compile-time and static, not impossible by construction.
- **Business numbers remain globally unique.** No approved tenant-local decision; 19+ models would need to be `NOT NULL` first.
- **`GET` routes using raw `prisma` with no assertion.** 6 read-only routes (reports/exports) still do; they emit no tenant-owned data but are not proven scoped.
- **Platform admin.** No admin role exists; tenant lifecycle is a service, not an HTTP route.
- **Legacy uploads.** External CDN / proxy cache purge, 12 missing referenced files, 33 orphaned DB references, and ownership evidence for 87 quarantined files are all still open.

**Second-tenant onboarding remains BLOCKED.**