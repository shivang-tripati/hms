# Tenancy Migration (Phase 2)

How the legacy HMS business became the first tenant, and how to rehearse,
verify and roll it back.

Companion documents:
[`tenancy-model-inventory.md`](./tenancy-model-inventory.md) (what is
tenant-owned) and [`migration-safety.md`](./migration-safety.md) (the Phase 1
verification tooling).

---

## 0. Phase 3A — CompanySettings isolation

> Phase 3A isolates **CompanySettings only**. The application is still **not**
> tenant-isolated. See §8.1 for what is and is not covered.
>
> **Phase 3B (Slice 0 + partial 1–5)** additionally protects the three document
> routes, the GST report, and the invoice/receipt/payment paths. Slices 6 and 7
> are deferred and 44 routes remain unscoped. Full detail:
> [`tenancy-isolation-3b.md`](./tenancy-isolation-3b.md).

### 0.1 One settings row per tenant

`company_settings.tenantId` is now **unique**
(`20261015110000_company_settings_tenant_unique`). A tenant can have exactly one
settings row; many tenants can each have their own.

The migration checks the invariant *before* creating the index and aborts,
listing the offending tenant ids, if duplicates already exist. It never deletes
or merges rows. The legacy row keeps its id
(`cmox3hyil000007nwatnk9m9p`) and every business value.

`tenantId` stays nullable: Postgres treats NULLs as distinct in a unique index,
so unscoped rows remain possible until the application writes `tenantId` on
every insert (Phase 3B).

### 0.2 Trusted tenant-context contract

Four distinctions, all resolved server-side:

| Concept | API | Source of truth |
|---|---|---|
| Authenticated identity | `resolveTenantContextFromSession(session)` | `auth()` — `session.user.id` only |
| Verified membership | `resolveTenantContext(userId)` | `organization_memberships` + `organization.type=STATUS=ACTIVE` |
| Active tenant | same as membership, today | one active tenant ⇒ resolved; many ⇒ explicit error |
| Platform-level work | `tenantContextFromRecord(tenantId, label)` | the record's own `tenantId` |

Contexts carry a non-exportable brand. `tenantDb("some-id")` is both a compile
error and a runtime error, so a client-supplied tenant id cannot become
authorization. Nothing in `context.ts` reads headers, query params, cookies or
request bodies.

Error contract: `NotAuthenticatedError` (401), `NoTenantMembershipError`,
`AmbiguousTenantMembershipError`, `NotATenantError`, `OrganizationNotActiveError`
(403), `TenantScopeError` (404 for a cross-tenant id).

**Integration status:** there is no tenant claim in the session and no tenant
selector, so "active tenant" is always the user's single tenant membership. A
user with two memberships gets an error, not a silent choice. Connecting this to
a tenant selector is Phase 3B work.

### 0.3 Tenant-aware database helper

`src/lib/tenancy/repository.ts` exposes `tenantDb(ctx, db?)` with a single
tenant-scoped delegate:

| Operation | Tenant handling |
|---|---|
| `findUnique` | implemented over `findFirst` with `id + tenantId`; a foreign id returns `null` |
| `findFirst` | tenant merged into `where`; a caller-supplied mismatched `tenantId` **throws** |
| `create` | `tenantId` forced to the context; a mismatched value throws |
| `update` | `updateMany({ id, tenantId })`; 0 rows ⇒ `TenantScopeError` (race-free) |
| `delete` | `deleteMany({ id, tenantId })`; 0 rows ⇒ `TenantScopeError` |
| `upsert` | keyed on `tenantId`, so it cannot cross tenants nor duplicate |

Shared vs tenant-owned models are declared in `src/lib/tenancy/models.ts`
(`TENANT_OWNED_MODELS`, `SHARED_MODELS`, `IDENTITY_MODELS`, `classifyModel`).
Unknown models return `"unknown"` rather than being guessed as shared.

**Documented bypasses / unsupported**

1. Only `companySettings` is covered; all other models still need the unscoped
   client (Phase 3B).
2. Nested `include`/`select` relations are **not** filtered by a root `where`.
3. `$queryRaw` / `$executeRaw` are not exposed.
4. Interactive `$transaction` is not wrapped — use the unscoped client and
   re-apply the predicate.
5. The unscoped client remains exported for existing code and is **not safe**
   for tenant-owned access.
6. Scoping is data isolation, not authorization.

### 0.4 CompanySettings call sites migrated

**Before: 9 unscoped accesses. After: 0.**

