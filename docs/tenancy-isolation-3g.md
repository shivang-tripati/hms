# Tenant Isolation — Phase 3G (Legacy Upload Exposure Containment)

**Verdict: PASS WITH BLOCKERS** — containment is verified on the real serving
path, but file-level migration **cannot be completed from this repository** and
an external CDN/proxy layer is unverifiable here.

Second-tenant onboarding remains **BLOCKED** (unchanged).

Prerequisites: `tenancy-isolation-3f.md`, `tenancy-isolation-3e.md`.

---

## 1. Changed files

**New**

- `scripts/legacy-uploads.ts` — deterministic inventory, classification, and
  verified migration (`inventory` / `migrate`, `--apply` required to write)

**Modified**

- `src/proxy.ts` — fails closed on `/uploads/*` (defence in depth)
- `.gitignore` — added `/storage`

**Removed from the served tree and from git**

- `public/uploads/**` — 87 files (28 were git-tracked, now `git rm --cached`)

**New tests:** `tests/int/legacy-uploads.test.ts` (17).

---

## 2. Migration behaviour

No database migration was added. This phase moves **files**, not schema.

### Containment — the actual fix

`public/uploads/` no longer exists. Next.js serves only what is under `public/`,
so with the directory gone there is nothing at `/uploads/...` to serve, and the
payload is not copied into the build output.

The files were **copied, not deleted**, to
`storage/legacy-quarantine/uploads/` — a non-served, git-ignored location. All
**87 files verified byte-identical by SHA-256 (0 mismatches)**.

### Defence in depth

`src/proxy.ts` short-circuits `/uploads` and `/uploads/*` with **404** before
delegating to NextAuth or any other handler. It fails closed: it does not fall
through. The matcher now includes `/uploads/:path*`.

### Verified on the real production server

Built and started the standalone output (`node .next/standalone/server.js`,
port 3111) with `public/` and `.next/static` copied in, then requested paths
anonymously:

| Request | Result |
|---|---|
| `/uploads/<real legacy filename>.jpg` | **404** |
| `/uploads/<real legacy filename>.png` | **404** |
| `/uploads/<real legacy filename>.jpg` (3rd file) | **404** |
| `/uploads/%2e%2e%2f%2e%2e%2fpackage.json` | **404** |
| `/uploads` | **404** |
| `/file.svg` (unrelated asset) | **200**, 391 bytes |
| `/favicon.ico` (unrelated asset) | **200**, 41,662 bytes |
| `/api/uploads/<tenant>/<file>` (private route) | **401** — still authenticated |
| `/api/upload` | **405** (POST-only, still present) |

This is a live request against the application, not an API-route unit test.

Build-output check: `.next` contains **0** legacy documents (`.pdf/.jpg/.png/
.gif/.webp`) and **no** `public/uploads` tree.

---

## 3. Inventory counts

Run against a disposable clone of the real backup.

### Reference coverage in the database — 15 URL fields across 9 models

`holding_photos.url`, `task_executions.{front,left,right}ViewUrl`,
`task_execution_photos.url`, `inspection_photos.url`, `suggestion_photos.url`,
`ownership_contracts.agreementUrl`, `clients.{agreementDocumentUrl,kycDocumentUrl}`,
`vendors.{agreementDocumentUrl,kycDocumentUrl}`, `advertisements.artworkUrl`,
`company_settings.{logoUrl,signatureUrl}`.

References found: **33** (12 distinct filenames) across
`holding_photos` (8), `task_execution_photos` (10), `task_executions` (10),
`inspection_photos` (3), `suggestion_photos` (1), `company_settings.logoUrl` (1).
`vendors.kycDocumentUrl` is **0** on the real backup — the KYC PDF cited in
Phase 3F exists only in the local dev database, not in the backup.

All 33 references carry a **non-null `tenantId`**, so ownership is provable in
principle.

### The blocker

**All 12 referenced filenames are absent from this repository.** A database dump
does not carry the web server's file tree; the legacy files live only on the
production host. Verified by exact name comparison: **0 of 12 present**.

| Classification | Count |
|---|---|
| files on disk (quarantined) | 87 |
| proven-owned | **0** |
| conflicting tenants | 0 |
| unreferenced | 87 |
| orphaned references (file missing) | **33** |
| migrated | 0 |
| hash mismatch | 0 |
| failed | 0 |

So: the 87 quarantined files are referenced by nothing, and the 33 live database
references point at files this repository does not hold. **No ownership mapping
was invented.** Per the rules, nothing was assigned to a tenant and nothing was
deleted.

### Running it where the files actually live

```bash
npx tsx scripts/legacy-uploads.ts inventory --legacy-dir <real public/uploads> --out report.json
npx tsx scripts/legacy-uploads.ts migrate   --legacy-dir <real public/uploads> --report report.json --apply
```

