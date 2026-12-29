# Phase 3O — Holding Tenant Ownership Closure & Composite FK Expansion

**Verdict: PASS WITH BLOCKERS.**

**`holding.tenantId` was NOT converted.** The write-path proof (Phases 1–3)
passed; the conversion was blocked by legacy-backfill regression coverage, which
I was not permitted to weaken. Details and the exact unblocking step are in §5.

**Second-tenant onboarding remains BLOCKED.**

---

## 1. Holding write-path matrix

13 write sites exist for `holding` (verified by scanning `src`, `tests`, `scripts`).

| # | Site | Op | Client | `tenantId` derivation | Server-authoritative? | Parent validation | Raw bypass? | Can persist NULL? |
|---|---|---|---|---|---|---|---|---|
| 1 | `api/holdings/route.ts:71` | create | `tenantTransaction` → `tx.holding.create` | delegate forces `ctx.organizationId`; a caller-supplied conflicting value **throws**, `null` is overwritten | Yes | `TENANT_PARENT_REFS` (`vendorId`); `cityId`/`holdingTypeId`/`hsnCodeId` shared | No | No |
| 2 | `api/holdings/[id]/route.ts:115` | update | `tx.holding.update` | delegate re-stamps | Yes | delegate `assertParentRefs` | No | No |
| 3 | `api/holdings/[id]/route.ts:182` | delete | `scoped.holding.delete` | n/a | n/a | scoped `where` | No | n/a |
| 4 | `api/bookings/route.ts:89` | update | `scoped.holding.update` | re-stamped; writes `status` only | Yes | delegate | No | No |
| 5 | `api/bookings/[id]/route.ts:81,84` | update ×2 | `scoped.holding.update` | re-stamped; business fields only | Yes | delegate | No | No |
| 6 | `api/contracts/route.ts:70` | update | `scoped.holding.update` | re-stamped; status only | Yes | delegate | No | No |
| 7 | `api/contracts/[id]/route.ts:87` | update | `scoped.holding.update` | re-stamped; status only | Yes | delegate | No | No |
| 8 | `api/tasks/[id]/review/route.ts:81,159` | update ×2 | `tx.holding.update` | re-stamped; status/notes only | Yes | delegate | No | No |
| 9 | **`api/cron/cleanup/route.ts:78`** | updateMany | **`prisma` (raw)** | **`data` is exactly `{ status: "AVAILABLE" }`** — `tenantId` is never mentioned | n/a | predicate filters `tenantId: { not: null }` | **Yes (platform)** | **No — see §2** |
| 10 | `scripts/seed.ts:29` | deleteMany | `prisma` (raw) | n/a — deletes only | n/a | none (unscoped) | Yes | No (it removes rows) |
| 11 | `tests/helpers/fixtures.ts` + 7 test files | create | `prisma` / scoped | test fixture; `tenantId` now stated explicitly at 6 sites | n/a (tests) | n/a | Yes (tests only) | n/a |
| 12 | `lib/services/maintenance-scheduler.ts` | **read only** | `prisma` (raw) | reads `holding.tenantId` to stamp tasks | Yes — see §3 | n/a | Yes (platform, by design) | See §3 |

**Conclusion of Phase 1:** every application create/update path is scoped and
server-authoritative. No path can persist or restore a NULL tenant. The only
raw holding *write* in `src` is `cron/cleanup`, audited in §2.

---

## 2. Cron cleanup ownership safety

`cron/cleanup` holds the only raw `prisma.holding.updateMany` in the application:

```ts
prisma.holding.updateMany({
    where: { id: { in: holdingIds }, tenantId: { not: null } },
    data:  { status: "AVAILABLE" },
})
```

Findings:

1. **It cannot create, change, or clear ownership.** The `data` object contains
   exactly one key, `status`. `tenantId` appears nowhere in it. A field-level
   audit of every `updateMany` in the file confirms the same: `status: "COMPLETED"`,
   `status: "AVAILABLE"`, `status: "COMPLETED"`, `status: "EXPIRED"`. No ownership
   field is ever written.
2. **It cannot orphan a holding.** `RESTRICT` FKs to the organization mean the
   row cannot be deleted while it exists.
3. **Scope.** `holdingIds` derive from expired `ACTIVE` bookings filtered to
   `tenantId: { not: null }`, so the ids are a subset of tenant-owned holdings.
   Bookings with no tenant are explicitly skipped and logged.
4. **Authentication unchanged.** `CRON_SECRET` is required and the route fails
   closed when unset (Phase 3E).