| Call site | Before | After |
|---|---|---|
| `api/settings/route.ts` GET ×2 | `findFirst()` + `create()` | `initializeTenantSettings(ctx)` |
| `api/settings/route.ts` PUT ×3 | `findFirst()` / `update()` / `create()` | `tenantDb(ctx)` update-or-create |
| `api/reports/gst/route.ts` | `findFirst()` | `tenantDb(ctx).companySettings.findFirst()` |
| `api/invoices/[id]/print` | `findFirst()` | `tenantDb(await tenantContextFromRecord(invoice.tenantId))` |
| `api/receipts/[id]/print` | `findFirst()` | `tenantDb(await tenantContextFromRecord(receipt.tenantId))` |
| `api/invoices/[id]/annexure` | `findFirst()` | `tenantDb(await tenantContextFromRecord(invoice.tenantId))` |

`src/lib/tenancy/legacy.ts` still uses `companySettings.findMany()` — it is the
**platform-level** legacy-identity resolver and is documented as such.

#### Behaviour changes (deliberate)

* **`/api/settings` now requires a session.** It previously had **no**
  authentication on GET *or* PUT, so anyone could read and rewrite the company
  identity. This closes a critical Phase 0 gap and is the reason the posture map
  in `tests/static/route-auth-map.test.ts` moved from `"none"` to `"manual"`.
* **No fabricated identity for new tenants.** The old auto-create path wrote the
  legacy company's real GST/PAN/bank details into whatever row it created. A new
  tenant now gets a bare row with only `companyName`, derived from its own
  organization name. Nothing else is invented.
* `PUT` ignores client-supplied `id` and `tenantId`.
* The three document routes remain unauthenticated (unchanged behaviour) but now
  render the *document's own tenant's* settings. That is data scoping, not
  authorization — see §8.1.

### 0.5 Migration

`20261015110000_company_settings_tenant_unique` — additive, adds one unique
index, guarded by a pre-check. Verified by
`npm run rehearse:tenancy`, which now also asserts cardinality, the index, and
that the legacy settings id survived.

---

## 1. Legacy tenant identity

The legacy tenant is **derived from the existing `company_settings` row**, not
hard-coded. Verified on a clone restored from the repository's production
backup (`hms_backup.dump`):

| Field | Value |
|---|---|
| `companyName` | `Supreme Media Advertising` |
| `gstNo` | `16BBSPB2699J1Z4` |
| `panNo` | `BBSPB2699J` |
| `state` | Tripura |
| `bankName` | State Bank Of India (SBI) |
| `accountNumber` | `36369322514` |
| `website` | `www.suprememedia.co.in` |

Resolved organization:

| Field | Value |
|---|---|
| `id` | `cmox3hyil000007nwatnk9m9p` (== the `company_settings.id`) |
| `name` | `Supreme Media Advertising` |
| `slug` | `supreme-media-advertising` |
| `type` | `TENANT` |
| `status` | `ACTIVE` |
| `parentId` | `null` (direct tenant) |

**On the "conflicting company identities" concern:** no conflict exists. The
value stored in the production `company_settings` row is identical to the
`companyName` default in `prisma/schema.prisma` (`"Supreme Media Advertising"`).
The apparent conflict in the earlier audit came from the *ledger* constants —
`src/lib/system-accounts.ts` uses `SYS-SALES`/`Sales`, while the unused
`src/lib/types.ts` block still declares `SALES-001`/`Sales A/c`. That is dead
code, not a company-identity conflict, and it was left untouched.

### How the identity is derived

`src/lib/tenancy/legacy.ts` and the backfill migration use the same algorithm:

1. Require **exactly one** `company_settings` row.
2. Reject if `companyName` is blank or produces no slug.
3. Slug = lowercase, accents stripped, non-alphanumerics collapsed to `-`.
4. Organization `id` := that row's `id` (deterministic and stable).
5. `type` = `TENANT`, `parentId` = `null`.

Ambiguity is a hard failure, never a guess.

---

## 2. Migration ordering

Two migrations, deliberately separated so the expand step and the data step can
be verified independently.

| # | Migration | What it does |
|---|---|---|
| 1 | `20261015100000_add_tenancy_foundation` | 3 enums, 2 tables, 23 nullable `tenantId` columns, 23 indexes, 26 foreign keys, 1 CHECK constraint. **Reads no existing data.** |
| 2 | `20261015100100_backfill_legacy_tenant` | Creates the legacy tenant, creates memberships, backfills all 23 tables, then verifies. |
| 3 | `20261015110000_company_settings_tenant_unique` | **Phase 3A.** Pre-checks the one-row-per-tenant invariant, then adds `company_settings_tenantId_key`. Aborts on duplicates; never deletes or merges. |

Classic expand-and-backfill. `tenantId` is **nullable** in both; see §8 for why
it is not tightened to `NOT NULL` yet.

### Verified migration sequence on a restored clone

The repository backup contains only 2 of the 8 migrations. `migrate deploy`
closes the gap deterministically:

```
recorded in the dump (2):
  20260508142819_init_fresh_start
  20260508222931_latest_feature_and_fix
applied by migrate deploy (6):
  20260510130626_add_ledger_isactive_path_level
  20260511065055_update_hoarding_enum
  20260511214449_add_maintenance_fields
  20260512181054_add_city_to_settings
  20261015100000_add_tenancy_foundation
  20261015100100_backfill_legacy_tenant
```

Do not skip the `migrate deploy` step on a restored dump: restoring it leaves
the database 4 migrations behind the schema.

---

## 3. Backfill behaviour

* Only `UPDATE ... SET "tenantId" = <legacy id> WHERE "tenantId" IS NULL`.
* No `DELETE`, no re-create, no `TRUNCATE`, no business value is written.
* Primary keys are untouched.
* Explicit reviewed list of 23 tables — **not** a blanket sweep across tables.
* Tables deliberately excluded: `cities`, `holding_types`, `hsn_codes`
  (shared reference) and `users` (identity).
* The migration ends with a verification block that aborts the whole
  transaction if **any** tenant-owned row is still `NULL`.

### Failure modes (all abort loudly)

| Situation | Behaviour |
|---|---|
| 0 `company_settings` rows **and** no business data | No-op (fresh install) |
| 0 `company_settings` rows **and** business data exists | `RAISE EXCEPTION` — refuses to invent a tenant |
| >1 `company_settings` rows | `RAISE EXCEPTION` — ambiguous |
| Blank `companyName` | `RAISE EXCEPTION` |
| Any tenant-owned row left `NULL` | `RAISE EXCEPTION` listing every offending table |

### Idempotency

The migration can be replayed after a reset and restore without creating
duplicates: `ON CONFLICT (id) DO NOTHING` for the organization,
`ON CONFLICT ("userId","organizationId") DO NOTHING` for memberships, and
`WHERE "tenantId" IS NULL` for the updates. Membership ids are deterministic
(`md5('hms-legacy-membership:' || userId || ':' || legacyId)`) rather than
random. This is asserted by the rehearsal and by a unit test.

---

## 4. Legacy role mapping

| `User.role` (legacy, preserved) | `MembershipRole` | Rationale |
|---|---|---|
| `ADMIN` | `ADMIN` | Admin-level, the highest level the existing data actually expresses |
| `STAFF` | `STAFF` | Unchanged |
| — | `OWNER` **never granted automatically** | Nothing in the data distinguishes an owner from an administrator. Auto-granting it would be an invented elevation. |

* No SuperAdmin concept is introduced.
* Membership in one organization does **not** change `User.role`, which is what
  the application authorises against today.
* A user with a membership in several tenants is representable, but resolving
  them throws rather than picking one (no tenant switcher in Phase 2).

---

## 5. Rehearsal commands

```bash
# Full rehearsal against the repository backup (restores, migrates, verifies,
# replays the backfill to prove idempotency, then drops everything).
npm run rehearse:tenancy

# Against a different operator-provided backup
npm run rehearse:tenancy -- --dump /path/to/backup.dump
npm run rehearse:tenancy -- --dump /path/to/backup.sql --db hms_rehearsal2

# Keep the clone for manual inspection
npm run rehearse:tenancy -- --keep
```

Related Phase 1 commands (unchanged, still used):

```bash
npm run db:clone -- --dump hms_backup.dump
npm run db:verify -- baseline | verify | compare --expect <file>
npm test
```

Expected output on success:

```
  business data unchanged by tenancy ........... PASS
  tenant coverage complete ..................... PASS
  legacy role mapping correct .................. PASS
  backfill idempotent ......................... PASS

OVERALL RESULT: PASS — Phase 2 is safe to rehearse repeatedly.
```

---

## 6. Expected changes to the verification report

Exactly two new tables:

```json
{
  "allowedNewTables": ["organizations", "organization_memberships"]
}
```

Nothing else may change:

* **Row counts** — identical. The backfill updates rows, it never inserts
  business records.
* **Business fingerprints** — identical. `tenantId` is deliberately **excluded**
  from the Phase 1 fingerprint column lists, because fingerprints represent
  business values. This is what lets a changed fingerprint keep meaning "a
  business value changed".
* **Relationships** — a new orphan check per `tenantId`, plus
  `organization_memberships → users`, `organization_memberships → organizations`
  and the `organizations` self-reference.

A new **Tenant ownership coverage** section reports, per table, rows without a
`tenantId` and which tenants own the rest. The comparator fails on any
unassigned row, any table with no `tenantId` column, and any table holding more
than one tenant after a legacy backfill.

---

## 7. Application compatibility

**Phase 2 (tenancy foundation):**

