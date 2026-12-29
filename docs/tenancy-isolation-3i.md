# Tenant Isolation — Phase 3I (Write-Path Closure & Tenant-Local Numbering)

**Verdict: PASS WITH BLOCKERS** — the write-path gaps found in Phase 3H are
closed and guarded by a new static test. Tenant-local numbering is **deferred
entirely** on a stated dependency. This verdict applies to Phase 3I's scope
only, **not** to overall HMS tenant readiness.

**Second-tenant onboarding remains BLOCKED.**

Prerequisites: `3h`, `3g`, `3f`, `3e` reports.

---

## A. Verdict

`PASS WITH BLOCKERS`

---

## B. Files created and modified

**Created**

- `tests/static/tenant-write-paths.test.ts` (5) — rejects unstamped nested
  writes, raw-`prisma` writes in tenant-facing routes, and any raw SQL in routes
- `tests/int/write-path-isolation.test.ts` (12) — cross-tenant write, spoofed
  `tenantId`, transaction boundary, suspended-tenant and numbering behaviour
- `docs/tenancy-isolation-3i.md`

**Modified — write-path fixes (Step 2)**

| File | Reason |
|---|---|
| `src/app/api/location-suggestions/route.ts` | `photos.create` wrote `suggestion_photos` with **NULL tenantId** |
| `src/app/api/suggestions/route.ts` | same NULL-tenantId photo write |
| `src/app/api/suggestions/[id]/route.ts` | same, on photo replace |
| `src/app/api/tasks/[id]/executions/route.ts` | 3 `photos.create` rows unstamped |
| `src/app/api/holdings/[id]/inspections/route.ts` | 3 `photos.create` rows unstamped |
| `src/app/api/tasks/[id]/review/route.ts` | `createMany` rows unstamped (2 sites) |
| `src/app/api/holdings/[id]/route.ts` | explicit stamp replacing reliance on an `as any` cast |
| `tests/int/slice4-relations.test.ts` | self-healing payable-ledger fixture (ordering fragility) |

**No migration was created. No Prisma schema change.**

---

## C. Write-path closure

- **Tenant-facing write paths inventoried:** all 26 API route files plus the
  scoped repository/delegate layer.
- **Fixed:** **7 routes / 9 write sites** that produced NULL-`tenantId` rows.
- **Deferred:** 0 for stamping; several for *relationship* validation (below).

The root cause is structural and worth stating plainly: **the scoped delegate
only forces `tenantId` onto the ROOT `data`.** Nested writes
(`photos: { create: [...] }`) and rows passed to `createMany` through an
`as any` cast were never stamped. Every one of the 9 sites would have created a
row invisible to tenant-scoped queries — exactly the condition the integrity
verifier reports as `NULL_TENANT_ID`.

### Static guards added

`tests/static/tenant-write-paths.test.ts`:
1. Nested photo writes must stamp `tenantId`.
2. A tenant-facing route may not perform `prisma.<write>` directly.
3. Platform write exceptions must each carry a >20-character stated reason, and
   the allowlist is capped at 3 entries so it cannot become a blanket escape.
4. No `$queryRaw` / `$executeRaw` / `*Unsafe` in any route.

The guard was tuned twice after it produced false positives on `include: {
photos: ... }` **reads** and on delegate-level `createMany` (which `scopedData`
already stamps). It now distinguishes nested writes from reads deliberately.

### Remaining escape paths

- **`tenantTx(rawTx, ctx)` still receives the raw client.** The wrapper
  enforces at runtime and is structurally distinct in the type system, but a
  caller who keeps `rawTx` can bypass it. **Not eliminated.**
- The scoped delegate does **not** validate foreign-key ownership: it stamps
  `tenantId` but will happily create a booking pointing at another tenant's
  client. Cross-tenant FK validation is the route's responsibility via
  `assertTenantReferences` (Phase 3B). It is enforced on the routes that call it;
  I did not verify every route calls it, and that remains open.

---

## D. Business-number matrix

| Model/field | Existing uniqueness | Final uniqueness | Generator | Outcome |
|---|---|---|---|---|
| `Ledger.code` | `@@unique([tenantId, code])` | unchanged | `SystemAccountManager` / explicit | **Done in 3E** |
| `Invoice.invoiceNumber` | `@unique` (global) | unchanged | **client-supplied** (`z.string().min(1)`) | **Deferred** |
| `Receipt.receiptNumber` | `@unique` (global) | unchanged | **client-supplied** | **Deferred** |
| `Booking.bookingNumber` | `@unique` (global) | unchanged | **client-supplied** | **Deferred** |
| `OwnershipContract.contractNumber` | `@unique` (global) | unchanged | **client-supplied** | **Deferred** |
| `Payment.paymentNumber` | `@unique` (global) | unchanged | `generatePaymentNumber` exists but is **dead code** | **Deferred** |
| `JournalEntry.entryNumber` | `@unique` (global) | unchanged | `generateJournalNumber` (global, by design) | **Deferred** |
| `Holding.code` | `@unique` (global) | unchanged | client-supplied | **Deferred** |
| `HsnCode.code`, `HoldingType.name` | `@unique` (global) | unchanged | — | **Not tenant-owned** (shared reference data) |
| `Organization.slug`, `User.email`, `City(name,state)` | global | unchanged | — | **Not tenant-owned** / platform |
| `CompanySettings.tenantId` | `@unique` | unchanged | — | Correct as-is |

