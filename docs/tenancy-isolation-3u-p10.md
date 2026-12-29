# Phase 3U-P10 - Second-Tenant Security Remediation (F-01/F-02/F-03)

**Verdict: PASS for P10 scope.**

The three findings from the Phase 3U-P9 readiness audit are closed at the
application level: F-01 (user administration credential exposure and
cross-tenant admin), F-02 (ledger parent hierarchy), and F-03 (unscoped
receipt-page ledger read). Each fix has two-tenant regression coverage, and the
full suite now passes 29 files / 445 tests.

This does **not** make second-tenant onboarding safe. Broader application
authorization still uses the global `User.role`, and tenant provisioning,
suspension, and lifecycle management do not exist. Onboarding remains
**NO-GO** until Phase 3U-P11 removes those blockers (section 8).

---

## 1. Scope and non-goals

### In scope

- Close F-01: `/api/users` must authorize by active-tenant membership, never
  return credentials, and never mutate a user outside the active tenant.
- Close F-02: ledger `parentId` must resolve inside the active tenant and must
  reject self-parenting and cycles before a write.
- Close F-03: the new-receipt page must read cash/bank ledgers through the
  active tenant, not the global table.
- Remove plaintext password persistence and display from the audited paths.
- Add two-tenant regression tests and record the residual limitations.

### Explicit non-goals

- Schema changes, migrations, composite foreign keys, or triggers.
- Removing the `plainPassword` column (a separate, production-data decision).
- Tenant provisioning, platform administration, suspension, deletion, or
  recovery workflows.
- Refactoring every authorization check to membership scope (P11).
- Business-number tenancy, master-data onboarding, or legacy-upload recovery.
- Contacting production, committing, or reverting unrelated working-tree
  changes.

---

## 2. Baseline

| Gate | Result |
|---|---|
| Branch / HEAD | `main` / `ab9a192b57a31e93a230b32a3e283c52358626da` |
| Working-tree entries at start | **371** (preserved; no reset, clean, stash, or revert) |
| Full suite before P10 (end of P8) | 26 files / 427 tests passed |
| New tests | **18** (11 user admin, 6 ledger hierarchy, 1 receipt page) |
| Full suite after P10 | **29 files / 445 tests passed** (101.72s) |
| Migrations | 30, unchanged |
| Test database | `hms_test` in the existing `hms-postgres-test` container |
| Production contact | none |

The P8 baseline was the last recorded full-suite result before this phase. No
schema or migration was added, so the test database was recreated from the same
30 migrations.

---

## 3. F-01 - user administration (CRITICAL)

### Before

`/api/users` and `/api/users/[id]` authorized with the global `User.role`.
Responses returned the full Prisma user, including the password hash and the
legacy `plainPassword` column. Reads, updates, and deletes were not constrained
to the active tenant's memberships, so an administrator could reach another
tenant's identity by guessing an id.

### After

All user administration now starts with `requireActiveTenant()` and
`assertUserAdmin()` (`src/lib/tenancy/user-admin.ts:28`). `OWNER` and `ADMIN`
memberships may administer users; `STAFF` receives `403`.

- **List** (`src/app/api/users/route.ts:25`) returns only memberships of the
  active organization and selects `TENANT_USER_SELECT`
  (`src/lib/tenancy/user-admin.ts:15`):
  `{ id, name, email, isActive, createdAt }` plus the membership role. No
  password field can leave this path.
- **Create** (`src/app/api/users/route.ts:51`) accepts only `ADMIN` or `STAFF`
  and creates the identity plus the active-tenant membership in one
  `tenantTransaction` (`:60`). `OWNER` is a `400`; a duplicate email is `409`
  and rolls back without an orphan; the password is bcrypt-hashed and
  `plainPassword` is never written.
- **Update** (`src/app/api/users/[id]/route.ts:57`) resolves the target through
  `findTenantUser`, so a user without a membership in the active tenant is
  `404` (`:72`). A user shared with another organization is `409` (`:77`).
  An `ADMIN` cannot modify an `OWNER` (`:79`), and the owner role cannot be
  changed through this endpoint (`:82`). Self-deactivation is `400` (`:67`).
  Password changes are hashed; the response stays on the safe select.
