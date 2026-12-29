# Phase 3Q - Holding Tenant NOT NULL, Write-Path Audit, and Composite-FK Review

**Verdict: PASS WITH BLOCKERS.**

`holdings.tenantId` was converted from nullable to `NOT NULL` after the write
paths were audited and the change was rehearsed against a disposable clone of
the real backup. The migration, both new database-level tests, the full suite,
and the tenancy rehearsal all pass.

`booking.tenantId` and `companySettings.tenantId` were audited and remain
nullable. No composite foreign key was installed in this phase. Second-tenant
onboarding remains **BLOCKED**.

---

## 1. Scope and non-goals

### In scope

- Audit every direct holding write in `src` for tenant ownership.
- Audit the booking and company-settings write paths.
- Prove the holding conversion on a disposable clone restored from
  `hms_backup.dump`.
- Convert `holdings.tenantId` only if the preflight proves zero NULL, orphaned,
  or duplicate ownership rows.
- Add the `(tenantId, id)` unique key on `holdings` required by future
  tenant-scoped foreign keys.
- Prove the database rejects a holding insert that omits `tenantId`.
- Review, but do not install, the composite foreign keys unlocked by the
  conversion.

### Explicit non-goals

- Converting `booking`, `companySettings`, `task`, `client`, `invoice`,
  `receipt`, `ledger`, or `journalEntry`.
- Adding new composite foreign keys.
- Changing vendor deletion semantics, business-number uniqueness, or
  platform-admin behaviour.
- Fixing the legacy-upload incident or the repository-wide lint debt.
- Contacting production. Every operation below targeted `hms_test` or a
  disposable database on the local test container.

---

## 2. Baseline

The pre-conversion baseline was:

| Gate | Result |
|---|---|
| Full suite | **26 files / 335 tests passed** |
| `npx tsc --noEmit` | clean |
| `npx prisma validate` | valid |
| Migrations | 17 |
| `tenantId` nullability | **14 NOT NULL / 9 nullable** |
| Phase 3P isolated backfill suite | passing in a scratch pre-tenancy database |

The isolated backfill suite from Phase 3P is the prerequisite that was missing
in Phase 3O. It no longer requires a NULL-tenant holding in the main test
database, so the holding fixture can now be converted without losing legacy
backfill coverage.

---

## 3. Holding write-path audit

A repository scan found **11 direct holding write call sites in `src`**. All
tenant-facing writes use a scoped delegate or a tenant-scoped transaction. The
only raw write is the platform cleanup job, which changes status only.

| # | Site | Operation | Client | Ownership handling | Can persist NULL? |
|---|---|---|---|---|---|
| 1 | `src/app/api/holdings/route.ts:71` | create | `tenantTransaction` -> `tx.holding.create` | Explicit `tenantId: ctx.organizationId`; delegate would also stamp and reject a conflicting value | No |
| 2 | `src/app/api/holdings/[id]/route.ts:115` | update | `tenantTransaction` -> `tx.holding.update` | Delegate re-stamps and scopes the row | No |
| 3 | `src/app/api/holdings/[id]/route.ts:182` | delete | `scoped.holding.delete` | Scoped `where`; ownership is never written | n/a |
| 4 | `src/app/api/bookings/route.ts:89` | update | `scoped.holding.update` | Status only; delegate re-stamps | No |
| 5 | `src/app/api/bookings/[id]/route.ts:81` | update | `scoped.holding.update` | Sets `BOOKED`; delegate re-stamps | No |
| 6 | `src/app/api/bookings/[id]/route.ts:84` | update | `scoped.holding.update` | Sets `AVAILABLE`; delegate re-stamps | No |
| 7 | `src/app/api/contracts/route.ts:70` | update | `scoped.holding.update` | Status only; delegate re-stamps | No |
| 8 | `src/app/api/contracts/[id]/route.ts:87` | update | `scoped.holding.update` | Status only; delegate re-stamps | No |
| 9 | `src/app/api/tasks/[id]/review/route.ts:81` | update | `tenantTransaction` -> `tx.holding.update` | Installation completion; status only | No |
| 10 | `src/app/api/tasks/[id]/review/route.ts:159` | update | `tenantTransaction` -> `tx.holding.update` | Maintenance completion; status/date only | No |
| 11 | `src/app/api/cron/cleanup/route.ts:79` | updateMany | raw `prisma` | Platform job; `data` is exactly `{ status: "AVAILABLE" }` | No |

