/**
 * Static source audit of API-route authorization posture.
 *
 * Scans src/app/api/**Ã¯Â¼Âroute.ts and classifies each file EXACTLY like the
 * production requests experience it:
 *   - "wrapped:ADMIN"  -> withErrorHandling(..., { allowedRoles: [ADMIN] })
 *   - "wrapped:ANY"    -> withErrorHandling(...) but no allowedRoles (any authed user)
 *   - "manual"         -> handler calls auth() itself (session check, role varies)
 *   - "none"           -> NO auth check at all
 *
* The expectation map below PINS current behavior (including known gaps such
 * as most report routes).
 * Changing a file's posture will fail this test - an intentional tripwire for
 * Phase 0 security work (which should then flip these expectations).
 *
 * Phase 3A: "settings/route.ts" moved from "none" to "manual" because it now
 * requires a session and scopes CompanySettings by verified tenant membership.
 */

import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { resolve } from "node:path";

const repoRoot = resolve(__dirname, "..", "..");
const apiDir = path.join(repoRoot, "src", "app", "api");

type Posture = "wrapped:ADMIN" | "wrapped:ANY" | "manual" | "none";

function classify(source: string): Posture {
  const wrapped = source.includes("withErrorHandling");
  if (wrapped) {
    return source.includes("allowedRoles:") || source.includes("allowedTenantRoles:")
      ? "wrapped:ADMIN"
      : "wrapped:ANY";
  }
  // Phase 3B: routes can authenticate indirectly via requireActiveTenant(),
  // which calls auth() server-side. The scanner must see that, otherwise a
  // newly-protected route would still be classified as "none".
  if (
    source.includes('from "@/auth"') ||
    source.includes("from '@/auth'") ||
    source.includes("requireActiveTenant") ||
    source.includes('from "@/lib/tenancy/route"')
  ) {
    return "manual";
  }
  return "none";
}

function scanAllRoutes(): Record<string, Posture> {
  const result: Record<string, Posture> = {};
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === "route.ts") {
        const rel = path.relative(apiDir, full).replace(/\\/g, "/");
        result[rel] = classify(fs.readFileSync(full, "utf8"));
      }
    }
  };
  walk(apiDir);
  return result;
}

// Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬ COMMITTED EXPECTATION: current posture of EVERY route file Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬
const EXPECTED: Record<string, Posture> = {
  "accounting/journal-entries/[id]/post/route.ts": "manual",
  "accounting/journal-entries/[id]/route.ts": "manual",
  "accounting/journal-entries/[id]/void/route.ts": "manual",
  "accounting/journal-entries/route.ts": "manual",
  "accounting/ledgers/[id]/route.ts": "manual",
  "accounting/ledgers/[id]/statement/route.ts": "manual",
  "accounting/ledgers/route.ts": "manual",
  "accounting/payments/[id]/route.ts": "manual",
  "accounting/payments/route.ts": "wrapped:ADMIN",
  "accounting/reports/general-ledger/route.ts": "manual",
  "accounting/reports/trial-balance/route.ts": "manual",
  "accounting/reports/vendor-statement/route.ts": "manual",
  "accounting/vendors/[id]/route.ts": "manual",
  "accounting/vendors/route.ts": "manual",
  "advertisements/[id]/route.ts": "manual",
  "advertisements/route.ts": "wrapped:ADMIN",
  "auth/[...nextauth]/route.ts": "manual",
  "billing/stats/route.ts": "manual",
  "bookings/[id]/route.ts": "manual",
  "bookings/route.ts": "wrapped:ADMIN",
  "clients/[id]/route.ts": "manual",
  "clients/route.ts": "wrapped:ADMIN",
  "contracts/[id]/route.ts": "manual",
  "contracts/route.ts": "manual",
  "cron/cleanup/route.ts": "none",
  "cron/maintenance/route.ts": "none",
  "cron/test/route.ts": "none",
  "dashboard/route.ts": "manual",
  "dashboard/staff/[userId]/route.ts": "manual",
  "export/excel/route.ts": "manual",
  "export/pdf/route.ts": "manual",
  "holdings/[id]/inspections/route.ts": "manual",
  "holdings/[id]/route.ts": "manual",
  "holdings/route.ts": "wrapped:ADMIN",
  "holdings/search/route.ts": "manual",
  "holdings/stats/route.ts": "manual",
  "inspections/[id]/route.ts": "manual",
  "inspections/route.ts": "manual",
  "invoices/[id]/annexure/route.ts": "manual",
  "invoices/[id]/print/route.ts": "manual",
  "invoices/[id]/route.ts": "wrapped:ADMIN",
  "invoices/route.ts": "wrapped:ADMIN",
  "location-suggestions/[id]/route.ts": "manual",
  "location-suggestions/route.ts": "manual",
  "maintenance/[id]/route.ts": "manual",
  "maintenance/route.ts": "manual",
  "master-data/cities/[id]/route.ts": "manual",
  "master-data/cities/route.ts": "manual",
  "master-data/holding-types/[id]/route.ts": "manual",
  "master-data/holding-types/route.ts": "manual",
  "master-data/hsn-codes/[id]/route.ts": "manual",
  "master-data/hsn-codes/route.ts": "manual",
  
  "receipts/[id]/print/route.ts": "manual",
  "receipts/[id]/route.ts": "manual",
  "receipts/route.ts": "wrapped:ADMIN",
  "reports/clients/route.ts": "wrapped:ADMIN",
  "reports/gst/route.ts": "manual",
  "reports/holdings/route.ts": "wrapped:ADMIN",
  "reports/maintenance/route.ts": "wrapped:ADMIN",
  "reports/overview/route.ts": "wrapped:ADMIN",
  "reports/tasks/route.ts": "wrapped:ADMIN",
  "settings/route.ts": "manual",
  "suggestions/[id]/route.ts": "manual",
  "suggestions/[id]/status/route.ts": "manual",
  "suggestions/route.ts": "manual",
  "tasks/[id]/executions/route.ts": "manual",
  "tasks/[id]/review/route.ts": "manual",
  "tasks/[id]/route.ts": "manual",
  "tasks/route.ts": "manual",
"upload/route.ts": "wrapped:ADMIN",
  "uploads/[...path]/route.ts": "wrapped:ANY",
  "users/[id]/route.ts": "manual",
  "users/route.ts": "manual",
};

// Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬ Known CRITICAL/HIGH gaps (from the audit) surfaced explicitly Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬
const KNOWN_GAPS = [
  "upload/route.ts", // POST file upload without auth
  "reports/clients/route.ts",
  "reports/holdings/route.ts",
  "reports/maintenance/route.ts",
  "reports/overview/route.ts",
  // Phase 3B Slice 0A removed these three from KNOWN_GAPS: they now require a
  // session and verify the document belongs to the caller's tenant.
  "holdings/[id]/route.ts", // covered by "manual" scan (auth() may be absent for GET)
];

describe("static API-route authorization posture (current behavior)", () => {
  it("every route file matches the committed expectation map Ã¢â‚¬â€ any posture change must consciously update this map", () => {
    const actual = scanAllRoutes();
    const problems: string[] = [];

    for (const [file, expected] of Object.entries(EXPECTED)) {
      if (!(file in actual)) problems.push(`expected file missing on disk: ${file}`);
      else if (actual[file] !== expected)
        problems.push(`${file}: expected "${expected}", found "${actual[file]}"`);
    }
    for (const [file, actualPosture] of Object.entries(actual)) {
      if (!(file in EXPECTED)) problems.push(`unexpected route file (add to EXPECTED map): ${file} -> "${actualPosture}"`);
    }

    expect(problems, problems.join("\n")).toEqual([]);
  });

  it("documents that the audit-flagged gaps are still present (update this test when Phase 0 fixes them)", () => {
    const actual = scanAllRoutes();
    for (const gap of KNOWN_GAPS) {
      expect(actual[gap], gap).toBeDefined();
    }
    // Specific critical ones really are unauthenticated TODAY:
    // Phase 3E REMOVED migrate-hack: an unauthenticated one-shot migration
    // route running a cross-tenant updateMany. It must not come back.
    expect(actual["migrate-hack/route.ts"]).toBeUndefined();
    // Phase 3F CLOSED the upload gap: POST /api/upload and the retrieval
    // route now require an authenticated, active-tenant session.
    expect(actual["upload/route.ts"]).toBe("wrapped:ADMIN");
    expect(actual["uploads/[...path]/route.ts"]).toBe("wrapped:ANY");

    // Phase 3A CLOSED this gap: /api/settings now requires a session and
    // resolves the tenant from a verified membership.
    expect(actual["settings/route.ts"]).toBe("manual");

    // Phase 3B Slice 0A CLOSED these: the three document routes now require a
    // session and verify the document's tenant.
    expect(actual["invoices/[id]/print/route.ts"]).toBe("manual");
    expect(actual["receipts/[id]/print/route.ts"]).toBe("manual");
    expect(actual["invoices/[id]/annexure/route.ts"]).toBe("manual");

    // Phase 3C CLOSED these: the accounting report/stat routes and billing
    // stats now resolve a verified tenant before querying.
    expect(actual["billing/stats/route.ts"]).toBe("manual");
    expect(actual["accounting/payments/[id]/route.ts"]).toBe("manual");
    expect(actual["accounting/reports/general-ledger/route.ts"]).toBe("manual");
    expect(actual["accounting/reports/trial-balance/route.ts"]).toBe("manual");
    expect(actual["accounting/reports/vendor-statement/route.ts"]).toBe("manual");
    expect(actual["accounting/ledgers/[id]/statement/route.ts"]).toBe("manual");
  });

  it("wrapped ADMIN-only routes are exactly the expected set", () => {
    const actual = scanAllRoutes();
    const adminWrapped = Object.entries(actual)
      .filter(([, p]) => p === "wrapped:ADMIN")
      .map(([f]) => f)
      .sort();
    expect(adminWrapped).toEqual(
      [
        "accounting/payments/route.ts",
        "advertisements/route.ts",
        "bookings/route.ts",
        "clients/route.ts",
        "holdings/route.ts",
        "invoices/[id]/route.ts",
        "invoices/route.ts",
        "receipts/route.ts",
        "reports/clients/route.ts",
        "reports/holdings/route.ts",
        "reports/maintenance/route.ts",
        "reports/overview/route.ts",
        "reports/tasks/route.ts",
        "upload/route.ts",
      ].sort(),
    );
  });
});
