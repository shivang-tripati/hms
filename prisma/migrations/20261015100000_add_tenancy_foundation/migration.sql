-- Phase 2 :: TENANCY FOUNDATION (EXPAND)
--
-- Purely additive. No existing data is read, written or removed here.
--
--   * new `organizations` + `organization_memberships` tables
--   * new nullable "tenantId" column on the 23 tenant-owned tables
--   * one index and one FK per added column
--
-- "tenantId" stays NULLABLE on purpose: the backfill is a separate migration so
-- that this expand step and the backfill can be verified independently, and so
-- the application can be pointed at the new columns before any row is rewritten.
--
-- Deliberately NOT done here:
--   * NOT NULL on "tenantId" (requires a verified backfill + application
--     transition first)
--   * composite foreign keys across tables (would break current writes)
--   * any DROP / table rebuild

-- CreateEnum
CREATE TYPE "OrganizationType" AS ENUM ('RESELLER', 'TENANT');

-- CreateEnum
CREATE TYPE "OrganizationStatus" AS ENUM ('ACTIVE', 'SUSPENDED');

-- CreateEnum
CREATE TYPE "MembershipRole" AS ENUM ('OWNER', 'ADMIN', 'STAFF');

-- CreateTable
CREATE TABLE "organizations" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "type" "OrganizationType" NOT NULL,
    "status" "OrganizationStatus" NOT NULL DEFAULT 'ACTIVE',
    "parentId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "organizations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "organization_memberships" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "role" "MembershipRole" NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "organization_memberships_pkey" PRIMARY KEY ("id")
);

