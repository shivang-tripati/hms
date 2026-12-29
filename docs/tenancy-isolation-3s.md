# Phase 3S - Inspection Composite Tenant Foreign Key

**Verdict: PASS WITH BLOCKERS.**

`inspections` now has a database-enforced composite foreign key from
`(tenantId, holdingId)` to `holdings(tenantId, id)`. An inspection can no longer
reference a holding owned by another tenant, even through raw SQL. The
constraint was preflighted on a disposable clone and proved with positive,
cross-tenant, and RESTRICT-deletion tests. The full suite and the tenancy
rehearsal pass.

Second-tenant onboarding remains **BLOCKED** by the remaining nullable tenant
columns and the composite foreign keys not yet installed.

---

## 1. Scope and non-goals

### In scope

- Preflight the existing `inspections` and `holdings` rows on a disposable clone
  of `hms_backup.dump`.
- Install `inspections (tenantId, holdingId) -> holdings (tenantId, id)` with
  `ON DELETE RESTRICT`.
- Prove same-tenant inserts still work.
- Prove cross-tenant inserts fail with SQLSTATE `23503`.
- Prove deleting a referenced holding remains blocked.
- Run the full suite and the tenancy rehearsal.

### Explicit non-goals

- Adding composite foreign keys for `maintenance_records` or
  `ownership_contracts`.
- Converting any remaining nullable tenant column.
- Changing Prisma relations, business-number uniqueness, cleanup jobs, or
  onboarding behaviour.
- Changing the existing `inspections` delete semantics.
- Fixing repository-wide lint debt or the legacy-upload incident.
- Contacting production. Every operation targeted `hms_test`, a disposable
  clone, or a disposable rehearsal database on the local test container.

---

## 2. Baseline

| Gate | Result |
|---|---|
| Full suite before the change | 26 files / 340 tests passed (final Phase 3R run) |
| Migrations before the change | 19 |
| New tests added | 3 |
| Full suite after the change | 26 files / 343 tests passed |
| `tsc --noEmit` | clean |
| `prisma validate` | valid |
| `prisma generate` | succeeded |
| `hms_backup.dump` SHA-256 | `911B3C61CE48B37A70254A9325414B4D33521A63A539E97F7965E0E07E1133B6` |

Existing database objects confirmed before adding the new constraint:

- `inspections_holdingId_fkey` - single-column FK, `ON DELETE RESTRICT`.
- `inspections_tenantId_fkey` - organization FK, `ON DELETE RESTRICT`.
- `holdings_tenantId_id_key` - unique, valid, non-partial index on
  `(tenantId, id)`.
- The four existing composite FKs:
  - `holding_photos_tenant_holding_fkey`
  - `inspection_photos_tenant_inspection_fkey`
  - `suggestion_photos_tenant_suggestion_fkey`
  - `task_execution_photos_tenant_execution_fkey`

**Count correction:** the phase brief described five existing composite FKs,
but the live pre-3S schema had four. After this phase there are five. The final
count was verified on both the clone and `hms_test`.

All five constraints and the unique index remain present after this phase.

---

## 3. Disposable-clone preflight

`hms_backup.dump` was restored into `hms_clone_3s`. The dump recorded 2
migrations; `prisma migrate deploy` applied the remaining repository migrations
for **19 total**. The Phase 3S migration was then applied, bringing the clone to
**20 migrations**.

Preflight results before adding the constraint:

| Check | Result |
|---|---|
| `inspections` rows | 1 |
| Inspections with NULL `tenantId` or `holdingId` | **0** |
| Inspections referencing a missing holding | **0** |
| Inspections whose tenant differs from their holding | **0** |
| `holdings` rows | 1 |
| Holdings with NULL tenant | **0** |
| Holdings with an unknown organization | **0** |
| Duplicate `(tenantId, id)` holdings | **0** |
| Usable unique `(tenantId, id)` index | **present** |
| Child column types | both `text`, both `NOT NULL` |

No row was repaired, deleted, or reassigned.

---

## 4. Migration

Migration:
`prisma/migrations/20261021140000_inspection_tenant_fkey/migration.sql`

The migration performs two steps:

1. **Fail-fast preflight.** A `DO` block checks for:
   - NULL `tenantId` or `holdingId`;
   - orphaned `holdingId` values;
   - cross-tenant parents;
   - holdings with NULL `tenantId` or an unknown organization;
   - duplicate `holdings (tenantId, id)` groups;
   - the usable unique index introduced in Phase 3Q.

   Any failure raises before DDL. The migration does not guess ownership.

2. **Add the constraint.**

   ```sql
   ALTER TABLE "inspections"
       ADD CONSTRAINT "inspections_tenant_holding_fkey"
       FOREIGN KEY ("tenantId", "holdingId")
       REFERENCES "holdings" ("tenantId", id)
       ON DELETE RESTRICT ON UPDATE CASCADE;
   ```

The brief named `ON DELETE RESTRICT`; `ON UPDATE CASCADE` was added to match
both existing single-column `inspections` foreign keys. The existing FKs are
retained. The new constraint is additive and keeps the existing RESTRICT
deletion semantics, so a holding with an inspection still cannot be deleted.
Both child columns were already `NOT NULL`; no column type or nullability was
changed.

---

## 5. Database-level proof

### Disposable clone

Inside a transaction that was rolled back:

| Operation | Result |
|---|---|
| Insert inspection with matching tenant and holding | accepted |
| Insert inspection with a different tenant's holding | rejected, SQLSTATE `23503` |
| Constraint named by the cross-tenant rejection | `inspections_tenant_holding_fkey` |
| Rows persisted by the rejected insert | **0** |
| Delete the referenced holding | rejected, SQLSTATE `23503` |
| Inspection and holding after the rejected delete | both still present |

The clone was left unchanged by the proof.

The cross-tenant case satisfies both single-column FKs, so only the new
composite FK can reject it. For the RESTRICT case PostgreSQL reports the
existing single-column `inspections_holdingId_fkey` first; the test therefore
asserts SQLSTATE `23503` and the `inspections_` prefix rather than one exact
constraint name.

### Automated tests

Added to `tests/int/write-path-isolation.test.ts` in the
`Phase 3S: inspections composite tenant foreign key` block:

1. Accepts an inspection whose holding belongs to the same tenant.
2. Rejects a cross-tenant holding with SQLSTATE `23503` and
   `inspections_tenant_holding_fkey`, and persists nothing.
3. Keeps deletion of a referenced holding blocked with SQLSTATE `23503`, and
   leaves both the holding and inspection present.

The negative tests use raw SQL with both tenants and both parent holdings
already present. The RESTRICT test also uses raw SQL because Prisma's typed
delete error does not expose SQLSTATE `23503` in its message.

---

## 6. Test-fixture changes

| File | Change |
|---|---|
| `tests/int/write-path-isolation.test.ts` | Added the three Phase 3S database tests. |
| `tests/int/write-path-isolation.test.ts` | Phase 3J now uses a local `holdingJ` instead of reassigning the shared `holdingA` fixture. The old code left `holdingA` pointing at another tenant's holding, which the new composite FK correctly rejected in Phase 3K. |
| `tests/int/write-path-isolation.test.ts` | Phase 3N now creates `holdB` through tenant B's scoped client. Its fixture previously created an inspection for tenant B against tenant A's holding, which the new composite FK correctly rejects. |
| `tests/int/nested-read-isolation.test.ts` | Report calls now pass the test Prisma client to `tenantDb` (`tenantDb(A.ctx, prisma)`) instead of using the application singleton. Assertions are unchanged. |

The nested-read change addresses a full-suite-only connection-acquisition
timeout: the application singleton uses a 5-second acquisition budget, while the
test client uses 30 seconds and a larger pool. The test still exercises the same
production report code.

No application write path, Prisma schema, or existing FK was changed.

---

## 7. Verification

