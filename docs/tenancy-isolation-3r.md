# Phase 3R - Holding Photo Composite Tenant Foreign Key

**Verdict: PASS WITH BLOCKERS.**

`holding_photos` now has a database-enforced composite foreign key from
`(tenantId, holdingId)` to `holdings(tenantId, id)`. A photo can no longer
reference a holding owned by another tenant, even through raw SQL. The
constraint was preflighted on a disposable clone and proved with positive,
cross-tenant, and cascade tests. The full suite and the tenancy rehearsal pass.

Second-tenant onboarding remains **BLOCKED** by the remaining nullable tenant
columns and the composite foreign keys not yet installed.

---

## 1. Scope and non-goals

### In scope

- Preflight the existing `holding_photos` and `holdings` rows on a disposable
  clone of `hms_backup.dump`.
- Install `holding_photos (tenantId, holdingId) -> holdings (tenantId, id)`
  with `ON DELETE CASCADE ON UPDATE CASCADE`.
- Prove same-tenant inserts still work.
- Prove cross-tenant inserts fail with SQLSTATE `23503`.
- Prove deleting a holding still cascades its photos.
- Run the full suite and the tenancy rehearsal.

### Explicit non-goals

- Adding composite foreign keys for `inspections`, `maintenance_records`, or
  `ownership_contracts`.
- Converting any remaining nullable tenant column.
- Changing Prisma relations, business-number uniqueness, cleanup jobs, or
  onboarding behaviour.
- Changing the existing `holding_photos` delete semantics.
- Fixing repository-wide lint debt or the legacy-upload incident.
- Contacting production. Every operation targeted `hms_test`, a disposable
  clone, or a disposable rehearsal database on the local test container.

---

## 2. Baseline

| Gate | Result |
|---|---|
| Full suite before the change | 26 files / 337 tests passed |
| Migrations before the change | 18 |
| `npx tsc --noEmit` | clean |
| `npx prisma validate` | valid |
| `hms_backup.dump` SHA-256 | `911B3C61CE48B37A70254A9325414B4D33521A63A539E97F7965E0E07E1133B6` |

Existing database objects confirmed before adding the new constraint:

- `holding_photos_holdingId_fkey` - single-column FK, `ON DELETE CASCADE`.
- `holding_photos_tenantId_fkey` - organization FK, `ON DELETE RESTRICT`.
- `holdings_tenantId_id_key` - unique, valid, non-partial index on
  `(tenantId, id)`.
- The three Phase 3N composite FKs:
  - `inspection_photos_tenant_inspection_fkey`
  - `suggestion_photos_tenant_suggestion_fkey`
  - `task_execution_photos_tenant_execution_fkey`

All four constraints and the unique index remain present after this phase.

---

## 3. Disposable-clone preflight

`hms_backup.dump` was restored into `hms_clone_3r`. The dump recorded 2
migrations; `prisma migrate deploy` applied the remaining repository migrations
for **18 total**. The Phase 3R migration was then applied, bringing the clone to
**19 migrations**.

Preflight results before adding the constraint:

| Check | Result |
|---|---|
| `holding_photos` rows | 8 |
| Photos with NULL `tenantId` or `holdingId` | **0** |
| Photos referencing a missing holding | **0** |
| Photos whose tenant differs from their holding | **0** |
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
`prisma/migrations/20261021130000_holding_photo_tenant_fkey/migration.sql`

The migration performs two steps:

1. **Fail-fast preflight.** A `DO` block checks for:
   - NULL `tenantId` or `holdingId`;
   - orphaned `holdingId` values;
   - cross-tenant parents;
   - duplicate `holdings (tenantId, id)` groups;
   - the usable unique index introduced in Phase 3Q.

   Any failure raises before DDL. The migration does not guess ownership.

2. **Add the constraint.**

   ```sql
   ALTER TABLE "holding_photos"
       ADD CONSTRAINT "holding_photos_tenant_holding_fkey"
       FOREIGN KEY ("tenantId", "holdingId")
       REFERENCES "holdings" ("tenantId", id)
       ON DELETE CASCADE ON UPDATE CASCADE;
   ```

The existing single-column holding FK is retained. The new constraint is
additive and uses the same cascade deletion semantics, so no delete path
changes. Both child columns were already `NOT NULL`; no column type or
nullability was changed.

---

## 5. Database-level proof

### Disposable clone

Inside a transaction that was rolled back:

| Operation | Result |
|---|---|
| Insert photo with matching tenant and holding | accepted |
| Insert photo with a different tenant's holding | rejected, SQLSTATE `23503` |
| Rows persisted by the rejected insert | **0** |
| Delete the holding, then count its photos | **0** remaining |

The clone was left unchanged by the proof.

### Automated tests

Added to `tests/int/write-path-isolation.test.ts` in the
`Phase 3R: holding_photos composite tenant foreign key` block:

1. Accepts a photo whose holding belongs to the same tenant.
2. Rejects a cross-tenant holding with SQLSTATE `23503` and
   `holding_photos_tenant_holding_fkey`, and persists nothing.
3. Cascades the photo when its holding is deleted.

The negative test uses raw SQL with both tenants and both parent holdings already
present. The single-column holding and organization FKs are satisfied, so only
the composite FK can reject the write.

Prisma's raw-query error does not populate `error.meta.code`; the test reads the
SQLSTATE from the error message and asserts both the code and the constraint
name.

---

## 6. Test-fixture changes

| File | Change |
|---|---|
| `tests/int/write-path-isolation.test.ts` | Added the three Phase 3R database tests. |
| `tests/int/legacy-uploads.test.ts` | The inventory scenario now creates a holding per referenced tenant and references the matching holding. Previously it created one holding and wrote photos for two other tenants, which the new composite FK correctly rejects. |
| `tests/int/tenancy-membership.test.ts` | Clears `company_settings` before each test. Its migration replay requires exactly one legacy settings row; sibling suites share the database and can leave their own rows behind. This is test isolation only and changes no production behaviour. |

No application write path, Prisma schema, or existing FK was changed.

---

## 7. Verification

| Gate | Result |
|---|---|
| Focused `write-path-isolation` suite | **41 / 41 passed** |
| Focused legacy-upload + tenancy-membership suites | **25 / 25 passed** |
| Full `npm test` (final run) | **26 files / 340 tests passed** (93.33s) |
| `npx tsc --noEmit` | clean |
| `npx prisma validate` | schema valid |
| `npx prisma generate` | succeeded |
| `npm run rehearse:tenancy -- --dump hms_backup.dump` | **PASS**, 19 migrations, 23 tenant-owned tables, 34 relationships, 0 violations |
| Clone schema after migration | 19 migrations; new FK present; 8 photos / 1 holding; 0 NULL, orphaned, or cross-tenant rows |
| Final `hms_test` schema | 19 migrations; all four composite FKs and `holdings_tenantId_id_key` present |
| Scratch database inventory after cleanup | `hms_test` only |
| Rehearsal database | `hms_rehearsal` dropped |
| Clone database | `hms_clone_3r` dropped |
| `hms_backup.dump` SHA-256 after cleanup | `911B3C61CE48B37A70254A9325414B4D33521A63A539E97F7965E0E07E1133B6` (unchanged) |

The rehearsal reported no unexpected business-data changes, and the clone's
business row counts were unchanged by the migration (8 photos, 1 holding).

### Lint

Repository-wide lint was not a passing gate before this phase and was not
changed by it; the known pre-existing total remains **1491 problems (1202
errors, 289 warnings)** from Phase 3Q. The new tests add no lint-specific
patterns beyond the existing test style.

---

## 8. Prisma drift note

The new composite FK is installed as SQL only. Prisma's schema is not
restructured into a compound relation, so `prisma migrate diff` may report the
constraint as removable. It must be preserved by hand, together with the three
Phase 3N composite FKs and the Phase 3Q `holdings_tenantId_id_key` unique index.
`prisma validate` and `prisma generate` both pass.

---

## 9. Remaining blockers

- **Second-tenant onboarding remains BLOCKED.**
- **Eight tenant columns remain nullable:** `booking`, `companySettings`,
  `task`, `client`, `invoice`, `receipt`, `ledger`, `journalEntry`.
- **Three eligible holding composite FKs are not installed:**
  `inspections`, `maintenance_records`, and `ownership_contracts`. Each needs
  its own preflight and matching delete semantics.
- **Prisma does not model the manually managed database constraints.** The four
  composite FKs and the holdings unique index must survive future
  `migrate diff` runs.
- **Suspended-tenant holdings can still have `status` changed by cleanup.** No
  ownership impact; lifecycle policy is unresolved.
- **Repository-wide lint still fails** with pre-existing debt.
- **Legacy uploads remain an open operational incident.**
- **Business numbers remain globally unique.**
- **Cross-suite database pollution exists outside the two tests fixed here.**
  The final runs are clean, but isolation depends on sibling suites cleaning up
  their own rows.

---

## 10. Next safest step

Review and install the composite FK for `inspections`:

```text
inspections (tenantId, holdingId) -> holdings (tenantId, id)
```

Both child columns are already `NOT NULL`, and the existing holding FK is
`ON DELETE RESTRICT`. The preflight must prove zero NULL, orphaned, cross-tenant,
and duplicate parent rows on the clone before DDL, and the new constraint must
retain the existing RESTRICT delete semantics.

After that, repeat the same pattern for `maintenance_records` and
`ownership_contracts`. Only then should conversion of `task`, `booking`, and
`companySettings` be considered.

---

**Production was never contacted.** The source dump was opened read-only and its
hash was identical before and after. All clones and scratch databases were
dropped before completion. The working tree was left uncommitted.
