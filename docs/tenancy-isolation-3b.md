# Phase 3B — Tenant Isolation Enforcement (Slice 0 + partial Slices 1–5)

> **Phase 3B is NOT complete.** Slice 0 is fully done. Slices 1–5 are partially
> done. Slices 6 and 7 are **deferred**. HMS is still not tenant-safe end to end
> (see §9 for the precise remaining gaps).
>
> **Phase 3C update:** all API routes that touch tenant-owned models now resolve
> a verified tenant and query through `tenantDb(ctx)`, except one documented
> platform-level job. 22 routes were migrated in Phase 3C (44 → 1 unscoped).

Companion documents: [`tenancy-model-inventory.md`](./tenancy-model-inventory.md),
[`tenancy-migration.md`](./tenancy-migration.md),
[`migration-safety.md`](./migration-safety.md).

---

## 1. Slice 0 — Immediate security gaps (COMPLETE)

### A. Document routes

| Route | Before | After |
|---|---|---|
| `/api/invoices/[id]/print` | **no auth**, global settings | session → verified tenant → tenant-scoped invoice fetch → tenant-scoped settings |
| `/api/receipts/[id]/print` | **no auth**, global settings | same |
| `/api/invoices/[id]/annexure` | **no auth**, global settings, global bookings/tasks | same, plus bookings and tasks are tenant-scoped |

`assertBelongsToTenant` (in `src/lib/tenancy/route.ts`) returns **404**, not 403,
for a record in another tenant, so the response never reveals that it exists.

`withErrorHandling` now maps an error carrying a numeric `status` to that status
(`src/lib/api-wrapper.ts`), so a missing membership is a 403 rather than a 500.

### B. GST report

`/api/reports/gst` previously scoped settings but queried invoices **globally**,
so another tenant's invoices appeared in this tenant's report and totals. The
invoice query now goes through `tenantDb(ctx).invoice.findMany`. Query
parameters cannot remove the predicate — the caller only supplies `status` and
`invoiceDate`.

### C. Adversarial tests

`tests/int/slice0-document-routes.test.ts` — two synthetic tenants (A, B),
one authorised user each, synthetic settings/invoices/receipts/items:
unauthenticated → 401; cross-tenant print/annexure → 404; non-member → 403;
GST report disjoint per tenant; spoofed `tenantId` query params ignored;
same-tenant document generation still works.

---

## 2. Slice 1 — Financial API inventory and threat model

Threat model per handler class:

| Class | Threat | Control applied |
|---|---|---|
| Document by id | Read another tenant's invoice | tenant-scoped `findUnique` → 404 |
| Financial list | Enumerate all tenants' invoices/receipts/payments | tenant-scoped `findMany` |
| Financial write | Attach another tenant's client/booking/vendor/ledger | `assertTenantReferences` before the write |
| Financial write | Update/delete another tenant's row by guessed id | `updateMany`/`deleteMany` with tenant in WHERE |
| Report | Totals inflated by another tenant | tenant-scoped aggregate |
| Settings | Read/mutate another tenant's identity | Phase 3A tenant-scoped repository |

Per-route status is in §5.

---

## 3. Slice 2 — Tenant-scoped financial APIs (PARTIAL)

Migrated in this slice:

- `/api/invoices` GET + POST — tenant-scoped list; **relationship validation**
  (client, booking, item bookings) before the write; `tenantId` stamped on the
  invoice **and on nested `invoiceItems`** (Slice 3).
- `/api/invoices/[id]` GET / PUT / DELETE — ownership verified through the
  tenant-scoped client; PUT validates new relationships; DELETE 404s on a
  foreign id.
- `/api/receipts` GET + POST — tenant-scoped list; validates client, invoice
  and cash/bank ledger; stamps `tenantId`; the paid-amount update is scoped to
  the tenant.
- `/api/accounting/payments` GET + POST — tenant-scoped list; validates vendor
  and both ledgers; stamps `tenantId`.
- `/api/reports/gst` — see §1B.

**Not yet migrated:** journal entries, ledgers, vendors, `accounting/reports/*`,
`billing/stats`, `reports/{clients,holdings,maintenance,overview,tasks}`,
`receipts/[id]` DELETE, `accounting/payments/[id]`.

Preserved unchanged: invoice/receipt/ledger calculations, `round2` rounding,
status transitions (`PAID` / `PARTIALLY_PAID`), journal balancing rules, journal
numbering (`JE-YYYY-NNNNN`), and audit logging.

---

## 4. Slice 3 — Tenant stamping (PARTIAL)

`tenantDb(ctx)` forces `tenantId` on `create`, `createMany`,
`createManyAndReturn`, `update*`, `upsert`. Rejected (not silently overridden)
when a caller supplies a conflicting `tenantId`.