| Gate | Result |
|---|---|
| Focused `write-path-isolation` suite | **44 / 44 passed** |
| Focused `nested-read-isolation` suite | **16 / 16 passed** |
| Focused static + `tenancy-integrity` suites | **35 / 35 passed** |
| Full `npm test` (final run) | **26 files / 343 tests passed** (127.36s) |
| `tsc --noEmit` | clean |
| `prisma validate` | schema valid |
| `prisma generate` | succeeded |
| `npm run rehearse:tenancy -- --dump hms_backup.dump` | **PASS**, 20 migrations, 23 tenant-owned tables, 34 relationships, 0 violations |
| Clone schema after migration | 20 migrations; 5 composite FKs; new FK present; 1 inspection / 1 holding; 0 NULL, orphaned, or cross-tenant rows; holdings unique index valid |
| Final `hms_test` schema | 20 migrations; 5 composite FKs; `inspections_tenant_holding_fkey` present; holdings unique index valid |
| Scratch database inventory after cleanup | `hms_test` only |
| Rehearsal database | `hms_rehearsal` dropped |
| Clone database | `hms_clone_3s` dropped |
| `hms_backup.dump` SHA-256 after cleanup | `911B3C61CE48B37A70254A9325414B4D33521A63A539E97F7965E0E07E1133B6` (unchanged) |

The rehearsal reported no unexpected business-data changes, and the clone's
business row counts were unchanged by the migration (1 inspection, 1 holding).

### Test and infrastructure flakiness

Earlier full-suite runs were not clean:

- One run aborted with a Tinypool `Channel closed` unhandled rejection during
  `tenancy-membership`.
- Two runs completed 342/343 with `timeout exceeded when trying to connect` in
  the analytics test.
- One run still hit the 30-second test timeout after report calls were routed
  through the test Prisma client.
- Two rehearsal attempts failed while running `prisma migrate deploy`; the
  second reported `P1001: Can't reach database server at localhost:5433`. The
  third completed cleanly.

The test container stayed up and accepted direct `psql` connections throughout.
These failures occur during host-side connection acquisition to the Docker
port, not inside a migration, query assertion, or tenant-isolation check. The
final full suite and rehearsal were both clean. No assertion was weakened.

### Lint

Repository-wide lint was not a passing gate before this phase and was not
changed by it; the known pre-existing total remains **1491 problems (1202
errors, 289 warnings)** from Phase 3Q.

---

## 8. Prisma drift note

The new composite FK is installed as SQL only. Prisma's schema is not
restructured into a compound relation, so `prisma migrate diff` may report the
constraint as removable. It must be preserved by hand, together with:

- `holding_photos_tenant_holding_fkey`
- `inspection_photos_tenant_inspection_fkey`
- `suggestion_photos_tenant_suggestion_fkey`
- `task_execution_photos_tenant_execution_fkey`
- `inspections_tenant_holding_fkey`
- the Phase 3Q `holdings_tenantId_id_key` unique index

`prisma validate` and `prisma generate` both pass.

---

## 9. Remaining blockers

- **Second-tenant onboarding remains BLOCKED.**
- **Eight tenant columns remain nullable:** `booking`, `companySettings`,
  `task`, `client`, `invoice`, `receipt`, `ledger`, `journalEntry`.
- **Two eligible holding composite FKs are not installed:**
  `maintenance_records` and `ownership_contracts`. Each needs its own preflight
  and matching delete semantics.
- **Prisma does not model the manually managed database constraints.** The five
  composite FKs and the holdings unique index must survive future
  `migrate diff` runs.
- **Suspended-tenant holdings can still have `status` changed by cleanup.** No
  ownership impact; lifecycle policy is unresolved.
- **Repository-wide lint still fails** with pre-existing debt.
- **Legacy uploads remain an open operational incident.**
- **Business numbers remain globally unique.**
- **Cross-suite database pollution exists outside the tests fixed here.**
  The final runs are clean, but isolation depends on sibling suites cleaning up
  their own rows.
- **Host-side Docker connection acquisition is intermittently slow.** It
  affected several full-suite and rehearsal attempts; it is not a schema or
  tenancy defect.

---

## 10. Next safest step

Review and install the composite FK for `maintenance_records`:

```text
maintenance_records (tenantId, holdingId) -> holdings (tenantId, id)
```

The preflight must prove zero NULL, orphaned, cross-tenant, and duplicate
parent rows on the clone before DDL, and the new constraint must retain the
existing delete semantics of `maintenance_records_holdingId_fkey`.

After that, repeat the same pattern for `ownership_contracts`. Only then should
conversion of `task`, `booking`, and `companySettings` be considered.

---

**Production was never contacted.** The source dump was opened read-only and its
hash was identical before and after. All clones and scratch databases were
dropped before completion. The working tree was left uncommitted.