### Conclusion

- No application create/update path can write a NULL `tenantId`.
- No application path can move a holding to another tenant.
- The scoped delegate both stamps `tenantId` and rejects a conflicting
  caller-supplied value.
- The raw cleanup update cannot touch ownership: `tenantId` appears nowhere in
  its `data`, and the holding IDs come from existing booking rows.
- The test fixture `createHolding` now requires either a scoped client or an
  explicit `tenantId`; it throws rather than creating an unowned holding.

### Cron cleanup

The cleanup job previously filtered holdings with `tenantId: { not: null }`.
Prisma v7 rejects that filter once the column is required, so the redundant
predicate was removed. This is safe because the job only writes `status`, not
ownership.

Two platform-level observations remain unchanged from Phase 3O:

1. The job spans all tenants by design and requires `CRON_SECRET`; it fails
   closed when the secret is unset.
2. It can reset the status of a holding owned by a SUSPENDED tenant. That is a
   lifecycle-policy gap, not an ownership breach, and changing it was out of
   scope for this phase.

### Maintenance scheduler

`scheduleMaintenanceTasks()` takes no arguments, reads the holding with the raw
client, and copies `holding.tenantId` onto the task. It already skips a holding
with no tenant rather than creating an unowned task. That guard remains after
the conversion and is now defense in depth rather than the only protection.

---

## 4. Booking write-path audit

A scan found **6 direct booking writes in `src`**:

| Site | Operation | Client | Ownership handling | Can persist NULL? |
|---|---|---|---|---|
| `src/app/api/bookings/route.ts:80` | create | `scoped.booking.create` | Explicit `tenantId: ctx.organizationId`; delegate stamps | No |
| `src/app/api/bookings/[id]/route.ts:78` | update | `scoped.booking.update` | Delegate scopes and re-stamps; caller cannot clear ownership | No |
| `src/app/api/bookings/[id]/route.ts:108` | delete | `scoped.booking.delete` | Scoped `where` | n/a |
| `src/app/api/advertisements/route.ts:48` | update | `scoped.booking.update` | Status only | No |
| `src/app/api/tasks/[id]/review/route.ts:100` | update | `tenantTransaction` -> `tx.booking.update` | Status and counter only | No |
| `src/app/api/cron/cleanup/route.ts:73` | updateMany | raw `prisma` | Platform job; status only; NULL-tenant bookings are skipped and logged | No |

**Assessment:** every application write is tenant-scoped and server-authoritative.
The clone contains one booking and zero NULL tenants. `booking.tenantId` remains
nullable because converting it was not authorised in this phase; the write-path
audit itself does not find a path that can create an unowned booking.

---

## 5. CompanySettings write-path audit

A scan found **2 direct company-settings writes in `src`**:

| Site | Operation | Client | Ownership handling | Can persist NULL? |
|---|---|---|---|---|
| `src/app/api/settings/route.ts:62-63` | update or create | `tenantDb` -> `scoped.companySettings` | Caller-supplied `tenantId` and `id` are deleted; delegate stamps | No |
| `src/lib/tenancy/settings-init.ts:51` | create | `tenantDb` -> `scoped.companySettings` | Only callable with a verified user-membership context; delegate stamps | No |

The row is additionally protected by the unique `companySettings.tenantId`
constraint. The clone contains one settings row and zero NULL tenants.
`companySettings.tenantId` remains nullable because converting it was not
authorised in this phase.

---

## 6. Disposable-clone preflight

