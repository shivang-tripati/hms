# Tenant Isolation — Phase 3F (Lifecycle Safety & Upload Authorization)

**Outcome: Phase 3F PASS — lifecycle and upload safety verified; overall tenant isolation still incomplete.**

Second-tenant onboarding remains **BLOCKED**.

Prerequisites: `tenancy-isolation-3e.md`, `tenancy-isolation-3d.md`, `tenancy-isolation-3b.md`.

---

## 1. Files changed and migrations added

**New migration (1):**

- `prisma/migrations/20261016120000_tenant_ownership_fk_restrict/migration.sql`

**New source:**

- `src/lib/tenancy/lifecycle.ts` — suspend / reactivate service
- `src/lib/uploads.ts` — storage-key, extension, size and ownership helpers
- `src/app/api/uploads/[...path]/route.ts` — authenticated retrieval (replaces `[filename]`)

**Modified:**

- `src/app/api/upload/route.ts` — now authenticated and tenant-scoped
- `tests/helpers/test-db.ts`, `tests/helpers/fixtures.ts` — cleanup made compatible with RESTRICT
- `tests/static/route-auth-map.test.ts`, `tests/int/tenancy-integrity.test.ts`,
  `tests/int/slice4-relations.test.ts`, `tests/int/tenancy-{context,membership,organization}.test.ts`

**New tests:** `tests/int/tenant-lifecycle.test.ts` (26).

**Deleted:** `src/app/api/uploads/[filename]/route.ts`.

---

## 2. Organization lifecycle states and permitted transitions

Reused the **existing** `OrganizationStatus` enum. No new value and no soft-delete
column were introduced — the existing model supports this lifecycle.

| State | Meaning |
|---|---|
| `ACTIVE` | Members may use the tenant's APIs, subject to roles. |
| `SUSPENDED` | Ordinary access blocked. Organization, memberships, roles and **all** business records preserved. |

Permitted transitions: `ACTIVE ↔ SUSPENDED`, idempotent, via
`setOrganizationStatus` / `suspendOrganization` / `reactivateOrganization`.
**Deletion is not a permitted transition.**

---

## 3. Where active status is enforced

Enforcement was already correct and required **no change**:

`resolveTenantContext` (`src/lib/tenancy/context.ts:135`) queries memberships
with `organization: { type: "TENANT", status: "ACTIVE" }`, then re-checks
`type`/`status` per row as defence in depth.

- It runs on **every protected request** via `requireActiveTenant()`, not once
  per session. The tenant id is never stored in the JWT, so there is no cached
  status to go stale.
- **A session minted before suspension therefore loses tenant access
  immediately**, with no logout or token revocation. Proven by test.
- A suspended tenant is not offered as a membership at all, so resolution
  fails with `NoTenantMembershipError`. (`OrganizationNotActiveError` remains as
  the defence-in-depth path for corrupt data.) Both map to HTTP 403.
- Client-supplied organization ids are ignored: only `session.user.id` is read.

---

## 4. Tenant deletion behaviour, by FK category

Audited all 25 FKs referencing `organizations` before changing anything.

| Category | Count | Before | After |
|---|---|---|---|
| `<table>_tenantId_fkey` (tenant ownership) | 23 | `ON DELETE SET NULL` | **`RESTRICT`** |
| `organization_memberships_organizationId_fkey` | 1 | `ON DELETE CASCADE` | **`RESTRICT`** |
| `organizations_parentId_fkey` (hierarchy) | 1 | `ON DELETE SET NULL` | **`RESTRICT`** |

Verified after: **25/25 `RESTRICT`**, asserted by test.

Rationale per category:

- **Tenant ownership** — `SET NULL` silently stripped ownership, leaving rows
  invisible to tenant queries but visible to global ones. `RESTRICT` refuses the
  delete instead of corrupting data.
- **Memberships** — reactivation must preserve membership roles, so they are
  preserved data, not a cleanable child. `CASCADE` would destroy them
  irreversibly on an accidental delete.
- **`parentId`** — inspected separately, as required. Under `SET NULL`, deleting
  a reseller silently promoted its tenants to top-level and lost the
  relationship. Terminating a reseller relationship is a lifecycle change.

**No record was deleted, reassigned or nulled to make this succeed.** The
migration performs only `DROP CONSTRAINT` / `ADD CONSTRAINT`.

**Pre-flight diagnostics:** the migration runs a `DO` block *before* any change.
Ownership orphans (`tenantId` not resolving to an organization) `RAISE
EXCEPTION` with an actionable message and abort, leaving the database untouched.
`NULL` tenant ids are reported as a `NOTICE` — they do not block `RESTRICT` and
are already covered by the integrity verifier. This abort behaviour was observed
in practice during development when a stray `RAISE` parameter caused a syntax
error: the migration failed and the FK rules were confirmed unchanged.

Permanent deletion remains **exceptional and undesigned**; no automatic purging
was added.

---

## 5. Upload authorization and file-retrieval findings

### Ownership

Uploads are **tenant-owned**. Callers are company logo/signature, contract
documents, vendor KYC documents, and holding/task photos — all tenant-owned
records. Ownership is derived from the server-side tenant context only; no
client-supplied tenant id is read.

### What was wrong

- `POST /api/upload` was **completely unauthenticated**.
- It wrote to `public/uploads/`, which **Next.js serves statically with zero
  authorization**.
- The extension came from the client filename — `evil.html` would be stored and
  then served back as active content.
- No size limit.
- `GET /api/uploads/[filename]` was **unauthenticated** and read from
  `process.cwd()/uploads`, which is **not** where the upload route wrote. It was
  both a security hole and dead code.

### What changed

- `POST /api/upload` requires an authenticated, active-tenant session
  (`ADMIN`/`STAFF`).