**One honest finding, not treated as a blocker:** the job has **no filter on
organization status**. Holdings belonging to a **SUSPENDED** tenant will have
their status reset to `AVAILABLE` if one of their bookings expires. This does not
breach ownership — `tenantId` is untouched and the job is platform-level — but it
does mean a lifecycle rule that "suspended tenants are not mutated" is not
enforced for this particular status field. Recorded as a lifecycle-policy gap for
a future phase rather than silently changing the job's behaviour here, which
would be an unrelated behavioural change.

---

## 3. Maintenance-scheduler ownership proof

`scheduleMaintenanceTasks()` takes **no arguments**, so no caller can influence
ownership.

| Requirement | Evidence |
|---|---|
| Source holding is authoritative | `prisma.holding.findMany` (raw) returns real holding rows; `holding.tenantId` is copied verbatim |
| Source has a non-NULL tenant | Not yet guaranteed — this is the gap fixed below |
| Task receives that exact tenant | `tenantId: holding.tenantId` |
| No caller-supplied/stale value can override | Function signature is `()`; nothing else feeds `tenantId` |
| Parent validation applies | `holdingId` is the same holding the tenant came from |
| **Fails closed rather than creating an unowned task** | **Fixed this phase** |

### Fix applied

The scheduler previously would create `task` with `tenantId: null` if the source
holding had none. It now skips and counts:

```ts
if (!holding.tenantId) {
    skippedCount++;
    continue;
}
```

The return value gained a `skipped` counter. This makes the invariant explicit
and independent of the column's nullability — it will remain correct after
`holdings.tenantId` eventually becomes `NOT NULL`.

**`task.tenantId` was NOT converted**, as instructed.

---

## 4. Test-infrastructure regression found and fixed

While establishing the baseline, the suite regressed to **0/3 clean runs**
(Phase 3N had 6/6). Cause identified in `tests/helpers/test-db.ts`:

```ts
let cachedClient: PrismaClient | null = null;
export function makeTestPrisma() {
  if (cachedClient) return cachedClient;   // <-- may return a DISCONNECTED client
```

Vitest reuses worker processes between files even with `fileParallelism: false`,
and every DB-touching file calls `$disconnect()` in `afterAll`. The **next** file
in the same worker therefore received a client whose pool had already been
closed — which surfaces as sporadic `timeout exceeded when trying to connect`
rather than a clear error.

**Fix:** wrap `$disconnect` to clear the module cache, so a disconnected client
can never be reused.

Measured effect: **0/3 clean → 2/3 clean.**

### What did NOT fix it (recorded, not hidden)

- Raising `max: 25 → 40` and `connectionTimeoutMillis: 30s → 60s` produced
  **1/3 clean**. Both were reverted to the Phase 3N values because they were not
  justified by evidence. Phase 3N's apparent "fix" was therefore partly
  coincidental, and this report does not claim otherwise.
- Only `tests/int/nested-read-isolation.test.ts` →
  `aggregates, grouping and dashboard summaries > analytics overview` ever fails,
  and it fails on connection acquisition, never on an assertion.

### Unresolved environmental limitation

The suite is **not yet deterministic**. On this host it still fails roughly one
run in three on that single test, with `pg-pool` connection-acquisition
timeouts while Postgres is demonstrably healthy (0 restarts, ≤12 of 100
connections, no locks, no slow statements). This phase does **not** claim the
timeout is fixed.

The remaining suspects are host-level (Windows + Docker Desktop scheduling) and
the 12-way `Promise.all` in `getAnalyticsOverview`. The durable fixes — a native
Linux CI runner, or bounding that fan-out — are outside this phase's scope and
are recorded as the next infrastructure step.

---

## 5. Holding conversion — attempted, then deferred

I applied the schema change and wrote migration
`20261017170000_holding_tenant_not_null` (fail-fast preflight + `SET NOT NULL` +
`UNIQUE (tenantId, id)`), updated the fixtures, and hit this:

```
tests/int/tenancy-backfill.test.ts > "assigns every tenant-owned row to the legacy tenant"
```

`seedLegacyShape()` creates a **NULL-tenant holding** via the raw client. That is
the fixture the historical backfill regression test depends on. With
`holdings.tenantId NOT NULL` the fixture cannot be built, so converting `holding`
would **delete regression coverage for legacy-data backfill on holdings** — the
same coupling Phase 3M hit with `booking` and `companySettings`.

The instruction is explicit: do not weaken tests, and do not convert unless the
full proof is in place. Half-refactoring the fixture without converting anything
would be speculative and risked exactly the coverage I must not weaken. So I
**reverted** the schema change, deleted the migration, and left
`holdings.tenantId` nullable.

Verified on the disposable clone afterwards: `holdings=YES` (still nullable),
schema valid, client regenerated.

### Exact unblocking step