`hms_backup.dump` was restored into `hms_clone_3q`. The dump recorded 2
migrations; `prisma migrate deploy` applied the remaining 16 repository
migrations, including the new holding migration, for **18 total**.

Preflight results before conversion:

| Check | Result |
|---|---|
| Holding rows | 1 |
| Holdings with NULL tenant | **0** |
| Holdings with an unknown organization | **0** |
| Duplicate `(tenantId, id)` groups | **0** |
| Bookings with NULL tenant | **0** |
| Company settings with NULL tenant | **0** |

Post-migration rehearsal:

| Check | Result |
|---|---|
| Migrations applied | 18 |
| Tenant-owned tables covered | 23 |
| Tenant relationships checked | 34 |
| Tenant-integrity violations | **0** |
| Business-data fingerprint before/after | identical |
| Baseline verifier on untouched data | PASS |

The expected schema delta was the new migration row and the holding constraint;
no business row, ID, amount, or date changed.

---

## 7. Migration and schema change

Migration:
`prisma/migrations/20261021120000_holding_tenant_not_null/migration.sql`

The migration performs three steps in order:

1. **Fail-fast preflight.** A `DO` block counts:
   - holdings with a NULL `tenantId`;
   - holdings whose `tenantId` has no matching organization;
   - duplicate `(tenantId, id)` groups.

   Any non-zero count raises before DDL. The migration does not repair or guess
   ownership.

2. **Convert the column.**
   `ALTER TABLE "holdings" ALTER COLUMN "tenantId" SET NOT NULL;`

3. **Add the composite-key prerequisite.**
   `CREATE UNIQUE INDEX "holdings_tenantId_id_key" ON "holdings" ("tenantId", id);`

Prisma schema change:

```prisma
model Holding {
  // ...
  tenantId String
  tenant   Organization? @relation(fields: [tenantId], references: [id])
  // ...
}
```

### Prisma drift note

The unique index is installed as SQL only and is not represented as a Prisma
`@@unique([tenantId, id])`. Like the three Phase 3N composite foreign keys, a
future `prisma migrate diff` must not be allowed to remove it. This is recorded
as a remaining blocker rather than hidden. `prisma validate` and
`prisma generate` both pass.

---

## 8. Application and test changes

| File | Change |
|---|---|
| `src/app/api/holdings/route.ts` | Holding create explicitly supplies `tenantId: ctx.organizationId`. |
| `src/app/api/cron/cleanup/route.ts` | Removed the dead `holding.tenantId: { not: null }` predicate; corrected the ownership comment. Booking's NULL guard remains because `booking.tenantId` is still nullable. |
| `tests/helpers/fixtures.ts` | `createHolding` resolves an explicit tenant or the scoped client's `organizationId`, throws if neither exists, and always passes `tenantId`. |
| `tests/int/tenancy-integrity.test.ts` | Holding fixture now states `tenantId: ctx.organizationId`. |
| `tests/int/write-path-isolation.test.ts` | Added two Phase 3Q tests: an explicit-tenant create persists; a raw INSERT without `tenantId` fails with `23502` and leaves no row. |

No booking, company-settings, task, or composite-FK implementation was changed.

---

## 9. Verification

| Gate | Result |
|---|---|
| Focused `write-path-isolation` suite | **38 / 38 passed** |
| Full `npm test` (final run) | **26 files / 337 tests passed** (100.67s) |
| `npx tsc --noEmit` | clean |
| `npx prisma validate` | schema valid |
| `npx prisma generate` | generated Prisma Client v7.4.0 |
| `npm run rehearse:tenancy -- --dump hms_backup.dump` | **PASS**, 18 migrations, 23 tenant-owned tables, 34 relationships, 0 violations |
| Rehearsal cleanup | `hms_rehearsal` dropped |
| Clone schema | `holdings.tenantId=NO`; unique index present; 0 NULL holdings; 3 existing composite FKs present |
| `hms_test` schema | `holdings.tenantId=NO`; 18 migrations; **15 NOT NULL / 8 nullable** tenant columns |
| Scratch database inventory after cleanup | `hms_test` only |
| `hms_backup.dump` SHA-256 | `911B3C61CE48B37A70254A9325414B4D33521A63A539E97F7965E0E07E1133B6` (unchanged) |

