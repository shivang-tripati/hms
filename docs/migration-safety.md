# Migration Safety & Verification (Phase 1)

This document describes the **test + migration-safety harness** for HMS.

**It does not describe tenancy.** No `Organization`, no `tenantId`, no tenant
middleware, no reseller model exists in this phase. What exists here is the
machinery needed to rehearse that work safely against real production data.

For the generic "how do I write/apply a migration" workflow see
[`db_migration.md`](./db_migration.md). This document covers the verification
and rehearsal tooling around it.

---

## 1. Safety model

Every tool in `scripts/` and every test routes its connection through
`tests/helpers/db-guard.ts`, which **fails closed**:

| Rule | Behaviour |
|---|---|
| Test env var | Tests use `TEST_DATABASE_URL` from `.env.test`. `DATABASE_URL` is **never** read as a test target. |
| Host | Only `localhost`, `127.0.0.1`, `::1`, `host.docker.internal` are accepted. A remote host is refused. |
| Database name | Must match `hms_test*`, `*_test`, `hms_rehearsal*`, `*_rehearsal`, `hms_clone*`, `*_clone`. A production-looking name is refused. |
| Destructive ops | `assertSafeForDestructiveOps()` additionally refuses if the target equals the application `DATABASE_URL`. |
| Missing config | A missing `TEST_DATABASE_URL` is a hard error, never a silent fallback. |
| Backups | Dump files are opened read-only. They are never modified, moved or deleted. |
| Production | No command connects to production. The workflow takes a **file**, not a connection. |

`.env.test` is committed on purpose and contains **throwaway credentials only**
(`hms_test`/`hms_test` against a local throwaway container). It must never hold
real credentials.

---

## 2. Test database lifecycle

The test database lives in a **separate container** (`hms-postgres-test`, port
`5433`) with throwaway credentials. It never touches the dev container
(`hms-postgres`, port `5432`) or any production instance.

```bash
npm run db:test:up       # start (or create) the disposable test container
npm run db:test:status   # show container + database status
npm run db:test:reset    # drop + recreate the test database
npm run db:test:down     # stop + remove the container (data is lost)
```

All of these are implemented in `scripts/test-db.ts` and work on Windows,
macOS and Linux — **no bash required**. Connection details come from
`TEST_DATABASE_URL` in `.env.test`, which is the single source of truth shared
by tests, seeding and verification.

### Migration + seeding

`npm test` does this automatically via `tests/global-setup.ts`:

1. drop + recreate the test database
2. `prisma migrate deploy`
3. seed deterministic fixtures (`scripts/seed-test.ts`)

To do it manually:

```bash
npm run db:test:setup
```

### Running the tests

```bash
npm test              # single deterministic run
npm run test:watch    # watch mode
```

`npm test` is self-contained: it recreates and reseeds the database first, so
results never depend on a previous run's leftovers. It exits non-zero on any
failure and needs no production credentials and no browser.

---

## 3. Database verification

```bash
# record a baseline of the current database
npm run db:verify -- baseline [--out <file>] [--url <url>]

# re-measure and compare against the baseline
npm run db:verify -- verify [--baseline <file>] [--url <url>]

# compare with declared expectations
npm run db:verify -- compare --baseline <file> --expect <expectations.json> [--url <url>]
```

### What is captured

* **Row counts** for every base table in the `public` schema. The table list is
  derived from PostgreSQL metadata, never hard-coded, so new tables are picked
  up automatically.
* **Deterministic fingerprints** (SHA-256) for the important business tables.
  The fingerprint is an *application-level* hash built from an explicit column
  list per table:
  * rows are ordered by primary key, so retrieval order cannot affect it;
  * values are serialized canonically (`null` stays distinct from `""`);
  * `numeric`/`decimal` values are read as text, preserving scale exactly;
  * audit timestamps (`createdAt`/`updatedAt`) are **excluded**, so a
    re-save of unchanged business data does not trip a false alarm;
  * no timestamps or random values are generated during verification.
* **Relationship integrity**: 39 orphan checks (e.g. `bookings.clientId → clients`).
  Orphans are **reported, never repaired**.

### Declaring expected changes

Schema changes must not fail the comparison on their own. A migration declares
what it expects in a JSON file passed with `--expect`:

```json
{
  "allowedDroppedTables": [],
  "expectedRowCountDeltas": { "tenants": 1 },
  "expectedRowCounts": { "holdings": 87 },
  "expectedFingerprintChanges": ["users"],
  "ignoreRelationshipChanges": []
}
```

Without declarations the tool is deliberately strict: any row loss, unexpected
row gain, fingerprint change, dropped table, or **new** orphaned reference is a
failure.

Artifacts are written to `.migration-safety/` (git-ignored).

---

## 4. Production clone & rehearsal workflow

```bash
# 1. obtain a backup OUTSIDE the repo (operator-provided)
#    formats supported: plain SQL (.sql) and pg custom format (.dump)

# 2. restore it into a disposable clone database
npm run db:clone -- --dump /path/to/backup.dump

# 3. record a baseline of the clone
npx tsx scripts/db-verify.ts baseline \
  --url postgresql://hms_test:hms_test@localhost:5433/hms_clone \
  --out .migration-safety/prod-clone-baseline.json
```

The full intended lifecycle:

```
Production backup
       ↓
Disposable PostgreSQL instance/database  (local container, port 5433)
       ↓
Restore backup                            (npm run db:clone)
       ↓
prisma migrate deploy                     (bring clone to current schema)
       ↓
Baseline verification                     (npm run db:verify -- baseline)
       ↓
Apply candidate migration to the CLONE
       ↓
Post-migration verification               (npm run db:verify -- verify)
       ↓
Compare baseline vs result                (fail on unexpected change)
       ↓
Destroy disposable environment            (npm run db:test:down / drop clone)
```

### One-command rehearsal proof

```bash
npm run rehearse
```

This runs the whole loop against `hms_backup.dump` and asserts the harness
behaves correctly:

| Step | Expected |
|---|---|
| restore dump + `migrate deploy` | OK |
| baseline | recorded |
| verify untouched data | **PASS** (proves no false positives) |
| `ALTER TABLE holdings ADD COLUMN <nullable>` | **PASS** (schema changed, business data must not) |
| change an existing business value | **FAIL — detected** |
| delete an existing row | **FAIL — detected** |

Options: `--dump <file>`, `--db <name>`, `--keep` (keep the clone for debugging).

The synthetic migration is raw SQL applied to the clone only —
`prisma/migrations/` is **never** modified.

---

## 5. Intended future tenancy migration workflow

When the tenancy work is authorised, rehearse it like this:

1. Take a fresh production backup.
2. Create the disposable clone (`npm run db:clone`).
3. Restore the backup and run `prisma migrate deploy`.
4. Run **baseline** verification and store the artifact.
5. Apply the tenancy migration to the clone.
6. Run **post-migration** verification.
7. **Compare** baseline vs result, with an `--expect` file declaring every
   intended change (new `tenants` row, new `tenantId` columns, any backfilled
   rows).
8. Investigate every unexplained difference. Do not proceed while any remain.
9. Only after a clean rehearsal, consider the production migration.

### Rollback expectations

* **Before production apply:** nothing to roll back. Everything is a disposable
  database; destroy it and start over.
* **Production apply, migration fails:** the migration must be applied inside a
  transaction (`prisma migrate deploy` wraps each migration), so a failure
  leaves the schema unchanged. Back up first regardless.
* **Production apply, migration succeeds but data is wrong:** the baseline
  artifact from the rehearsal is *not* a restore point. Restoring requires a
  `pg_restore`/`psql` of the pre-migration backup. This is why step 1 is
  mandatory.
* Tenant backfills are the highest-risk part: they mutate existing rows and
  therefore change fingerprints. They **must** be declared in `--expect`
  (`expectedFingerprintChanges`) and reviewed row by row.

---

## 6. CI

`.github/workflows/test.yml` runs `npm test` on push and pull requests.
`npm test` is deterministic, returns non-zero on failure, needs no production
credentials and no browser. It requires a working Docker daemon, because the
test database is a container.

---

## 7. What the tests document about the current system

These suites **characterise current behaviour**, they do not endorse it.
Known problems are pinned as tests so a future Phase 0 fix is a deliberate,
visible change.

### Authorization (current, `tests/int/route-guards.test.ts`, `tests/static/route-auth-map.test.ts`)

Only routes wrapped with `allowedRoles: [ADMIN]` are role-checked.

| Feature | Page guard | API guard | Effective |
|---|---|---|---|
| Users | ADMIN | ADMIN (inline) | ADMIN only |
| Settings | ADMIN | **none** | admin page; `/api/settings` fully public |
| Holdings | ADMIN (list/new) | POST ADMIN, GET unguarded | mixed |
| Bookings | ADMIN (list/new) | POST ADMIN, GET unguarded | mixed |
| Clients | ADMIN (list/new) | POST ADMIN, GET unguarded | mixed |
| Accounting (invoices/receipts/payments) | ADMIN | ADMIN on list+write | ADMIN only |
| Journal entries / ledgers / vendors | ADMIN pages | **no role check** | STAFF can mutate |
| Reports | ADMIN on 3 pages | **no auth at all** on most `/api/reports/*` | public |

`src/proxy.ts` matcher excludes `/api`, so the `restrictedApiPrefixes` block in
`src/auth.config.ts` is **dead code**.

### Other pinned current behaviour

* `User.plainPassword` is stored and returned by `/api/users` — Phase 0 item.
* `session.maxAge` is set in milliseconds but NextAuth reads seconds, so the
  30-minute intent is really ~20 days — Phase 0 item.
* Invoice `paidAmount`/`status` are adjusted incrementally on receipt
  create/delete and are **not** recomputed from receipts.
* Booking overlap is **inclusive** (`startDate <= newEnd AND endDate >= newStart`);
  only `CONFIRMED`/`ACTIVE` block.
* `generateJournalNumber` is `max+1` at call time; uniqueness is guaranteed by
  the DB constraint, not by the helper.

---

## 8. Known limitations

* **Docker is required** for tests and for clones; there is no non-Docker path.
* **Row-level diffing is not implemented.** A fingerprint mismatch tells you
  *which table* changed, not *which row*. Investigate with SQL against the clone.
* **Fingerprints cover an explicit column allow-list per table.** A column added
  to the Prisma model must be added to `FINGERPRINT_COLUMNS` in
  `scripts/db-verify.ts` to be covered.
* **`invoiceItemMetadata` (JSON) is excluded** from fingerprints because JSON key
  order is not guaranteed.
* **The verifier reads whole tables into Node memory.** Fine for current data
  volume; revisit if holdings/invoices grow into the millions.
* The committed production dumps are a **Phase 0** concern (see below) — this
  phase neither moves nor deletes them.