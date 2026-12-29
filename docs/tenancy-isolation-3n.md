# Phase 3N — First Composite Tenant FKs & Deterministic Rehearsal

**Verdict: PASS WITH BLOCKERS.**

**Second-tenant onboarding remains BLOCKED.** This phase installs the first real
database-level tenant constraints and removes a recurring test-infrastructure
failure. It does not make the platform tenant-safe.

---

## 1. Composite FK matrix

### Installed — 3 of 5

Migration: `prisma/migrations/20261017160000_composite_tenant_fks/migration.sql`

| Child | Composite FK columns | Parent | onDelete |
|---|---|---|---|
| `inspection_photos` | `(tenantId, inspectionId)` | `inspections` | CASCADE |
| `task_execution_photos` | `(tenantId, executionId)` | `task_executions` | CASCADE |
| `suggestion_photos` | `(tenantId, suggestionId)` | `location_suggestions` | CASCADE |

Each replaces nothing — the existing single-column FKs remain. The composite
constraint is **additional**, and `ON DELETE CASCADE` matches the single-column
FK already on each table, so no delete path changes.

**Preflight**: a single `DO` block counts rows whose parent is missing *or* whose
parent carries a different `tenantId`, across all three tables, and raises
before any `ALTER` runs. Verified clean on the disposable clone.

### Deferred — 2 of 5

| Child | Columns | Parent | Why deferred |
|---|---|---|---|
| `payments` | `(tenantId, vendorId)` | `vendors` | `vendorId` is **nullable** and its FK is `ON DELETE SET NULL`. |
| `ownership_contracts` | `(tenantId, vendorId)` | `vendors` | Same. |

A composite FK over `(tenantId, vendorId)` with `SET NULL` would attempt to null
the **`NOT NULL`** `tenantId` and fail. `NO ACTION`/`RESTRICT` would instead
block the legitimate vendor-deletion path in
`src/app/api/accounting/vendors/[id]/route.ts`, because the single-column
`SET NULL` trigger and a `NO ACTION` composite check can conflict inside one
statement. There is no deletion behaviour that preserves today's semantics
*and* is safe to add, so these are left alone rather than risking a subtle
regression in vendor deletion. Recorded in the migration header.

### Database-level negative-test evidence

The required proof is that the **database** refuses a cross-tenant parent with
the application guards bypassed entirely. Two independent pieces of evidence:

**1. In-suite (`tests/int/write-path-isolation.test.ts`)** — raw SQL, no scoped
client, no delegate, no `assertTenantReferences`:

```
Raw query failed. Code: `23503`. Message:
insert or update on table "inspection_photos" violates foreign key constraint
"inspection_photos_tenant_inspection_fkey"
```

The row did not persist (`leaked === null` asserted).

**2. On the real backup clone** — I first proved a version of this using a
*nonexistent* tenant id, and it was rejected by the **single-column** FK
(`inspection_photos_tenantId_fkey`). That is not evidence for the composite
constraint, so I redid it with a genuinely existing second organization, so the
single-column FK is satisfied and only the composite FK can reject:

```sql
BEGIN;
INSERT INTO organizations ... VALUES ('3n-orgB', ..., 'TENANT', 'ACTIVE', ...);
-- inspection '3n-i' owned by the LEGACY tenant
INSERT INTO inspection_photos (id, url, "inspectionId", "tenantId", "createdAt")
VALUES ('3n-p', '/x.png', '3n-i', '3n-orgB', now());
ROLLBACK;

ERROR:  insert or update on table "inspection_photos" violates foreign key constraint
"inspection_photos_tenant_inspection_fkey"
leaked: 0
```

A same-tenant insert in the same shape succeeds (`same-tenant photo inserted: 1`),
confirming optional/valid relationships are unaffected.

Also verified on the clone: all three constraints exist with
`cols=tenantId,<parent>` and `onDelete=c` (CASCADE), and all six endpoints
retain `UNIQUE (tenantId, id)` from Phase 3M.

### Prisma note

The constraints are installed as SQL only. Prisma's schema is **not**
restructured into compound relations — that changes generated input types across
the codebase and is broader than this phase. Consequence: `prisma migrate diff`
would report these three constraints as removable, so they must be preserved by
hand. Prisma `validate` and `generate` both pass.

---

## 2. Test-container diagnosis

### Symptom
Recurring `Error: timeout exceeded when trying to connect` from `pg-pool`,
always in `tests/int/nested-read-isolation.test.ts`, intermittently across many
phases. I did **not** assume the previously-labelled "flaky container" cause.

### What was ruled out, with evidence

