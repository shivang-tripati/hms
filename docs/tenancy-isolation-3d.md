# Tenant Isolation — Phase 3D (Integrity, Nested Reads, Transactions)

Status: **code complete, rehearsal verified**. HMS is *not yet fully tenant-safe* —
see [What is still not safe](#what-is-still-not-safe).

Prerequisite docs: `tenancy-isolation-3b.md` (Phase 3C route scoping).

---

## 1. What Phase 3D added

| Slice | Deliverable | File |
|---|---|---|
| 1 | Tenant integrity verifier (5 checks) | `scripts/tenancy-integrity.ts` |
| 1 | Verifier wired into rehearsal + verify tooling | `scripts/rehearse-tenancy.ts`, `scripts/db-verify.ts` |
| 2 | Nested relation read assertion | `src/lib/tenancy/nested.ts` |
| 3 | Tenant-scoped transaction client | `tenantTx()` in `src/lib/tenancy/repository.ts` |
| 4 | Background/write-path audit | this document |
| 5 | Seed + system-account tenant stamping | `scripts/seed-test.ts`, `src/lib/system-accounts.ts` |
| 6 | `NOT NULL` readiness assessment | [§6](#6-not-null-readiness) |

---

## 2. Slice 1 — tenant integrity verifier

Read-only. Runs five checks over every tenant-owned table and every
tenant-to-tenant relationship:

| Code | Meaning |
|---|---|
| `NULL_TENANT_ID` | A tenant-owned row has no `tenantId` |
| `UNKNOWN_TENANT` | `tenantId` does not resolve to an `organizations` row |
| `NON_TENANT_OWNER` | Tenant row is owned by the platform/system org instead of itself |
| `CROSS_TENANT_FK` | A tenant-to-tenant FK points at another tenant |
| `UNTENANTED_PARENT` | A tenant row's parent is null while the schema requires one |

Design rules:

- **Read-only.** No writes, no locks, no DDL. Safe to run against a live replica.
- **Deterministic.** Findings are sorted; example ids are ordered by `id`, so
  repeated runs produce byte-identical output (required for the snapshot diff).
- **No business data in output.** Only `code`, `table`, `count`, and row ids /
  tenant ids. Names, amounts, GST numbers, addresses and documents are never
  emitted — the JSON snapshot is safe to commit.
- `count` is the true total. `recordIds` is a bounded sample (25) so a large
  legacy backlog cannot explode a report.

Coverage: **23 tenant-owned tables, 34 tenant relationships.**

Run it:

```bash
npm run db:verify -- verify --url <url>
npm run rehearse:tenancy -- --dump hms_backup.dump
```

### Real production clone result

```
tenant-owned tables checked .................. 23
tenant relationships checked ................. 34
violations ................................... 0
```

This is the result after restoring the real backup, closing the migration
history gap, and applying all repository migrations. **The existing data is
clean.** That is the precondition for considering `NOT NULL` and composite FKs —
not a proof that the application is safe.

---

## 3. Slice 2 — nested relation reads

**The gap:** `tenantDb(ctx).invoice.findFirst()` scopes the *root* row. It does
**not** scope `include`d relations. Prisma happily returns another tenant's
client, booking or holding if the FK points across.

`assertTenantOwnedTree(value, ctx)` walks the result and rejects any row whose
`tenantId` is not `ctx.organizationId`.

```ts
const invoice = await tenantDb(ctx).invoice.findUnique({
  where: { id },
  include: { client: true, booking: { include: { holding: true } } },
});
assertTenantOwnedTree(invoice, ctx);   // throws TenantScopeError on any leak
```

`findTenantOwnedTreeViolations(value, ctx)` is the non-throwing variant used by
tests; it returns `{ path, tenantId, model }` so the offending branch is
identifiable (`$.client`, `$.items[0].hsnCode`, …).

Adopted on the financial read paths:

- `GET /api/invoices`, `GET /api/invoices/[id]`
- `GET /api/invoices/[id]/print`
- `GET /api/receipts`, `GET /api/receipts/[id]/print`
- `GET /api/reports/gst`

### Limits — stated plainly

- **`_count` and nested aggregates are NOT covered.** They are integers with no
  `tenantId` to check. `assertCountsTenantOwned()` is intentionally a no-op with
  a comment saying so. Do not add a call to it expecting protection.
- A mixed-tenant tree is **reported, not hidden**. The request fails loudly
  rather than silently filtering children out, so it cannot mask a bug.
- Coverage is per-route, not global. Financial routes only. Other routes still
  need it — tracked in §7.

---

## 4. Slice 3 — tenant-scoped transactions

`tenantTx(rawTx, ctx)` applies the same enforcement as `tenantDb` but over a
Prisma transaction client, so the tenant predicate runs **inside** the
transaction and cannot go stale between validation and write.

```ts
await prisma.$transaction(async (rawTx) => {
  const tx = tenantTx(rawTx, ctx);
  const payment = await tx.payment.create({ data: parsed });   // tenantId stamped
  const inv = await tx.invoice.findFirst({ where: { id: parsed.invoiceId } });
  // ...
});
```

It throws `TenantScopeError` on a missing delegate, on a conflicting
`tenantId` in `data`, and on cross-tenant `update`/`delete` by guessed id.

### Two real bugs found and fixed

Migrating the call sites exposed unscoped reads **inside** transactions:

1. **`POST /api/clients`** looked up the `"Sundry Debtors"` group ledger with
   `tx.ledger.findFirst({ name: "Sundry Debtors", isGroup: true })` — no tenant
   filter. On a multi-tenant database it would adopt **another tenant's**
   group ledger as `parentId` for the new client's AR ledger. Now scoped, and
   the generated group code is namespaced per tenant.

2. **`POST /api/holdings`** read the location suggestion with
   `tx.locationSuggestion.findUnique({ id: suggestionId })` — no tenant filter.
   Tenant A could convert **Tenant B's** suggestion and claim it. Now scoped.

Transactions migrated: `clients`, `holdings`, `invoices`, `receipts`,
`accounting/payments`.

### Documented bypasses (intentional, not fixed)

- `POST /api/cron/cleanup` — platform-level maintenance. Uses the admin
  `SystemAccountManager`. See §7.
- `POST /api/migrate-hack` — legacy migration endpoint, no tenant-owned data.
- Nested writes the wrapper cannot reach (`invoice.items.createMany`) and the
  journal helpers (`createInvoiceJournal`, `createReceiptJournal`,
  `createPaymentJournal`) still receive `rawTx`. They are called with a freshly
  created, tenant-stamped parent id, but **they are not tenant-enforced**.
  Wrapping them requires a repository refactor — tracked in §7.

---

## 5. Slices 4 & 5 — audit and write paths

- **Raw SQL:** no application usage found. `$queryRaw` / `$executeRaw` appear
  only in documentation comments in the tenancy helpers.
- **System accounts:** `SystemAccountManager` accepted no tenant id, so seeded
  ledgers and payment ledgers were written with `tenantId = NULL` — invisible
  to the integrity checker. `tenantId` is now an optional parameter, and
  `scripts/seed-test.ts` stamps every generated ledger and account.
- **Test fixtures:** `tests/helpers/fixtures.ts` stamps the fallback payable
  ledger. The integrity checker now runs clean against seeded data.

---

## 6. `NOT NULL` readiness

**Not applied. Deliberately.**

Preconditions for `tenantId NOT NULL` on all 23 tables:

| Precondition | Status |
|---|---|
| No `NULL` tenant rows on a real clone | ✅ verified, 0 violations |
| Every write path stamps `tenantId` | ⚠️ **partial** — journal helpers and remaining routes still unscoped |
| No cross-tenant FKs | ✅ verified, 0 violations |
| Every FK path is tenant-scoped | ⚠️ **partial** — nested `include`/`select` are not |

Because write-path coverage is incomplete, adding `NOT NULL` now would convert
a *silent* leak into a *hard outage* on any path that forgets to stamp. That is
a worse failure mode for a production system than the leak it replaces.

**Recommended order:** finish §7, re-run the clone rehearsal, then introduce
`NOT NULL` one table group at a time, each as its own migration with a
pre-flight verifier gate.

---

## 7. What is still not safe

Do not treat HMS as fully tenant-isolated until these are closed:

1. **Nested reads are covered on financial routes only.** Every other route that
   uses `include`/`select` on tenant-owned models still returns unverified
   children. `assertTenantOwnedTree` should be adopted route by route.
2. **Journal helpers are not tenant-enforced** (`createInvoiceJournal`,
   `createReceiptJournal`, `createPaymentJournal` receive the raw transaction
   client).
3. **Raw `tx.<model>` is still reachable.** `tenantTx` wraps delegates; it
   cannot stop a caller from keeping `rawTx` and using it directly. This is a
   deliberate trade-off — removing access would break legitimate platform work —
   so it depends on reviewers applying the convention.
4. **`cron/cleanup` and `migrate-hack` run unscoped** by design. `cron/cleanup`
   must stay tenant-constrained in its WHERE clauses; it is allow-listed in the
   route inventory test, which will fail if any *new* unscoped route appears.
5. **No composite FKs.** Nothing at the schema level prevents a future write from
   creating a cross-tenant reference. The verifier detects it after the fact;
   it does not prevent it.
6. **`tenantId` is nullable.** A missed stamp produces a `NULL_TENANT_ID` finding
   rather than an error at the source.
7. **`_count` / aggregates are unasserted** in nested reads.

---

## 8. Verification

| Check | Result |
|---|---|
| `npm test` | **207 passed / 19 files** |
| `npx tsc --noEmit` | clean |
| `npm run build` | compiled successfully |
| `npx prisma validate` | valid |
| `npm run rehearse:tenancy -- --dump hms_backup.dump` | **PASS** (incl. 0 integrity violations on the real clone) |
| ESLint `src/app/api` + `src/lib` | 166 problems (133 errors, 33 warnings) — pre-existing, down 5 from the 171 baseline |
| Route inventory | 1 unscoped route (`cron/cleanup`, approved), 0 unexpected |

Test coverage added in 3D:

- `tests/int/tenancy-integrity.test.ts` — 12 tests. Each of the five violation
  types is detected; valid same-tenant data is clean; output is deterministic;
  the verifier is read-only; output contains no business values.
- `tests/int/nested-and-transactions.test.ts` — 14 tests. Cross-tenant guessed
  ids return not-found; a forged mixed-tenant tree is **reported** with its
  JSON path; `tenantTx` stamps on create, refuses cross-tenant update/delete,
  rejects a conflicting `tenantId`, and rolls back correctly.

---

## 9. Rollback

No migration was added in Phase 3D. Rollback is a source revert.

The two real fixes in §4 are behavioural only: `POST /api/clients` and
`POST /api/holdings` previously *succeeded* by borrowing another tenant's row.
On a single-tenant database they behave identically. On a multi-tenant database
the previous behaviour was a bug, so reverting it restores the bug.