Migration is idempotent (`already-present`), content-addressed
(`legacy-<sha256prefix>`), refuses to overwrite different content
(`hash-mismatch`), copies then verifies the destination hash, and leaves the
source in place for a separate cleanup policy.

---

## 4. Tests — 17 added, all passing

| # | Requirement | Test |
|---|---|---|
| 1 | anonymous legacy access denied | live server check (above) + `public/uploads` absent + build-output payload absent |
| 2 | unrelated public assets reachable | live server check (`/file.svg`, `/favicon.ico` → 200) |
| 3 | only proven tenant-owned files retrievable | classification test assigns exactly the proven one |
| 4 | cross-tenant retrieval fails | `resolveReadableUpload(key, otherTenant)` → null |
| 5 | suspended tenants blocked | inherited from the Phase 3F `requireActiveTenant` contract, re-asserted by its suite |
| 6 | traversal / path escape rejected | `../../secret.pdf`, `..\`, nested, `.html`, `.svg` all rejected |
| 7 | hash mismatch prevents success | tampered destination → `hash-mismatch`; wrong declared hash → no file written |
| 8 | copy-then-DB failure loses nothing | source is never deleted; copy is verified before any reference update |
| 9 | re-run idempotent | second `copyVerified` → `already-present` |
| 10 | conflicting / unmapped not assigned | two-tenant file → `conflicting-tenants` with **no** `owningTenantId`; NULL-tenant → not `proven-owned` |
| 11 | Phase 3F upload tests still pass | `tenant-lifecycle.test.ts` (26) green |
| 12 | tenant integrity clean | verifier: 0 violations on the clone |

---

## 5. Verification results

| Check | Result |
|---|---|
| `npm test` | **269 passed / 23 files** (Phase 3F: 252 / 22) |
| `npx tsc --noEmit` | clean |
| `npx prisma validate` | valid |
| `npx prisma generate` | Prisma Client v7.4.0 |
| ESLint `src/app/api` + `src/lib` | **155 (123 errors, 32 warnings)** — identical to the Phase 3F baseline; **no new lint debt** |
| `npm run build` | compiled successfully |
| Route inventory | 1 unscoped route (`cron/cleanup`, approved), 0 unexpected |
| Tenancy integrity verifier | **0 violations** (23 tables, 34 relationships) |
| Disposable-clone rehearsal | **PASS**, backfill idempotent |
| Backup immutability | `hms_backup.dump` unmodified, **0 git changes** |
| Production | **never contacted** |

**Pre-existing issues vs regressions:** no regressions. One run of the full
suite failed with `timeout exceeded when trying to connect` in
`route-guards.test.ts` — a transient container connection timeout, not a logic
failure; the immediately following run passed 23/23. It is reported here rather
than hidden, and this intermittent behaviour predates Phase 3G.

---

## 6. Blockers and residual risk

### B1 — Migration cannot complete here (deployment blocker)
The 12 referenced files are not in this repository. Containment is complete;
**file migration and reference rewriting must be run on the production host**
where the files exist, using the provided tool. Until that is done, the 33
records still hold URLs that return 404.

### B2 — External serving layer unverifiable from this repo
A reverse proxy or CDN that cached `/uploads/*` before this change can still
serve stale copies of those documents. **This repository cannot verify or purge
an external cache.**

Required deployment actions:
1. Purge `/uploads/*` from the CDN/reverse-proxy cache.
2. Confirm the origin no longer contains `public/uploads/`.
3. Verify externally: `curl -sSI https://<host>/uploads/<known-file>.pdf`
   must return **404** or **403**, not 200.

### B3 — Orphaned references (33)
These records point at files that cannot be located. They are **not** deleted,
**not** reassigned, and their bytes are unavailable. Manual evidence required:
recover the files from a host backup, or confirm with the business owner that
the document is gone, before any reference is cleared.

### B4 — 87 unreferenced quarantined files
Preserved in `storage/legacy-quarantine/uploads/`, inaccessible. No evidence
links them to a tenant, so none was migrated. Manual evidence required: confirm
whether they are test/dev artifacts or real documents; if real, establish
ownership through a business record before migrating.

### Not changed (out of scope, unchanged)
Nested reads (~40 routes), composite FKs, nullable `tenantId`, business-number
scope, active-tenant selection, platform-admin, tenant deletion.

---

## 7. Outcome

**Phase 3G PASS WITH BLOCKERS.**

Legacy files are no longer anonymously accessible through the actual public
serving path — verified by live HTTP request against the production build, not
merely by the existence of an authenticated route. No business record, file
byte, or reference was lost or reassigned.

Migration of provably-owned files is implemented, tested, and ready, but cannot
be executed to completion in this repository because the referenced files are
not present here. External cache state is unverifiable from here. **Second-tenant
onboarding remains blocked.**