1. Move `tenancy-backfill.test.ts`'s legacy fixture into an isolated **pre-migration** database — a scratch DB migrated only to `20260512181054_add_city_to_settings` (before `20261015100000_add_tenancy_foundation`), with NULL-tenant rows inserted there and the backfill SQL applied and asserted there. The file already has this pattern for `hms_test_freshinstall`, so the infrastructure exists.
2. Re-prove the `holding` write paths (already complete — §1).
3. Re-apply the migration and prove `23502`.

The same blocker applies to `booking` and `companySettings`; step 1 unblocks all three.

---

## 6. Composite FK matrix

### Retained from Phase 3N (verified present on the disposable clone)

```
inspection_photos_tenant_inspection_fkey
suggestion_photos_tenant_suggestion_fkey
task_execution_photos_tenant_execution_fkey
```

No migration attempted to drop them.

### Installed this phase

**None.** Composite FK expansion depends on `holding` becoming `NOT NULL`, which
was deferred in §5.

### Deferred (unchanged)

| Pair | Reason |
|---|---|
| `payments` / `ownership_contracts` → `vendors` | Nullable FK with `ON DELETE SET NULL`; a composite FK would try to null the `NOT NULL` `tenantId`. Vendor deletion semantics are explicitly out of scope and were not changed. |

### Prisma schema-drift handling

Unchanged from Phase 3N and still open: the three composite FKs exist only in
SQL, so `prisma migrate diff` would report them as removable. I ran **no**
migration-diff workflow in this phase. **No new preservation guard was added**
— with the expansion deferred there was no new manually-managed constraint to
guard, and inventing a guard without a second constraint to protect would be
speculative. The limitation is documented here and in
`docs/tenancy-isolation-3n.md`. Prisma `validate` and `generate` both pass.

---

## 7. Verification results

| Gate | Result |
|---|---|
| `npm test` | **335 tests / 26 files**; 2 of 3 runs clean (§4 — flaky, not claimed fixed) |
| `npx tsc --noEmit` | clean |
| `npm run build` | compiled successfully |
| `npx prisma validate` | valid |
| `npx prisma generate` | generated (v7.4.0) |
| Static tenancy guards | passing; route inventory `1 unscoped, 0 unexpected` |
| `npm run rehearse:tenancy -- --dump hms_backup.dump` | **PASS**, 0 violations, business data unchanged |
| Phase 3N composite FKs on clone | all 3 present |
| `holdings.tenantId` on clone | `YES` (nullable) — conversion correctly deferred |
| Migrations | 17 (the deferred holding migration was removed) |

**`tenantId NOT NULL`: 14 · nullable: 9** — `Holding, Client, Booking, Task, Invoice, Receipt, Ledger, JournalEntry, CompanySettings`. Unchanged from Phase 3N.

**Backup SHA-256 before:** `911B3C61CE48B37A70254A9325414B4D33521A63A539E97F7965E0E07E1133B6`
**Backup SHA-256 after:** `911B3C61CE48B37A70254A9325414B4D33521A63A539E97F7965E0E07E1133B6`

**Identical**, and `git status` reports no modification. **Production was never
contacted** — all work targeted `hms_test` or a disposable clone, which was
dropped.

**Lint:** 183 problems (129 errors, 54 warnings) vs the Phase 3N baseline of
183 / 129 / 54. **Unchanged.**

---

## 8. Remaining blockers

- **`holding.tenantId` not converted** — blocked by the legacy-backfill fixture (§5). The write paths themselves are proven.
- **No new composite FKs** — downstream of the above.
- **Prisma does not model the 3 manually-managed composite FKs**; a future `migrate diff` would drop them. No preservation guard exists.
- **Test suite still flaky (~1 in 3 runs)** on one analytics test, from host-level connection-acquisition stalls. Improved from 0/3 but **not fixed**.
- **Nine models remain nullable**: `holding`, `client`, `booking`, `task`, `invoice`, `receipt`, `ledger`, `journalEntry`, `companySettings`. `ledger` remains explicitly blocked — 18 write sites plus `SystemAccountManager` auto-creation, not audited end to end.
- **Suspended-tenant holdings can have `status` reset by cron** (§2) — lifecycle-policy gap, no ownership impact.
- **Prisma singleton still importable** anywhere in `src` (guarded statically, not prevented).
- **Legacy uploads remain an open operational incident** — CDN/proxy cache purge, 12 missing referenced files, 33 orphaned database references, and ownership reconciliation for 87 quarantined files are unaddressed.
- **Business numbers remain globally unique** — out of scope.

### Next safest step

Refactor `tests/int/tenancy-backfill.test.ts` to build its legacy fixture in an isolated pre-migration scratch database. That single change unblocks `holding`, `booking` and `companySettings` conversion at once, and in turn unblocks roughly six additional composite tenant foreign keys. It is test-infrastructure work with no production risk, and it is the prerequisite for every remaining schema-level gain.