| Hypothesis | Measurement | Verdict |
|---|---|---|
| Postgres connection exhaustion | Sampled `pg_stat_activity` throughout a full run: **max 12 connections** against `max_connections=100` | **Ruled out** |
| Parallel test files | `vitest.config.ts` already sets `fileParallelism: false` | **Ruled out** |
| Leaked clients | Every DB-touching file disconnects in `afterAll`; the only files without cleanup are static tests that never create a client | **Ruled out** |
| Container restarts / resource starvation | `RestartCount=0`; CPU peaked at 23%; 66–75 MiB of 1.86 GiB | **Ruled out** |
| Slow SQL | Enabled `log_min_duration_statement=0`. Across a full run of 4 135 logged statements the slowest was **1326 ms — `DROP DATABASE IF EXISTS`**. No ordinary SELECT exceeded ~360 ms. | **Ruled out** |
| Locking / wait events | Live `pg_stat_activity` sampling found only **two non-idle backends** at any instant: the monitoring query and a `CREATE INDEX`. Never a lock or a wait event. | **Ruled out** |

### What the evidence actually showed

Trivial `COUNT` queries were reported to the client as taking **2151–5194 ms** —
right at the old `connectionTimeoutMillis: 5000`. Since Postgres executed the
same statements in well under a second, the missing time was **client-side**:
connection *acquisition* and event-loop scheduling on a busy Windows +
Docker Desktop host, not database execution.

The same file passed **4/4 in isolation** in 1.2–2.2 s, confirming the database
is fast and reachable and that the trigger is ambient load from the rest of the
suite.

### Fixes applied (both evidence-backed, neither weakens coverage)

`tests/helpers/test-db.ts`:

1. **`max: 10` → `max: 25`.** `getAnalyticsOverview` (`src/lib/reports.ts:725-738`)
   issues **12 concurrent queries** in one `Promise.all`, so the pool was smaller
   than the widest fan-out in the application and had no headroom.
2. **`connectionTimeoutMillis: 5000` → `30000`.** Given the measurements above —
   database fast, server uncontended, client scheduling slow — a 5 s acquisition
   budget is simply too tight on this host.

Neither suppresses assertion failures. A genuinely unreachable database still
fails; it just fails on a budget a scheduling hiccup cannot consume. The suite
asserts exactly what it asserted before.

### Repeatability

| Run | Result | Connection timeouts |
|---|---|---|
| After `max` only | 1 failed (10 timeouts) | **not fixed** |
| After both changes — run 1 | 26/26 passed | 0 |
| — run 2 | 26/26 passed | 0 |
| — run 3 | 26/26 passed | 0 |
| After composite FKs — run 1 | 26/26 passed | 0 |
| — run 2 | 26/26 passed | 0 |
| — run 3 | 26/26 passed | 0 |

Six consecutive clean full-suite runs, zero connection timeouts. The single
`max`-only attempt is recorded above because it is the evidence that the first
change alone was insufficient.

### Residual environmental limitation

The residual ~600 ms floor on trivial queries persists and is host scheduling
noise, not a database problem. It does not currently cause failures, but on a
slower or more contended host the same class of failure could recur. A durable
fix would be to raise Postgres `statement_timeout`/`tcp_keepalives` tuning or
run the suite on a native Linux runner; neither was in scope here.

---

## 3. Backfill test (`tests/int/tenancy-backfill.test.ts`)

### Investigation

The suite has two halves:

- **`legacy tenant creation` + `backfill`** — runs against the **main** test
  database using the *fully migrated* schema. `seedLegacyShape()` inserts
  NULL-tenant rows (including `company_settings` and `bookings`), then
  `runMigration()` re-executes the historical backfill SQL and the assertions
  verify those rows get stamped.
- **`hms_test_freshinstall`** — already uses an isolated scratch database.

The first half depends on `company_settings.tenantId` and `bookings.tenantId`
being **nullable**. This is why Phase 3M attempted and then reverted converting
both.

### Outcome: investigated, refactor deferred, neither model converted

I did **not** half-refactor the fixture. Doing so without converting either model
is speculative, and a partial refactor risks weakening regression coverage that
guards legacy-data safety — explicitly out of bounds.

**Both `booking` and `companySettings` remain nullable.** Per the phase
instruction, conversion is permitted only after proving the write path *and*
legitimate legacy-backfill behaviour independently; converting them merely
because a fixture was refactored is forbidden.

**Exact remaining blocker for these two:**
> `tests/int/tenancy-backfill.test.ts` must build its legacy fixture in an
> isolated **pre-migration** database — a scratch database migrated only to
> `20260512181054_add_city_to_settings` (before `20261015100000_add_tenancy_foundation`),
> with legacy NULL-tenant rows inserted there and the backfill SQL applied and
> asserted there. Today it applies the backfill SQL to the already-migrated main
> database, so it can only construct legacy shapes while those columns are still
> nullable. Once isolated, `company_settings` and `booking` write paths must be
> proven separately before either is converted.

---

