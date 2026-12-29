# Tenancy Model Inventory (Phase 2)

Classification of **every** model in `prisma/schema.prisma` as of the Phase 2
migration. 27 pre-existing models + 2 new ones.

Column naming: models use `@@map` to snake_case, so this document refers to
tables by their mapped name and models by their Prisma name.

---

## 1. Summary

| Class | Count | `tenantId`? |
|---|---|---|
| Tenant-owned business data | 22 | Yes (nullable) |
| Tenant-owned configuration | 1 | Yes (nullable) |
| Shared platform reference data | 3 | **No** |
| User / platform identity | 1 | **No** (membership table) |
| **Total pre-existing** | **27** | |

New in Phase 2: `organizations`, `organization_memberships`.

---

## 2. Tenant-owned business data (22) — `tenantId` added

| Model | Table | Reason |
|---|---|---|
| `Holding` | `holdings` | Inventory belongs to one advertising business |
| `HoldingPhoto` | `holding_photos` | Child of `Holding` |
| `OwnershipContract` | `ownership_contracts` | Rent contract for a holding |
| `Client` | `clients` | Customer records are organisation-specific |
| `Booking` | `bookings` | Commercial agreement between tenant and client |
| `Advertisement` | `advertisements` | Child of `Booking` |
| `Task` | `tasks` | Operational work for a tenant's holding |
| `TaskExecution` | `task_executions` | Execution of a tenant task |
| `TaskExecutionPhoto` | `task_execution_photos` | Child of `TaskExecution` |
| `Inspection` | `inspections` | Inspection of a tenant holding |
| `InspectionPhoto` | `inspection_photos` | Child of `Inspection` |
| `MaintenanceRecord` | `maintenance_records` | Maintenance of a tenant holding |
| `Invoice` | `invoices` | Billing document |
| `InvoiceItem` | `invoice_items` | Child of `Invoice` |
| `Receipt` | `receipts` | Payment receipt |
| `Payment` | `payments` | Vendor / liability payment |
| `Ledger` | `ledgers` | Chart of accounts — **must** be isolated per tenant, otherwise books merge |
| `JournalEntry` | `journal_entries` | Accounting header |
| `JournalLine` | `journal_lines` | Accounting line, references a tenant's `Ledger` |
| `Vendor` | `vendors` | Supplier records are organisation-specific |
| `LocationSuggestion` | `location_suggestions` | Proposed site, part of tenant inventory |
| `SuggestionPhoto` | `suggestion_photos` | Child of `LocationSuggestion` |

## 3. Tenant-owned configuration (1) — `tenantId` added

| Model | Table | Reason |
|---|---|---|
| `CompanySettings` | `company_settings` | Company identity, GST/PAN and bank details differ per tenant |

> **Phase 3A:** `company_settings.tenantId` is now **unique** (one settings row
> per tenant) and every one of the nine read/write call sites is tenant-scoped.
> All existing `CompanySettings.findFirst()` calls have been removed; the
> document routes resolve the tenant from the document's own `tenantId`, and
> the authenticated routes resolve it from a verified membership. See
> `tenancy-migration.md` §0.

## 4. Shared platform reference data (3) — no `tenantId`

| Model | Table | Reason |
|---|---|---|
| `City` | `cities` | Geographic reference; shared across tenants |
| `HoldingType` | `holding_types` | Classification vocabulary |
| `HsnCode` | `hsn_codes` | Tax classification |

These are deliberately **global**. A test asserts that the backfill migration
never adds a `tenantId` column to them, so a later phase can make them
per-tenant deliberately instead of by accident.

## 5. User / platform identity (1) — no `tenantId`

| Model | Table | Reason |
|---|---|---|
| `User` | `users` | A person, not a business record |

Users are linked to tenants through `organization_memberships`, **not** by a
`tenantId` column on `users`. The existing `User.role` (`ADMIN` / `STAFF`) is
preserved untouched and remains what the application authorises against today.

---

## 6. New models (Phase 2)

### `Organization` (`organizations`)

One self-referencing model covers both direct tenants and reseller-owned
tenants, so business tables never need a `resellerId` column.

```
Platform
├── Organization: RESELLER "Reseller A"
│   ├── Organization: TENANT  "Tenant A"   parentId -> Reseller A
│   └── Organization: TENANT  "Tenant B"   parentId -> Reseller A
└── Organization: TENANT  "Direct Tenant D" parentId -> null
```

| Field | Type | Notes |
|---|---|---|
| `id` | `cuid` | PK. For the legacy tenant this is the `company_settings.id` |
| `name` | String | |
| `slug` | String **unique** | Normalised from `name` |
| `type` | `OrganizationType` | `RESELLER` \| `TENANT` |
| `status` | `OrganizationStatus` | `ACTIVE` \| `SUSPENDED` |
| `parentId` | String? | Self-reference, `ON DELETE SET NULL` |

### `OrganizationMembership` (`organization_memberships`)

| Field | Type | Notes |
|---|---|---|
| `id` | `cuid` | Legacy rows use a deterministic `md5(...)` id |
| `userId` | String | FK `users`, `ON DELETE CASCADE` |
| `organizationId` | String | FK `organizations`, `ON DELETE CASCADE` |
| `role` | `MembershipRole` | `OWNER` \| `ADMIN` \| `STAFF` |
| — | | `@@unique([userId, organizationId])` |