The known analytics connection-acquisition timeout did not recur in the final
full-suite run. It is not claimed fixed by this phase.

### Lint

Repository-wide lint remains a pre-existing failure: **1491 problems
(1202 errors, 289 warnings)**. A targeted run over the audited files reports
9 errors and 8 warnings, all in existing debt patterns (`no-explicit-any` and
unused imports). The two new Phase 3Q tests themselves add no lint errors; the
warning introduced while drafting the second test was removed before the final
focused run. Lint was not a passing gate before this phase and is not made
passing here.

---

## 10. Composite-FK review

The conversion makes four additional holding relationships eligible. None were
installed in this phase.

| Child | Columns | Parent | Existing single-column `onDelete` | Assessment |
|---|---|---|---|---|
| `holding_photos` | `(tenantId, holdingId)` | `holdings(id)` | CASCADE | Eligible; composite `onDelete` should match CASCADE |
| `inspections` | `(tenantId, holdingId)` | `holdings(id)` | RESTRICT | Eligible; both child columns NOT NULL |
| `maintenance_records` | `(tenantId, holdingId)` | `holdings(id)` | RESTRICT | Eligible; both child columns NOT NULL |
| `ownership_contracts` | `(tenantId, holdingId)` | `holdings(id)` | RESTRICT | Eligible; both child columns NOT NULL |

Not eligible:

| Child | Reason |
|---|---|
| `bookings` | `booking.tenantId` is nullable |
| `tasks` | `task.tenantId` is nullable; `task.holdingId` is nullable and its FK is `SET NULL` |
| `location_suggestions` | `holdingId` is nullable and its FK is `SET NULL`; a composite FK would try to null the NOT NULL `tenantId` |

The three Phase 3N composite FKs remain present:

- `inspection_photos_tenant_inspection_fkey`
- `suggestion_photos_tenant_suggestion_fkey`
- `task_execution_photos_tenant_execution_fkey`

The tenant-owned tables that already have `UNIQUE (tenantId, id)` remain
unchanged.

---

## 11. Remaining blockers

- **Second-tenant onboarding remains BLOCKED.**
- **Eight models remain nullable:** `booking`, `companySettings`, `task`,
  `client`, `invoice`, `receipt`, `ledger`, `journalEntry`.
- **No new composite FKs were installed.** The four eligible holding
  relationships above need a separate phase and a preflight for cross-tenant
  parents.
- **Prisma does not model the manually managed database constraints.** The
  Phase 3N composite FKs and the new `holdings_tenantId_id_key` must be preserved
  by hand; `migrate diff` would report them as removable.
- **Suspended-tenant holdings can still have `status` changed by cleanup.** No
  ownership impact; lifecycle policy is unresolved.
- **Repository-wide lint still fails** with pre-existing debt (see section 9).
- **Legacy uploads remain an open operational incident.**
- **Business numbers remain globally unique.**
- **Test-suite connection flakiness is reduced but not proven fixed**; the final
  run was clean.

---

## 12. Next safest step

Install a composite tenant foreign key for `holding_photos`
`(tenantId, holdingId) -> holdings(tenantId, id)` with a preflight against the
clone and matching CASCADE deletion semantics. It is the lowest-risk of the four
eligible pairs because both child columns are already NOT NULL and the existing
single-column FK already cascades.

After that, review `inspections`, `maintenance_records`, and
`ownership_contracts` in the same way. Then audit and convert `task`, which was
the ordering dependency behind holding in Phase 3N.

Only after those steps should conversion of `booking` and `companySettings` be
considered, and only with the same clone preflight and fail-fast migration
pattern.

---

**Production was never contacted.** The source dump was opened read-only and
its hash was identical before and after. All clones and scratch databases were
dropped before completion.