- Storage moves **out of `public/`** to `storage/uploads/<tenantId>/<uuid>.<ext>`,
  where Next cannot serve it.
- The tenant path segment is server-derived; the filename is a server-generated
  UUID. The client's filename contributes only an allow-listed extension.
- Extension allow-list: `.jpg .jpeg .png .gif .webp .pdf`. `.html`, `.svg`,
  `.php`, `.exe` are rejected.
- 10 MB limit, enforced before and after buffering.
- `GET /api/uploads/[...path]` requires an authenticated, active-tenant session
  and resolves a key **only inside the caller's own tenant scope**. A key
  belonging to another tenant returns 404 (not 403), so the response does not
  confirm the file exists elsewhere. Response is `private, no-store` with
  `X-Content-Type-Options: nosniff`.

### UNRESOLVED DEPENDENCY — legacy files remain publicly reachable

Files written **before** this change live in `public/uploads/<uuid>.<ext>` and
are still served by Next.js as static assets with **no authorization**. There
are **87** such files locally, including at least one **real vendor KYC PDF**
whose URL is stored in `vendors.kycDocumentUrl`
(`/uploads/<uuid>.pdf`). UUID names provide obscurity, not authorization.

Closing this requires relocating those files and rewriting stored URLs, and
**there is no ownership record to backfill them from** — no `Upload` model
exists. That needs a product decision and a data migration, so it is **reported,
not silently ignored**, and left for a follow-up phase.

---

## 6. Tests added

`tests/int/tenant-lifecycle.test.ts` — **26 tests**:

- **Lifecycle (12):** active access; suspension blocks access for the same
  session; suspended tenant not offered as a membership; reactivation restores
  access on the **same organization id**; suspension preserves memberships,
  roles and business records; idempotency; unknown org; unauthorized caller;
  non-admin/non-reseller refused; reseller cannot suspend outside scope;
  reseller **can** suspend inside scope; reseller cannot change its own status.
- **Deletion protection (5):** refuses to delete an org owning records; refuses
  with memberships; allows deleting an **empty** org; refuses to delete a
  reseller owning tenants; asserts **25/25 FKs are RESTRICT**.
- **Upload authorization (7):** rejects `.exe/.html/.php/.svg`/no-extension;
  accepts allow-listed types; client cannot choose the filename; invalid tenant
  scope rejected; size limit; cross-tenant read refused; traversal and malformed
  keys refused.

---

## 7–8. Verification results

| Check | Result |
|---|---|
| `npm test` | **252 passed / 22 files** (baseline 225 / 21) |
| `npx tsc --noEmit` | clean |
| `npm run build` | compiled successfully |
| `npx prisma validate` | valid |
| `npx prisma generate` | Prisma Client v7.4.0 generated |
| ESLint `src/app/api` + `src/lib` | **155 problems (123 errors, 32 warnings)** — unchanged from the Phase 3E baseline; **no new lint debt** |
| Route inventory | 1 unscoped route (`cron/cleanup`, approved), 0 unexpected |
| Tenancy integrity verifier | 0 violations (23 tables, 34 relationships) |
| **Disposable-backup rehearsal** | **PASS**, 0 violations, backfill idempotent |
| **RESTRICT on the real clone** | **VERIFIED** — deleting the real legacy tenant `cmox3hyil000007nwatnk9m9p` is refused |
| **Source backup integrity** | **`hms_backup.dump` byte-identical after rehearsal; git reports 0 changes to any backup file** |

**Production was never contacted.** All operations targeted `hms_test`
(`localhost:5433`) or disposable rehearsal clones.

### Pre-existing issues vs regressions

No regressions. Two genuine test-hygiene problems surfaced and were fixed rather
than papered over:

1. `tests/helpers/fixtures.ts::cashLedgerId` threw when no cash ledger existed.
   It previously "worked" only because the old `SET NULL` rule left the seeded
   `SYS-CASH` behind as an **orphan**. It is now self-healing.
2. `tests/helpers/test-db.ts::resetTestDb` never included `organization` in its
   delete order. `deleteAllOrganizations` now clears tenant rows first, as
   RESTRICT requires.

One pre-existing encoding corruption in `tenancy-organization.test.ts` was
repaired (the literal is now `\u00e9`-escaped so repeated rewrites cannot damage
it).

---

## 9. Remaining gaps

Unchanged from Phase 3E, plus one new item:

1. **Nested reads:** ~40 routes still return unasserted `include`/`_count`.
2. **Cross-tenant FKs:** no composite foreign keys prevent cross-tenant
   references. `RESTRICT` stops *deletion*, not *misattribution*.
3. **Nullable `tenantId`:** still nullable on all 23 models (out of scope here).
4. **Business-number scope:** invoice/receipt/booking/payment/journal numbers
   remain globally unique. No product decision recorded.
5. **Active-tenant selection:** no tenant id in the JWT/session; multi-membership
   users get `AmbiguousTenantMembershipError`.
6. **NEW — legacy uploads publicly readable.** 87 files in `public/uploads`,
   including a real vendor KYC PDF. Needs an ownership record and relocation.
7. **No platform-admin role exists.** `UserRole` is `ADMIN|STAFF`;
   `MembershipRole` is `OWNER|ADMIN|STAFF`. `setOrganizationStatus` therefore
   requires an explicit caller-supplied authorization decision and is **not
   exposed over HTTP** until a platform-admin concept exists. Inventing one, or
   handing it to tenant admins (which would let a tenant suspend a competitor),
   would both be worse than leaving it unimplemented.
8. **`tenantTx` still receives the raw client** — prevented by types and a static
   guard, not by construction.

**Second-tenant onboarding is not approved.** Items 1–5 and 7 are blockers.