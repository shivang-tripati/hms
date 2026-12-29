# Tenant Isolation — Phase 3E (Integrity, Raw Transactions, Platform Exceptions)

Status: **Slices 1, 2, 4 and the Ledger portion of 5/7 are complete and verified.**
Slices 3, 6, 7 (documents) and 8 are **partially or wholly deferred** — see
[Deferred work](#deferred-work).

HMS is **still not fully tenant-safe.** Second-tenant onboarding remains
**BLOCKED**; see [§9](#9-why-second-tenant-onboarding-is-still-blocked).

Prerequisites: `tenancy-isolation-3d.md`, `tenancy-isolation-3b.md`.

---

## 1. Executive summary

Phase 3D reported the journal path as "the weakest link" and treated the raw
transaction client as a documented limitation. Verifying that claim against the
actual repository showed it was materially understated:

| Claim in 3D | Reality found in 3E |
|---|---|
| "3 of 4 journal call sites pass a raw transaction client" | **All 3 of the 3 production call sites did.** Journal entries and every journal line were written with `tenantId = NULL`. |
| "10 of 16 transactions are documented as platform exceptions" | **10 of 16 used the raw client with no tenant predicate and were not classified at all**, including every unscoped `update`/`delete` on financial documents. |
| "1 unscoped route (`cron/cleanup`)" | Correct, but `migrate-hack` was also fully unauthenticated, was allow-listed as a known gap, and performed a cross-tenant `updateMany`. |
| Nested reads "financial routes only" | Still true. ~40 other routes use `include`/`_count` unasserted. |
| — | **Not previously known:** a second tenant physically could not function, because `Ledger.code` was globally unique. |

Three genuine cross-tenant defects were found and fixed, one of which
(`migrate-hack`) was an unauthenticated endpoint.

---

## 2. Slice 1 — Journal path is now tenant-scoped

### What changed

`src/lib/accounting.ts`:

- `createInvoiceJournal`, `createReceiptJournal`, `createPaymentJournal` now
  require `(entityId, tx: TenantScopedDb, ctx: TenantContext)`. The `tx: any =
  prisma` default is gone.
- `TenantScopedDb` carries `organizationId`/`kind`, which a raw Prisma
  transaction client does not. **Passing `rawTx` is now a compile error**, not a
  review-time hope. Every call site was forced to change by the compiler.
- Parent lookups use the scoped client, so a foreign invoice/receipt/payment id
  is not found and the helper throws `TenantScopeError`.
- **Journal lines are stamped explicitly.** The scoped delegate only forces
  `tenantId` onto root `data`, never onto nested `lines.create`. That gap is why
  every `journal_lines.tenantId` was NULL. `journalLines()` now stamps each one.
- `SystemAccountManager.getAccounts` is called with the scoped client **and** an
  explicit tenant id.
- `createPaymentJournal` no longer dereferences `payment.vendor.name`
  unguarded; it fails with an actionable message.

### Concurrency

`generateJournalNumber` is a read-then-write, so two simultaneous postings can
pick the same number. `createJournalEntry` catches `P2002` and retries up to 5
times, turning a user-visible 500 into a bounded retry. The globally unique
index remains the real guarantee.

### Global sequence — stated, not accidental

`generateJournalNumber()` now takes **no client argument**, deliberately. Its
lookup must span tenants because `JournalEntry.entryNumber` is globally
`@unique`; passing a scoped client would silently let tenant B compute
`JE-2026-00001` and collide. Removing the parameter makes the global scope
impossible to change by accident. It is documented as the one intentional
global read in the journal path, and it touches no business data.

### Tests — `tests/int/journal-tenancy.test.ts` (9)

Two synthetic tenants; each asserts cross-tenant refusal **and** that nothing was
written, plus entry/line stamping, balance preservation, per-tenant client
ledgers, and per-tenant system accounts.

---

## 3. Slice 2 — Raw transaction access

### Closed

All 10 previously-unscoped `$transaction` callbacks now run on `tenantTx`:
`invoices/[id]` (PUT + DELETE), `receipts/[id]` (DELETE), `clients/[id]`,
`holdings/[id]`, `holdings/[id]/inspections`, `tasks/[id]/executions`,
`tasks/[id]/review`.

### A route with no tenant context at all

`POST /api/tasks/[id]/executions` called `auth()` and then
`tx.task.findUnique({ id: parsed.taskId })` — a **client-supplied id with no
tenant filter**, then wrote a `TaskExecution`. Tenant A could execute and mutate
Tenant B's task. It now calls `requireActiveTenant()` and uses the scoped client.

This route was invisible to the Phase 3C route inventory because that inventory
classified *authentication*, not tenant scoping.

### Architecture guard — `tests/static/no-raw-transaction.test.ts` (5)

Fails if a tenant-owned route gains a `$transaction` on an unscoped callback,
if a journal helper is called with a raw client, if `migrate-hack` reappears, or
if `cron/cleanup` regains its fail-open condition.

### Honest limitation

`tenantTx(rawTx, ctx)` takes the raw client, so a caller could keep both. The
defence is now compile-time (`TenantScopedDb` is structurally distinct) plus the
static guard — **not** impossible. The raw client is still handed to
`tenantTx`; it is no longer handed to business logic.

---

## 4. Slice 4 — Platform exception and migration endpoint

### `migrate-hack` — REMOVED

This was the worst defect in the codebase:

- **No authentication whatsoever** on a `GET` route.
- Created ledgers and vendors with `tenantId = NULL`.
- Ended with `holding.updateMany({ where: { vendorId: null }, data: { assetType: "OWNED" } })`
  — an unscoped mass update across **every tenant**.
- Was explicitly allow-listed in the static route inventory as a known gap.

**Justification for removal over restriction:** it is a one-shot data migration
that has already run. The real backup contains **0 ownership contracts**, so it
had nothing to migrate; it is pure attack surface. Removal changes no records.
`tests/static/route-auth-map.test.ts` and the new architecture guard both assert
it cannot return.

### `cron/cleanup` — now fails closed

The old check was `if (cronSecret && authHeader !== ...)` — an `&&` that
**silently skipped authentication whenever `CRON_SECRET` was unset**. A
deployment that forgot the variable exposed an unauthenticated cross-tenant
mutation endpoint. It now returns 401 when the secret is missing, matching
`cron/maintenance` and `cron/test`.

Its predicates were audited and are safe: every write is either keyed by ids
collected from a read, or carries `tenantId: { not: null }`.

### Still unauthenticated

`POST /api/upload` remains a known gap (pre-existing, unchanged here).

---

## 5. Slice 5 / 7 — Ledger codes are now unique per tenant

### The blocker

`Ledger.code` was globally `@unique`. System accounts (`SYS-SALES`, `SYS-CASH`)
are **tenant-owned rows**, so every tenant needs the same codes. Under the global
index a second tenant's system-account INSERT failed with `P2002` — **journal
posting was impossible for any tenant but the first.** This was not theoretical;
it surfaced as a test failure and was diagnosed from it.

### Migration — `prisma/migrations/20261016090000_ledger_code_per_tenant/`

Drops both historical unique indexes on `code` (`Ledger_code_key` **and**
`ledgers_code_key` — the real one is the latter, from the original table
creation) and creates `UNIQUE (tenantId, code)`.

- **Pre-check run on a disposable clone of the real backup:**
  `SELECT tenantId, code, count(*) … HAVING count(*) > 1` returned **0 rows**.
- Inserts/updates/deletes: **none**. Only the uniqueness rule changes.
- Verified by full rehearsal on the restored backup — see [§8](#8-verification).

### Consequences, stated plainly

- With `tenantId` still nullable, Postgres treats NULLs as distinct, so
  NULL-tenant ledgers are not deduplicated by the index. The integrity verifier
  reports those as `NULL_TENANT_ID`; tightening is Slice 6.
- Relaxing global uniqueness means two ledgers in the **same** tenant could in
  principle share a code. `getOrCreateClientLedger` derives codes from the last
  6 characters of a cuid, which is collision-prone. Tightening this is Slice 7
  follow-up.
- `SystemAccountManager` now **fails closed** without a tenant id instead of
  writing an unowned ledger.

### Data-integrity hazard found while doing this

Every `tenantId` foreign key is **`ON DELETE SET NULL`**:

```
ALTER TABLE "ledgers" ADD CONSTRAINT "ledgers_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE SET NULL
```

**Deleting a tenant organization silently strips tenant ownership from every row
it owned**, leaving rows that tenant-scoped queries cannot see but global
queries can. This is how orphaned ledgers accumulated in the test database and
broke a backfill replay.

Not changed here: `SET NULL` → `RESTRICT` is the safer semantic (refuse to
delete a tenant that still owns data), but it is a behaviour change affecting
tenant deletion, and belongs in its own reviewed migration with its own
rehearsal. **This is a live hazard and is listed as an open risk.**

---

## 6. Slice 3 — Nested reads: NOT COMPLETED

~40 routes use `include`, nested `select`, `_count`, `groupBy` or `aggregate` on
tenant-owned models. `assertTenantOwnedTree` is adopted on the financial routes
only (unchanged from 3D). The remaining routes were **inventoried but not
migrated** — this slice is deferred, not done.

`_count` and aggregates remain unasserted: they are integers with no `tenantId`
to check. Phase 3D's `assertCountsTenantOwned()` is still a documented no-op.

---

## 7. Slice 6 — Write paths and `NOT NULL`: NOT COMPLETED

`tenantId` is **still nullable on all 23 tables.** No `NOT NULL` migration was
added, and none should be until the nested-read and remaining write-path gaps
are closed. Applying it now would convert a silent leak into a hard outage on
any path that forgets to stamp.

Write paths stamped during 3E: the three journal helpers, `SystemAccountManager`,
`invoices`/`receipts`/`payments`/`clients`/`holdings`/`tasks` route writes.
Still unverified: imports, bulk ingestion, and the remaining untested routes.

---

## 8. Verification

| Check | Result |
|---|---|
| `npm test` | **225 passed / 21 files** (baseline was 207 / 19) |
| `npx tsc --noEmit` | clean |
| `npm run build` | compiled successfully |
| `npx prisma validate` | valid |
| `npx prisma generate` | Prisma Client v7.4.0 generated |
| ESLint `src/app/api` + `src/lib` | **155 problems (123 errors, 32 warnings)** — down from the 166 (133/33) Phase 3D baseline |
| Route inventory | 1 unscoped route (`cron/cleanup`, approved), 0 unexpected |
| Architecture guard | 5/5 — no raw transaction access |
| Rehearsal on disposable clone of `hms_backup.dump` | **PASS**, 0 tenant-integrity violations, source dump verified unchanged |
| Journal adversarial tests | 9/9 |
| Prisma migrations | 10 applied |

New tests: `tests/int/journal-tenancy.test.ts` (9),
`tests/static/no-raw-transaction.test.ts` (5).

**Production was never contacted.** Every database operation ran against
`hms_test` (`localhost:5433`) or a disposable rehearsal clone restored from the
tracked backup. The backup file was verified byte-identical after the rehearsal.

---

## Deferred work

| Slice | State | What remains |
|---|---|---|
| 1 — journals | **done** | — |
| 2 — raw transactions | **done** (compile-time + static guard) | Make the raw client unreachable, not merely unused |
| 3 — nested reads | **deferred** | ~40 routes; `_count`/aggregates; relation filters |
| 4 — platform/migration | **done** | `POST /api/upload` still unauthenticated |
| 5 — composite FKs | **partial** | Only the Ledger unique key added. **No composite FKs** preventing cross-tenant references |
| 6 — write paths / NOT NULL | **deferred** | `tenantId` still nullable everywhere |
| 7 — business numbers | **partial** | Ledger codes decided and migrated. Invoice/receipt/booking/payment/journal numbers remain **globally unique** — decision not approved |
| 8 — active tenant | **not started** | No tenant id in JWT or session; no selector |

---

## 9. Why second-tenant onboarding is still blocked

HMS must not onboard a second tenant until, at minimum:

1. **Cross-tenant FKs are still possible.** Nothing at the schema level prevents
   a cross-tenant reference. The verifier detects it after the fact.
2. **`tenantId` is nullable.** A missed stamp yields an invisible row rather than
   an error.
3. **~40 routes return unasserted nested children** (Slice 3).
4. **`ON DELETE SET NULL` orphans rows** on tenant deletion (see §5).
5. **Business numbers are globally unique.** Tenant B cannot use invoice number
   `INV-0001`. No product decision has been recorded.
6. **No active-tenant selection.** A user with two memberships gets
   `AmbiguousTenantMembershipError` — a safe refusal, but not a feature. There is
   no tenant id in the JWT or session.

---

## 10. Remaining risks

1. **`ON DELETE SET NULL` on all 23 `tenantId` FKs** — highest risk. Tenant
   deletion silently orphans data.
2. **`tenantTx` still receives the raw client.** Bypass is prevented by types and
   a static test, not by construction.
3. **Nested-read coverage is partial** (~40 routes).
4. **No composite FKs.**
5. **Business-number uniqueness unresolved** for all documents.
6. **No tenant in session/JWT.**
7. **`generateJournalNumber` is a global read-then-write**, mitigated by retry
   on `P2002`, not by a database sequence.