Explicit stamping was added inside `$transaction` bodies for nested creates the
wrapper cannot reach: `invoice` + `invoiceItems` in `/api/invoices`, `receipt`
in `/api/receipts`, `payment` in `/api/accounting/payments`.

**`NOT NULL` was NOT added.** Blocking reasons, all verified:

1. 44 routes still create tenant-owned rows without stamping.
2. Nested creates outside `tenantDb` (`invoice.items.createMany`,
   `receipt.create`, `payment.create`) are not covered by the wrapper.
3. `scripts/seed.ts`, `cron/*`, `migrate-hack` and test fixtures still write
   tenant-owned rows unscoped.

---

## 5. Slice 4 — Cross-tenant relationship integrity (PARTIAL)

`src/lib/tenancy/relations.ts` validates references **through the tenant-scoped
client**, so a foreign id is indistinguishable from a missing one:

```ts
await assertTenantReferences(ctx, invoiceRelations({
  clientId, bookingId, itemBookingIds: items?.map(i => i.bookingId),
}));
```

Applied on: invoice create/update, receipt create, payment create.
Helpers exist for `receiptRelations` and `paymentRelations`.
`hsnCode` is treated as shared platform reference data and skipped.

Tests: `tests/int/slice4-relations.test.ts` — same-tenant accepted; foreign
client/booking/vendor/invoice/ledger rejected; probe messages identical for
"exists elsewhere" vs "does not exist"; shared models skipped.

### Known integrity gaps

* `Booking → Client` / `Booking → Holding` are **not** validated on booking
  writes (routes still unscoped).
* `JournalLine → Ledger` is not validated.
* `JournalEntry.sourceId` is untyped and undetectable.
* Nested `include` relations are **not** filtered by the root predicate — see §6.

---

## 6. Slice 5 — Prisma access enforcement (PARTIAL)

`tenantDb(ctx)` now wraps all 23 tenant-owned delegates via
`src/lib/tenancy/scoped-delegate.ts`. Shared reference delegates
(`city`, `holdingType`, `hsnCode`) and `user` are returned **unwrapped** and
stay globally readable, as intended.

**Enforced** (each covered by tests): `findMany`, `findFirst`, `findUnique`,
`findUniqueOrThrow`, `count`, `aggregate`, `groupBy`, `findManyAndCount`,
`create`, `createMany`, `createManyAndReturn`, `update`, `updateMany`,
`delete`, `deleteMany`, `upsert`.

`update` / `delete` / `deleteMany` put the tenant in the **WHERE** clause
(`updateMany` / `deleteMany` under the hood), so they are race-free rather than
read-then-write.

**Not enforced — do not rely on the wrapper for these:**

1. Nested `include` / `select` relations.
2. `$queryRaw` / `$executeRaw`.
3. `$transaction` (the wrapper passes through; the transaction client is raw).
4. Relations written inside a `$transaction` callback.
5. Any method not in the list above is passed through **unscoped**.

The unscoped `prisma` export remains for legacy callers and is **not safe** for
tenant-owned access.

### Static tripwire

`tests/int/slice4-relations.test.ts` statically scans every `route.ts` for
unscoped access to tenant-owned models and prints the inventory. It asserts the
Slice 0 routes are gone. Tighten the list as slices land; never loosen it
silently.

### Routes still unscoped (1, approved platform-level)

`tests/int/slice4-relations.test.ts` statically scans every `route.ts` for
unscoped access to tenant-owned models and **fails** if a route is neither
scoped nor on the approved list.

| Route | Justification |
|---|---|
| `cron/cleanup/route.ts` | Lifecycle maintenance with no session. Every write is additionally constrained by `tenantId`, and rows with a NULL tenant are **skipped and logged** rather than silently mutated. |

### Routes migrated in Phase 3C

`accounting/journal-entries*`, `accounting/ledgers*`, `accounting/vendors*`,
`accounting/payments/[id]`, `accounting/reports/{general-ledger,trial-balance,vendor-statement}`,
`billing/stats`, `bookings*`, `clients*`, `holdings*`, `receipts/[id]`,
`tasks*`, `inspections*`, `maintenance*`, `contracts*`, `advertisements*`,
`suggestions*`, `location-suggestions*`, `dashboard*`, `reports/tasks`.

`checkAvailability` (bookings) now takes the scoped client as its first
argument, so the overlap check is tenant-scoped too. The Phase 1
booking-availability tests were updated to build fixtures through the scoped
client — they now also prove the wrapper filters correctly.

`requireActiveTenant()` is called by every one of these handlers, so they also
became authenticated. `tests/static/route-auth-map.test.ts` was updated
deliberately for each posture change.

---

## 7. Slice 6 — Tenant context / session integration (DEFERRED)

Unchanged. `resolveTenantContextFromSession` still resolves the user's single
active tenant membership; a user with two memberships gets an explicit error
rather than a silent first-match. There is still **no tenant claim in the JWT**
and **no tenant selector**.