- **Delete** (`src/app/api/users/[id]/route.ts:129`) applies the same
  membership and shared-user checks, blocks self-deletion (`:138`) and owner
  deletion (`:150`), and deletes through `deleteTenantUser`
  (`src/lib/tenancy/user-admin.ts:38`). The schema cascades the membership;
  the test proves both rows are gone.
- **UI** (`src/app/admin/staff/page.tsx`, `src/components/admin/staff-list.tsx`)
  now resolves the tenant membership role instead of `session.user.role`,
  removes the password column and reveal toggle, and masks password inputs
  (`type="password"`). The page copy no longer advertises credential viewing.
- **Seed** (`scripts/seed.ts`) no longer writes `plainPassword` on create and
  clears it on update. `scripts/db-verify.ts` still lists the column name only.

### Deliberate limitation

`User.role` is still mirrored to `ADMIN`/`STAFF` on create and role update so
the rest of the application keeps working. Membership is authoritative for user
administration, but other authorization surfaces still read the global role.
That is the P11 blocker, not a P10 regression.

---

## 4. F-02 - ledger parent hierarchy (HIGH)

### Before

`TENANT_PARENT_REFS` did not include `ledger.parentId`, so a ledger could be
attached to another tenant's parent. The scoped delegate also had no defense
against self-parenting or cycles, and the list/detail selects did not fetch
`tenantId` for nested relations, so a corrupt mixed row could be emitted.

### After

- `ledger: { parentId: "ledger" }` is enforced in
  `src/lib/tenancy/models.ts:147`, so the scoped delegate resolves the parent
  inside the active tenant.
- `assertValidLedgerParent()` (`src/lib/tenancy/ledger-hierarchy.ts:13`) walks
  the proposed parent chain through the scoped client and rejects:
  - self-parenting (`400`),
  - an existing or newly formed cycle (`400`),
  - a foreign or missing parent (`404`, indistinguishable by design).
- `POST /api/accounting/ledgers` validates before the write
  (`src/app/api/accounting/ledgers/route.ts:51`).
- `PUT /api/accounting/ledgers/[id]` returns `404` for a ledger outside the
  tenant (`src/app/api/accounting/ledgers/[id]/route.ts:165`), validates the
  proposed parent before the update (`:175`), and recalculates path/level only
  when the parent actually changes (`:180`).
- List/detail nested selects include `tenantId`, and `assertTenantOwnedTree`
  refuses to emit a mixed hierarchy (`route.ts:31`, `[id]/route.ts:141`).

### Residual limitation

This is application-level enforcement. There is still no composite
`(tenantId, id)` foreign key or database constraint on `ledgers.parentId`, so
raw SQL can create a cross-tenant or cyclic link that the application would
reject. The integrity script continues to detect such rows after the fact.

---

## 5. F-03 - receipt-page ledger read (HIGH)

### Before

`src/app/billing/receipts/new/page.tsx` queried the global `prisma.ledger`
table, so the cash/bank dropdown could include another tenant's ledgers.

### After

The page resolves `requireActiveTenant()` and queries
`tenantDb(ctx).ledger` (`src/app/billing/receipts/new/page.tsx:14,23`). The
existing eligibility filter (`isCash` or `isBank`, `isGroup: false`) and name
ordering are unchanged. The parallel client/invoice `apiFetch` calls already
target tenant-scoped API routes and were not part of this finding.

---

## 6. Automated tests

### New files

| File | Tests | Coverage |
|---|---|---|
| `tests/int/user-admin-isolation.test.ts` | 11 | list scope and field allowlist; STAFF denied; atomic create; duplicate email rollback; OWNER rejected; cross-tenant update/delete `404`; password reset without plaintext; membership role update; shared-user `409`; owner protection; delete cascades membership |
| `tests/int/ledger-hierarchy-isolation.test.ts` | 6 | foreign parent on create `404`; foreign parent on move `404`; self-parent `400`; cycle `400`; valid same-tenant parent updates path/level; corrupt mixed tree is refused without leaking the foreign row |
| `tests/int/receipt-page-isolation.test.ts` | 1 | page passes only the active tenant's eligible cash/bank ledgers, excluding the other tenant's rows and cash groups |