---

## 7. Hierarchy rules and where they are enforced

| Rule | Enforced by |
|---|---|
| `slug` unique | DB unique index `organizations_slug_key` |
| No self-parent | DB `CHECK (parentId IS NULL OR parentId <> id)` |
| A `TENANT`'s parent must be a `RESELLER` | `src/lib/tenancy/organization.ts` |
| A `RESELLER` cannot have a parent | `src/lib/tenancy/organization.ts` |
| A `TENANT` cannot own a `TENANT` | `src/lib/tenancy/organization.ts` (via the parent-type rule) |
| A `SUSPENDED` reseller cannot own tenants | `src/lib/tenancy/organization.ts` |
| Business records must point at a `TENANT` | `assertTenantOrganization()` in `src/lib/tenancy/organization.ts` |
| Duplicate memberships rejected | DB unique index on `(userId, organizationId)` |

A foreign key alone cannot express "the referenced row must be of type
`RESELLER`". Those cross-row rules are therefore application-level today. A
`BEFORE INSERT OR UPDATE` trigger on `organizations` is the natural hardening
and is left for a later phase (recorded in `docs/tenancy-migration.md` §8).

---

## 8. Cross-table integrity required in a future phase

These relationships span multiple business entities and must eventually be
guaranteed to share one tenant. Phase 2 adds only indexes and `tenantId`; it
adds **no** composite foreign keys, because those would break current writes.

| Child → parents | Future invariant |
|---|---|
| `bookings` → `clients`, `holdings` | all three `tenantId` equal |
| `invoices` → `clients`, `bookings`, `hsn_codes` | first two equal |
| `invoice_items` → `invoices`, `bookings` | equal |
| `receipts` → `clients`, `invoices`, `ledgers` | all equal |
| `payments` → `vendors`, `ledgers` (cash/bank + liability) | all equal |
| `journal_lines` → `journal_entries`, `ledgers` | equal |
| `journal_entries` → `invoices` / `receipts` / `payments` via `sourceId` | `sourceId` is an untyped string — cannot be a FK today |
| `tasks` → `holdings`, `bookings`, `advertisements`, `users` | business refs equal; user is identity, not scoped |
| `inspections`, `maintenance_records`, `ownership_contracts` → `holdings` | equal |
| `location_suggestions` → `holdings` (`holdingId` is `@unique`) | equal |
| `holding_photos`, `inspection_photos`, `task_execution_photos`, `suggestion_photos` → parent | equal |
| `clients`, `vendors` → `ledgers` | ledger is tenant-owned; equal |
| `holdings` → `cities`, `holding_types`, `hsn_codes` | **global** — no constraint needed |

The Phase 1 verifier runs 62 orphan checks including one per `tenantId`
foreign key, so any new broken reference is reported.

---

## 9. Unresolved / deferred decisions

| # | Decision | Why it is unresolved |
|---|---|---|
| 1 | Shared reference data (`cities`, `holding_types`, `hsn_codes`) stays global | Reasonable for v1, but GST codes genuinely are jurisdiction-specific. Needs a product decision. |
| 2 | ~~`CompanySettings` has no one-row-per-tenant rule~~ | **RESOLVED in Phase 3A**: unique index on `tenantId`, all call sites tenant-scoped. |
| 3 | `JournalEntry.sourceId` is an untyped `String?` | Cannot be a composite FK. Cross-tenant leakage through it is undetectable today. |
| 4 | `task_executions.performedById` points at a global `User` | A user may belong to several tenants; work attribution across tenants needs a product decision. |
| 5 | `location_suggestions.suggestedById` / `uploadedById` columns | Same as above — authorship is platform identity, not tenant data. |
| 6 | `HsnCode` per tenant | If two tenants use different GST classifications, a shared table becomes wrong. Not resolvable without policy. |
| 7 | `OWNER` role is never auto-granted | Nothing in the current data distinguishes an owner from an administrator. Granting it automatically would be an invented elevation. |
| 8 | Reseller billing / subscription / margin | Explicitly out of scope for Phase 2. |
| 9 | Business-number uniqueness scope | `invoiceNumber`, `receiptNumber`, `bookingNumber` etc. are globally `@unique`. With multiple tenants these will eventually collide legitimately. Left global in Phase 3A by instruction; needs a decision before Phase 3B backfills a second tenant. |

---

## 10. What Phase 2 / 3A does NOT do

* Phase 2 does **not** add `tenantId` filters to any API route.
* Phase 2 does **not** make reads or writes tenant-scoped.
* Phase 3A scopes **only `CompanySettings`** (one row per tenant, via
  `src/lib/tenancy/repository.ts`). The other 22 tenant-owned models are still
  reachable unscoped.
* Neither phase adds a tenant selector, tenant switcher or reseller console.
* Neither phase white-labels anything.
* Neither phase changes the session/JWT contract.

**Adding a `tenantId` column provides storage, not isolation.** Comprehensive
tenant-scoped data access is Phase 3B.