Backend contract is ready and tested; the UI/session integration is follow-up
work. Membership is re-read from the database on every request, so a revoked
membership takes effect immediately (there is no cached tenant claim to
invalidate).

---

## 8. Slice 7 — Business-number uniqueness (DEFERRED, decision recorded)

`invoiceNumber`, `receiptNumber`, `paymentNumber`, `bookingNumber`,
`contractNumber`, `entryNumber`, `Ledger.code` are all **globally** `@unique`.

Decision: **tenant-scoped uniqueness is the correct end state**, because two
tenants legitimately mint the same invoice number. But it must NOT be changed
before the generator and lookup paths are migrated, because:

* `entryNumber` is generated server-side by `generateJournalNumber`
  (`max+1` on a prefix), used by three journal call sites.
* `invoiceNumber` / `receiptNumber` / `paymentNumber` / `bookingNumber` /
  `contractNumber` are generated **client-side with `Math.random()`**
  (`src/components/finance/invoice-form.tsx:288`, `receipt-form.tsx:92`,
  `payment-form.tsx:65`, `booking-form.tsx:114`, `contract-form.tsx:267`).
  There is no server-side generator to make concurrency-safe.

So: **no migration applied in this phase.** Recorded as a prerequisite for
onboarding a second real tenant — a future tenant will collide on business
numbers. Not weakening any constraint.

---

## 9. What is and is not tenant-isolated

**Route reads/writes:** every API route that touches a tenant-owned model now
resolves a verified tenant and queries through `tenantDb(ctx)`, except
`cron/cleanup` (approved platform-level, §6).

**Still NOT guaranteed:**

1. **Nested `include` / `select` relations are not filtered.** Scoping the root
   model does not scope `include: { items: true }`. A document's children are
   assumed to share its tenant. This is enforced for *writes* by
   `assertTenantReferences`, but **not verified for reads**.
2. **`$transaction` bodies are not wrapped.** Routes that use
   `prisma.$transaction(async (tx) => ...)` stamp `tenantId` explicitly and
   pre-validate relationships, but the `tx` client itself is raw.
3. **Raw SQL is unscoped** (`$queryRaw` / `$executeRaw`).
4. **Cross-tenant relationship integrity is not proven for existing rows.** The
   Phase 1 verifier checks orphan FKs, not "child and parent share a tenant".
5. **`tenantId` is still nullable.** The app stamps it on migrated paths, but
   `scripts/seed.ts`, `scripts/migrate-hack` and some nested writes can still
   produce NULL rows, so `NOT NULL` is not applied.
6. **No tenant claim in the JWT** and no tenant selector (Slice 6 deferred).
7. **Business numbers remain globally unique** (Slice 7 deferred) — a second
   real tenant will collide.
8. `src/lib/db.ts` still exports the unscoped `prisma`. It is not safe for
   tenant-owned access.

**Overall: HMS is much closer to tenant-safe but is NOT yet tenant-safe.**
The honest statement is: *top-level reads and writes are tenant-filtered;
nested relations, transactions, raw SQL and legacy data integrity are not.*

---

## 10. Migrations added in Phase 3B

**None.** Phase 3B is entirely application-layer enforcement. No schema, no
data and no migration file changed, so data preservation is unchanged and the
Phase 1 verifier baseline remains valid (`npm run rehearse` and
`npm run rehearse:tenancy` both PASS, source dump untouched).

---

## 11. Recommended next phase

**Phase 3D — close the remaining structural gaps.** In order:

1. **Nested-relation scoping.** Either extend the wrapper to filter `include`
   trees, or add a post-read assertion that every returned tenant-owned child
   shares the parent's `tenantId`. This is the largest remaining correctness gap.
2. **Transaction-scoped helper.** A `tenantTx(tx, ctx)` that re-applies the
   predicate inside `$transaction`, so routes stop hand-stamping `tenantId`.
3. **Cross-tenant integrity verification.** Extend the Phase 1 verifier to
   assert "child and parent share a tenant" for
   booking→client/holding, invoice→client/booking, receipt→invoice/ledger,
   payment→vendor/ledger, journalLine→journalEntry/ledger. Run it against a
   production clone *before* adding any composite FK.
4. **Job and script paths.** Stamp `tenantId` in `cron/*`,
   `scripts/seed.ts`, `migrate-hack`, and any import path; then apply
   `NOT NULL` in a reviewed migration with a rehearsal.
5. **Slice 7 — business-number uniqueness.** Convert the five
   `Math.random()` client generators to a server-side, concurrency-safe,
   tenant-scoped generator, then migrate the unique constraints. **Must happen
   before tenant #2.**
6. **Slice 6 — session tenant claim + selector**, so a multi-tenant user can
   operate without ambiguity.