### Why all five deferred

Preflight against the disposable clone (read-only):

| Number | rows | NULL tenant | dup within tenant |
|---|---|---|---|
| `Invoice.invoiceNumber` | 1 | 0 | 0 |
| `Receipt.receiptNumber` | 0 | 0 | 0 |
| `Booking.bookingNumber` | 1 | 0 | 0 |
| `OwnershipContract.contractNumber` | 0 | 0 | 0 |
| `Payment.paymentNumber` | 0 | 0 | 0 |
| `JournalEntry.entryNumber` | 0 | 0 | 0 |
| `Holding.code` | 1 | 0 | 0 |

Data is clean, so this is **not** blocked by data. The blocking dependency is:

> **`tenantId` is still nullable on all 23 tenant-owned models.** A
> `@@unique([tenantId, <number>])` index treats NULLs as *distinct* in Postgres,
> so for any NULL-tenant row it enforces nothing — it would be **partial
> protection presented as complete**, and a NULL-tenant duplicate number would
> still slip through.

The brief says to defer exactly this case rather than implement partial
protection. Per-model gates on a **product decision** that has not been
recorded: should `INV-0001` be per-tenant or globally sequential? Both are
defensible; the answer changes the constraint and the UI.

Note also that four of these numbers are **client-supplied**, so there is no
server generator to make concurrency-safe. The database constraint is the only
guard, which is another reason to get the decision right before changing it.

---

## E. Database and migration results

| Question | Answer |
|---|---|
| Production DB contacted | **NO** |
| Production DB modified | **NO** |
| Disposable clone used | **YES** (`hms_3i_clone`, `hms_3h_clone`) |
| Migrations created | **none** |
| Existing IDs / business numbers changed | **NO** |
| Backup byte-identical | **YES** (`hms_backup.dump` verified unchanged; 0 git changes) |
| Records deleted / merged / reassigned | **NONE** |

---

## F. Verification results

| Check | Result |
|---|---|
| Full test suite | **296 passed / 26 files** (3H: 284 / 24) |
| TypeScript | clean |
| Prisma validate / generate | valid / Prisma Client v7.4.0 |
| Production build | compiled successfully |
| Lint `src/app/api` + `src/lib` | **155 (123 errors, 32 warnings)** — identical to the 3H baseline, **no new debt** |
| Route inventory | 1 unscoped route (`cron/cleanup`, approved), 0 unexpected |
| Tenant-integrity verifier | **0 violations** (23 tables, 34 relationships) |
| Clone rehearsal | **PASS**, business data unchanged, backfill idempotent |
| Business-number preflight | 0 duplicates, 0 NULL tenants (read-only) |
| Backup immutability | unchanged |
| Secret/backup hygiene | 0 `.env`/key/credential files in the diff |

**Pre-existing vs new failures:** no new failures. As in Phases 3G and 3H, one
full-suite run failed with `timeout exceeded when trying to connect` — a
transient container connection timeout; the immediately following run passed
26/26. Reported, not suppressed. A separate ordering fragility in
`slice4-relations.test.ts` (missing payable ledger) surfaced once and was fixed
by making the fixture self-healing rather than by loosening the assertion.

---

## G. Remaining blockers

| # | Blocker | Risk | Next action |
|---|---|---|---|
| 1 | **`tenantId` nullable on all 23 models** | A missed stamp yields an invisible row, not an error | Prove every write path, then migrate in model groups with a verifier gate |
| 2 | **Business numbers globally unique + no product decision** | Second tenant cannot use `INV-0001` | Record the per-tenant vs global decision, then scope per (1) |
| 3 | **~15 list routes return unasserted nested relations** (3H) | Cross-tenant children could be embedded | Add `assertTenantOwnedTree` per route |
| 4 | **No composite tenant FKs** | Cross-tenant references possible; only detected post-hoc | Blocked on (1) and on adding `UNIQUE (tenantId, id)` to ~20 parents |
| 5 | **`tenantTx` still receives the raw client** | Depends on caller discipline | Prisma 7 extension that binds the tenant at creation |
| 6 | **FK ownership not verified on every route** | `assertTenantReferences` may be missing on some routes | Audit call sites; add a static guard |
| 7 | **No active-tenant selection** | Multi-membership users blocked | Separate phase |
| 8 | **3G: CDN purge + 87 quarantined files + 33 orphaned refs** | Legacy exposure may persist at the edge; KYC reconciliation outstanding | Operator host/deployment access required |

---

## H. Readiness decision

**Can a second tenant be onboarded safely after Phase 3I?**

# NO

The evidence does not support onboarding. Blockers 1–4 are structural and
independent of this phase:

- A row can still be written with **no tenant at all**, and would then be
  invisible to tenant-scoped queries. That alone is disqualifying.
- Two tenants cannot yet share conventional document numbers, and no product
  decision exists.
- Nothing at the database layer prevents a cross-tenant reference.
- Roughly fifteen list routes return nested relations without an ownership
  assertion.

Phase 3I closed the write sites that produced NULL-tenant rows and added a
static guard so they cannot silently return. That is necessary, not sufficient.

**Do not onboard a second tenant until an end-to-end tenancy-readiness review
closes blockers 1–4.**