-- Intra-row hierarchy guards. The cross-row rules ("a TENANT's parent must be a
-- RESELLER", "a TENANT may not own a TENANT") cannot be expressed as a CHECK
-- and are enforced in src/lib/tenancy/organization.ts.
ALTER TABLE "organizations"
    ADD CONSTRAINT "organizations_no_self_parent" CHECK ("parentId" IS NULL OR "parentId" <> "id");

-- CreateIndex
CREATE UNIQUE INDEX "organizations_slug_key" ON "organizations"("slug");

-- CreateIndex
CREATE INDEX "organizations_parentId_idx" ON "organizations"("parentId");

-- CreateIndex
CREATE INDEX "organizations_type_status_idx" ON "organizations"("type", "status");

-- CreateIndex
CREATE UNIQUE INDEX "organization_memberships_userId_organizationId_key" ON "organization_memberships"("userId", "organizationId");

-- CreateIndex
CREATE INDEX "organization_memberships_organizationId_idx" ON "organization_memberships"("organizationId");

-- CreateIndex
CREATE INDEX "organization_memberships_userId_idx" ON "organization_memberships"("userId");

-- AlterTable: nullable tenant ownership columns
ALTER TABLE "advertisements" ADD COLUMN     "tenantId" TEXT;
ALTER TABLE "bookings" ADD COLUMN     "tenantId" TEXT;
ALTER TABLE "clients" ADD COLUMN     "tenantId" TEXT;
ALTER TABLE "company_settings" ADD COLUMN     "tenantId" TEXT;
ALTER TABLE "holding_photos" ADD COLUMN     "tenantId" TEXT;
ALTER TABLE "holdings" ADD COLUMN     "tenantId" TEXT;
ALTER TABLE "inspection_photos" ADD COLUMN     "tenantId" TEXT;
ALTER TABLE "inspections" ADD COLUMN     "tenantId" TEXT;
ALTER TABLE "invoice_items" ADD COLUMN     "tenantId" TEXT;
ALTER TABLE "invoices" ADD COLUMN     "tenantId" TEXT;
ALTER TABLE "journal_entries" ADD COLUMN     "tenantId" TEXT;
ALTER TABLE "journal_lines" ADD COLUMN     "tenantId" TEXT;
ALTER TABLE "ledgers" ADD COLUMN     "tenantId" TEXT;
ALTER TABLE "location_suggestions" ADD COLUMN     "tenantId" TEXT;
ALTER TABLE "maintenance_records" ADD COLUMN     "tenantId" TEXT;
ALTER TABLE "ownership_contracts" ADD COLUMN     "tenantId" TEXT;
ALTER TABLE "payments" ADD COLUMN     "tenantId" TEXT;
ALTER TABLE "receipts" ADD COLUMN     "tenantId" TEXT;
ALTER TABLE "suggestion_photos" ADD COLUMN     "tenantId" TEXT;
ALTER TABLE "task_execution_photos" ADD COLUMN     "tenantId" TEXT;
ALTER TABLE "task_executions" ADD COLUMN     "tenantId" TEXT;
ALTER TABLE "tasks" ADD COLUMN     "tenantId" TEXT;
ALTER TABLE "vendors" ADD COLUMN     "tenantId" TEXT;

-- CreateIndex
CREATE INDEX "advertisements_tenantId_idx" ON "advertisements"("tenantId");
CREATE INDEX "bookings_tenantId_idx" ON "bookings"("tenantId");
CREATE INDEX "clients_tenantId_idx" ON "clients"("tenantId");
CREATE INDEX "company_settings_tenantId_idx" ON "company_settings"("tenantId");
CREATE INDEX "holding_photos_tenantId_idx" ON "holding_photos"("tenantId");
CREATE INDEX "holdings_tenantId_idx" ON "holdings"("tenantId");
CREATE INDEX "inspection_photos_tenantId_idx" ON "inspection_photos"("tenantId");
CREATE INDEX "inspections_tenantId_idx" ON "inspections"("tenantId");
CREATE INDEX "invoice_items_tenantId_idx" ON "invoice_items"("tenantId");
CREATE INDEX "invoices_tenantId_idx" ON "invoices"("tenantId");
CREATE INDEX "journal_entries_tenantId_idx" ON "journal_entries"("tenantId");
CREATE INDEX "journal_lines_tenantId_idx" ON "journal_lines"("tenantId");
CREATE INDEX "ledgers_tenantId_idx" ON "ledgers"("tenantId");
CREATE INDEX "location_suggestions_tenantId_idx" ON "location_suggestions"("tenantId");
CREATE INDEX "maintenance_records_tenantId_idx" ON "maintenance_records"("tenantId");
CREATE INDEX "ownership_contracts_tenantId_idx" ON "ownership_contracts"("tenantId");
CREATE INDEX "payments_tenantId_idx" ON "payments"("tenantId");
CREATE INDEX "receipts_tenantId_idx" ON "receipts"("tenantId");
CREATE INDEX "suggestion_photos_tenantId_idx" ON "suggestion_photos"("tenantId");
CREATE INDEX "task_execution_photos_tenantId_idx" ON "task_execution_photos"("tenantId");
CREATE INDEX "task_executions_tenantId_idx" ON "task_executions"("tenantId");
CREATE INDEX "tasks_tenantId_idx" ON "tasks"("tenantId");
CREATE INDEX "vendors_tenantId_idx" ON "vendors"("tenantId");

-- AddForeignKey
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "organization_memberships" ADD CONSTRAINT "organization_memberships_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "organization_memberships" ADD CONSTRAINT "organization_memberships_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "advertisements" ADD CONSTRAINT "advertisements_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "clients" ADD CONSTRAINT "clients_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "company_settings" ADD CONSTRAINT "company_settings_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "holding_photos" ADD CONSTRAINT "holding_photos_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "holdings" ADD CONSTRAINT "holdings_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "inspection_photos" ADD CONSTRAINT "inspection_photos_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "inspections" ADD CONSTRAINT "inspections_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "invoice_items" ADD CONSTRAINT "invoice_items_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "journal_lines" ADD CONSTRAINT "journal_lines_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "ledgers" ADD CONSTRAINT "ledgers_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "location_suggestions" ADD CONSTRAINT "location_suggestions_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "maintenance_records" ADD CONSTRAINT "maintenance_records_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "ownership_contracts" ADD CONSTRAINT "ownership_contracts_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "payments" ADD CONSTRAINT "payments_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "receipts" ADD CONSTRAINT "receipts_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "suggestion_photos" ADD CONSTRAINT "suggestion_photos_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "task_execution_photos" ADD CONSTRAINT "task_execution_photos_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "task_executions" ADD CONSTRAINT "task_executions_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "vendors" ADD CONSTRAINT "vendors_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;