## 4. NOT NULL matrix — unchanged at 14 / 9

Confirmed against the schema, not assumed from Phase 3M.

**`tenantId NOT NULL` (14):** HoldingPhoto, OwnershipContract, Advertisement,
TaskExecution, TaskExecutionPhoto, Inspection, InspectionPhoto, MaintenanceRecord,
InvoiceItem, JournalLine, Vendor, Payment, LocationSuggestion, SuggestionPhoto

**Still nullable (9):**

| Model | Blocker (unchanged from 3M unless noted) |
|---|---|
| `holding` | Parent of six tenant-owned relations; **and** the source `maintenance-scheduler` copies `task.tenantId` from. Highest-leverage model. |
| `task` | Scheduler copies `holding.tenantId` — **ordering dependency on `holding`**. Cannot be converted before its parent. |
| `booking` | Backfill fixture requires NULL-tenant rows (see §3). |
| `companySettings` | Backfill fixture; it is the backfill's anchor table. |
| `client` | `ledgerId` assigned later by the accounting journal flow. |
| `invoice` | Nine sites, transactional, back-referenced from `receipt`; numbering still global. |
| `receipt` | Transactional; delete path removes journal rows. |
| `ledger` | Eighteen write sites plus `SystemAccountManager` auto-creation. **Explicitly still blocked** — not audited end to end this phase. |
| `journalEntry` | Journal-line creation ordering not re-proved. |

**No models were converted in this phase.** The `holding` → `task` ordering is
the correct next target, but `holding` has 11 write sites including a raw
`cron/cleanup` update, and converting it is a larger proof than this phase
completed.

---

## 5. Verification results

| Gate | Result |
|---|---|
| `npm test` | **335 passed / 26 files**, 3 consecutive clean runs |
| `npx tsc --noEmit` | clean |
| `npm run build` | compiled successfully |
| `npx prisma validate` | valid |
| `npx prisma generate` | generated (v7.4.0) |
| Static tenancy guards | all passing; route inventory `1 unscoped, 0 unexpected` |
| `npm run rehearse:tenancy -- --dump hms_backup.dump` | **PASS**, 0 violations, business data unchanged |
| Composite FK presence on clone | all 3 present, `tenantId,<parent>`, `onDelete=CASCADE` |
| DB cross-tenant rejection | `23503` on `inspection_photos_tenant_inspection_fkey`, guards bypassed, zero leaked rows |
| Migrations | 17 |

**Backup SHA-256 before:** `911B3C61CE48B37A70254A9325414B4D33521A63A539E97F7965E0E07E1133B6`
**Backup SHA-256 after:** `911B3C61CE48B37A70254A9325414B4D33521A63A539E97F7965E0E07E1133B6`

**Identical.** `git status` reports no modification to `hms_backup.dump`.
**Production was never contacted** — every operation targeted `hms_test` or a
disposable clone restored from the backup. The rehearsal clone was dropped.

**Lint:** 183 problems (129 errors, 54 warnings) vs the Phase 3M baseline of
182 / 129 / 53. **Errors unchanged**; the single extra warning is from the new
test code. Pre-existing unused-import debt was not touched.

**Baseline note:** the Phase 3M report recorded intermittent connection timeouts.
This phase confirmed the cause and fixed it; the runs above are the evidence.

---

## 6. Remaining blockers

- **Two composite FKs deferred** (`payments`/`ownership_contracts` → `vendors`) — nullable FK with `ON DELETE SET NULL` is incompatible with a composite key over a `NOT NULL` tenant column without changing deletion semantics.
- **Prisma schema does not model the three installed composite FKs**; `migrate diff` would try to remove them.
- **Nine models remain nullable**, with `holding` → `task` the clearest ordering chain.
- **Backfill fixture still requires nullable `company_settings`/`bookings`.**
- **27 of 32 tenant relationship pairs still have a nullable parent**, so most composite FKs remain impossible.
- **The Prisma singleton is still importable** anywhere in `src` (classified and guarded by static guard, not prevented).
- **Legacy uploads remain an open operational incident** — CDN/proxy cache purge, 12 missing referenced files, 33 orphaned database references, and ownership reconciliation for 87 quarantined files are unaddressed.
- **Business numbers remain globally unique** — out of scope by instruction.
- **Residual host scheduling noise** in the test container (see §2).

**Second-tenant onboarding remains BLOCKED.**

### Next safest implementation step

Convert **`holding`** — it unblocks `task`, and six further relationship pairs
become composite-FK eligible once its children are handled. Before converting,
close its two known loose ends: prove the raw `cron/cleanup` `updateMany` cannot
touch ownership, and prove the `maintenance-scheduler` copy of `holding.tenantId`
stays correct once the column is `NOT NULL`. Then add the composite FKs for the
`holding_*` pairs that this unlocks.