* No existing API route was changed. No response shape changed.
* `User.role` is untouched; `ADMIN`/`STAFF` authorisation is unchanged.
* The admin staff-password viewing feature is unchanged, as required.
* Existing primary keys, unique constraints and foreign keys are unchanged
  apart from the additive `tenantId` FKs.

**Phase 3A (CompanySettings isolation) — deliberate behaviour changes:**

* All nine `CompanySettings` accesses are now tenant-scoped (§0.4). No response
  shape changed; every route still returns the same fields.
* `/api/settings` now requires a session (it previously had none on GET or PUT).
* A new tenant's settings row starts empty apart from `companyName`; the legacy
  tenant's real GST/PAN/bank data is never copied.
* `PUT /api/settings` ignores client-supplied `id` and `tenantId`.
* The three document routes render the document's own tenant's settings, and
  fail closed if that document has no tenant yet.
* `tests/static/route-auth-map.test.ts` was consciously updated: `settings`
  moved `none -> manual`, and it was removed from `KNOWN_GAPS`.

---

## 8. Known limitations

### 8.1 What Phase 3A does NOT make safe

1. **No isolation beyond CompanySettings.** Only `companySettings` is tenant
   scoped. Every other tenant-owned model — `holdings`, `clients`, `bookings`,
   `invoices`, `receipts`, `ledgers`, `journal_entries`, … — is still reachable
   unscoped. Cross-tenant reads and writes on those models remain possible.
2. **The three document routes are still unauthenticated.** They now return the
   document's own tenant's settings, but anyone who knows an invoice id can still
   fetch it. That is pre-existing Phase 0 debt.
3. **`/api/reports/gst` filters its settings by tenant but its invoice query is
   still global.** The report can still mix tenants. Phase 3B.
4. **No tenant in the session.** The resolver takes a `userId`; the JWT contract
   is unchanged and carries no tenant claim, so a multi-tenant user cannot work.
5. **Cross-tenant relationship integrity is unverified.** A booking could still
   reference a client belonging to a different tenant.
6. **`tenantId` is nullable.** The application still does not stamp `tenantId` on
   insert, so new rows arrive unscoped. `NOT NULL` is deferred to Phase 3B.
7. **`CompanySettings` has no default-fallback anywhere**, which means the three
   document routes will error if the document predates tenancy (`tenantId` is
   null). That is deliberate — it fails closed rather than guessing.
8. **No DB trigger** for the cross-row hierarchy rules.
9. **`JournalEntry.sourceId` is untyped**, so leakage through it is undetectable.
10. Reseller billing / subscription / margin and white-label remain out of scope.


1. **No isolation.** `tenantId` is storage, not enforcement. No API route
   filters by tenant. Cross-tenant reads and writes are still possible. This is
   the single most important limitation.
2. **`tenantId` is nullable.** Not tightened to `NOT NULL` because the
   application does not yet write `tenantId` on insert — tightening it today
   would break every create path. Revisit after Phase 3 makes writes
   tenant-aware.
3. **Cross-row hierarchy rules are application-level.** No DB trigger.
4. **No tenant in the session.** The resolver takes a `userId`; the JWT contract
   is unchanged and carries no tenant claim.
5. **`CompanySettings` is not tenant-scoped** and has no one-row-per-tenant
   constraint.
6. **`JournalEntry.sourceId` is untyped**, so cross-tenant leakage through it
   cannot be detected.
7. **Legacy tenants cannot be owned by a reseller** — the backfill always
   creates a direct tenant. Reparenting later requires a separate migration.

---

## 9. Rollback strategy

| Scenario | Action |
|---|---|
| Rehearsal failed | Nothing to roll back. Drop the disposable database. |
| Production apply failed | Prisma runs each migration in a transaction, so a failure leaves the schema unchanged. The second migration also self-verifies and aborts. |
| Applied successfully, data wrong | Restore the pre-migration backup with `pg_restore` / `psql`. The Phase 1 baseline is **not** a restore point. |
| Need to undo the schema only | The columns are nullable and additive, so the application keeps working with them present. Dropping them is possible but must be a new reviewed migration, never a manual `DROP`. |

Take a fresh backup immediately before applying to production. That is the only
real recovery path.

---

## 10. Before running this against production

1. Obtain a fresh operator-provided backup. Never connect to production.
2. Re-run `npm run rehearse:tenancy -- --dump <fresh backup>`.
3. Confirm `OVERALL RESULT: PASS` and zero unassigned rows.
4. Confirm `npm test` passes (122 tests).
5. Apply with `npx prisma migrate deploy` **against a restored staging copy
   first**, then production during a maintenance window.
6. Keep the pre-migration backup until the application is verified healthy.

Do not use `prisma db push` — it would skip the reviewed migrations.