All tests use the real test database and a mocked session; there is no
global-admin fixture bypass. Cross-tenant denials assert the stored row is
unchanged, not just the status code.

### Static architecture guards

The final implementation initially tripped two pre-existing static guards
because the user routes opened a raw `$transaction` and called
`prisma.user.delete` directly. Both were routed through the supported
boundaries:

- create/update use `tenantTransaction(ctx, ...)`;
- delete uses `deleteTenantUser()` in the tenancy helper.

The affected static suites now pass:

| Suite | Result |
|---|---|
| `tests/static/no-raw-transaction.test.ts` | 10 / 10 |
| `tests/static/tenant-write-paths.test.ts` | 10 / 10 |
| `tests/int/user-admin-isolation.test.ts` | 11 / 11 |

---

## 7. Verification

| Gate | Result |
|---|---|
| `npx tsc --noEmit` | clean |
| `npx prisma validate` | valid |
| Targeted ESLint on changed source and new tests | clean |
| Full Vitest suite | **29 files / 445 tests passed** |
| Migrations | 30, unchanged |
| Production | never contacted |
| Commit | none |

`scripts/seed.ts` retains pre-existing `@typescript-eslint/no-explicit-any`
errors in its JSON helpers, unrelated to the changed `plainPassword` lines.
Repository-wide lint was already failing on the baseline and was not used as a
passing gate.

---

## 8. Remaining blockers and P11 prerequisites

1. **Broader authorization is still global.** `src/auth.ts`,
   `src/lib/api-wrapper.ts`, `src/proxy.ts`, and other admin surfaces still
   authorize with `User.role`. A tenant-created `ADMIN` carries the global
   `ADMIN` value, so P10 scoped only user administration and tenant data
   routes, not every authorization decision. Every membership-sensitive check
   must move to active-tenant roles before onboarding.
2. **No provisioning or lifecycle model.** There is no platform-admin flow,
   no tenant creation/suspension/deletion/restore workflow, and no ownership
   transfer or last-owner protection at the platform level.
3. **`plainPassword` still exists in the schema.** No production code writes
   or returns it, and the seed clears it, but historical rows may retain
   values until the column is dropped in a separately approved data phase.
4. **Shared-user protection has a pre-flight race.** The "belongs to another
   organization" check runs outside the write transaction. A concurrent
   membership insert could slip between the check and the update; closing it
   needs serializable isolation or a database invariant.
5. **No database-level ledger hierarchy constraint.** Composite foreign keys
   and a cycle constraint remain deferred; raw SQL is not covered.
6. **No dedicated StaffList render test.** The UI credential removal is
   verified by code, type-check, and lint; the API behavior is covered by the
   user-admin suite.
7. **Global business numbers remain** (`entryNumber`, invoice numbers).
8. **Repository-wide lint and the legacy-upload incident remain open.**

---

## 9. Verdict and next step

P10 is **PASS**: F-01, F-02, and F-03 are closed with two-tenant regression
tests, no new schema, and a green full suite. This is not an onboarding
approval.

The next phase is **3U-P11**: move the remaining authorization surfaces to
membership scope, then design and verify tenant provisioning and lifecycle
(suspension, deletion, recovery, ownership continuity). Do not onboard a second
tenant before that work lands.

```text
F-01  /api/users credential + cross-tenant admin   closed 2026-10-22
F-02  ledger parent foreign/self/cycle hierarchy   closed 2026-10-22
F-03  receipt page global ledger read              closed 2026-10-22
second-tenant onboarding                           NO-GO (P11)
```

**Production was never contacted.** No migration or schema change was made. The
working tree remains uncommitted and the pre-existing dirty state was preserved.
