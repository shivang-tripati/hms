/**
 * Phase 3I â€” static guard for unscoped WRITES in tenant-facing routes.
 *
 * Phase 3E closed raw TRANSACTION callbacks. This closes the adjacent hole:
 * a nested write (`photos.create`, `x.createMany`) on a tenant-owned model is
 * NOT stamped by the scoped delegate, so it silently produces a NULL tenantId
 * row. Several such sites existed and were fixed; this fails if one returns.
 *
 * It also rejects a raw `prisma` singleton import in a tenant-facing handler,
 * which is how the four unauthenticated report endpoints hid for three phases.
 */

import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { TENANT_PARENT_REFS, NESTED_TENANT_CHILDREN, TENANT_OWNED_MODELS, SHARED_MODELS, IDENTITY_MODELS } from "../../src/lib/tenancy/models";
import { TENANT_RELATIONS } from "../../scripts/tenancy-integrity";

const ROOT = path.resolve(__dirname, "..", "..");
const API_DIR = path.join(ROOT, "src", "app", "api");

/**
 * Platform-level routes that legitimately write without a tenant.
 * Each entry states WHY it is not tenant-owned and how it is authorized.
 */
const PLATFORM_WRITES: Record<string, string> = {
    ["cron/cleanup"]: "Platform lifecycle job spanning all tenants; authorized by CRON_SECRET and fails closed when unset.",
};

function walk(dir: string): string[] {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const full = path.join(dir, e.name);
        return e.isDirectory() ? walk(full) : full.endsWith(".ts") ? [full] : [];
    });
}

const files = walk(API_DIR);

describe("tenant-facing write paths", () => {
    it("found the route directory", () => {
        expect(files.length).toBeGreaterThan(50);
    });

    it("platform services stamp tenant ownership on tenant-owned creates", () => {
        // Phase 3J: `src/lib/services/maintenance-scheduler.ts` is a cron
        // service outside src/app/api, so the route-only guard missed it. It
        // created `tasks` with a NULL tenantId. Any service that writes a
        // tenant-owned model on the raw client MUST stamp the tenant.
        const svcDir = path.join(ROOT, "src", "lib", "services");
        const offenders: string[] = [];
        for (const file of walk(svcDir)) {
            const src = fs.readFileSync(file, "utf8");
            const rawCreate = /(?<!tenant)\bprisma\.[a-zA-Z]+\s*\.\s*(create|createMany|upsert)\s*\(/g;
            const hits = [...src.matchAll(rawCreate)];
            if (hits.length === 0) continue;
            // Each such create payload must carry a tenantId somewhere.
            if (!/tenantId:\s*[A-Za-z_][\w.]*\.?[\w.]*tenantId|tenantId:\s*ctx\.organizationId/.test(src)) {
                offenders.push(`${path.relative(ROOT, file)} (${hits.length} raw create site(s))`);
            }
        }
        expect(offenders, offenders.join("\n")).toEqual([]);
    });

    it("platform services stamp tenant ownership on tenant-owned creates", () => {
        // Phase 3J: `src/lib/services/maintenance-scheduler.ts` is a cron
        // service outside src/app/api, so the route-only guard missed it. It
        // created `tasks` with a NULL tenantId. Any service that writes a
        // tenant-owned model on the raw client MUST stamp the tenant.
        const svcDir = path.join(ROOT, "src", "lib", "services");
        const offenders: string[] = [];
        for (const file of walk(svcDir)) {
            const src = fs.readFileSync(file, "utf8");
            const rawCreate = /(?<!tenant)\bprisma\.[a-zA-Z]+\s*\.\s*(create|createMany|upsert)\s*\(/g;
            const hits = [...src.matchAll(rawCreate)];
            if (hits.length === 0) continue;
            if (!/tenantId:/.test(src)) {
                offenders.push(`${path.relative(ROOT, file)} (${hits.length} raw create site(s))`);
            }
        }
        expect(offenders, offenders.join("\n")).toEqual([]);
    });

    it("nested photo writes stamp the active tenant", () => {
        const offenders: string[] = [];

        for (const file of files) {
            const rel = path.relative(API_DIR, file);
            if (rel in PLATFORM_WRITES) continue;
            const src = fs.readFileSync(file, "utf8");

            // Only routes that resolve a tenant are in scope.
            if (!/requireActiveTenant|tenantDb\(ctx\)/.test(src)) continue;

            // Only nested WRITES matter, and specifically the ones the scoped
            // delegate does NOT stamp:
            //   - `photos: { create: [...] }` inside a parent's `data`
            //   - `<photoModel>.createMany(...)` reached through an `as any`
            //     cast, which erases the scoped-delegate type
            // A plain `scopedDelegate.photoModel.createMany(...)` IS stamped by
            // `scopedData`, so it is deliberately not flagged here.
            const nestedWrites = [
                ...src.matchAll(/photos\s*:\s*\{\s*(create|createMany|connect|connectOrCreate)\b/g),
                ...src.matchAll(/\(\s*tx\s+as\s+any\s*\)\s*\.\s*(holdingPhoto|taskExecutionPhoto|inspectionPhoto|suggestionPhoto)\.createMany/g),
            ];
            if (nestedWrites.length === 0) continue;

            const stamps =
                /tenantId:\s*(ctx\.organizationId|org\.id|tenantId|[A-Za-z]*\.organizationId)/.test(
                    src,
                );
            if (!stamps) offenders.push(rel);
        }

        expect(offenders, `Unstamped nested photo writes:\n${offenders.join("\n")}`).toEqual([]);
    });

    it("tenant-facing routes do not import the raw prisma singleton for writes", () => {
        const offenders: string[] = [];
        for (const file of files) {
            const rel = path.relative(API_DIR, file);
            if (rel in PLATFORM_WRITES) continue;
            const src = fs.readFileSync(file, "utf8");
            // A route that resolves a tenant AND calls prisma.<write> directly is
            // the pattern that hid the unauthenticated report endpoints. Shared
            // reference models (city, holdingType, hsnCode) carry no tenantId, so
            // writing them on the raw client is intentional.
            if (!/requireActiveTenant/.test(src)) continue;
            const rawWrite = /(?<!tenant)\bprisma\.(?!organization\b)([a-zA-Z]+)\s*\.\s*(create|createMany|update|updateMany|upsert|delete|deleteMany)\s*\(/.exec(
                src,
            );
            if (!rawWrite) continue;
            const model = rawWrite[1];
            if ((SHARED_MODELS as readonly string[]).includes(model)) continue;
            offenders.push(`${rel} -> ${rawWrite[0].trim()}`);
        }
        expect(offenders, offenders.join("\n")).toEqual([]);
    });

    it("platform write exceptions are documented, not a generic allowlist", () => {
        for (const [rel, why] of Object.entries(PLATFORM_WRITES)) {
            expect(why.length, `${rel} needs a stated reason`).toBeGreaterThan(20);
            expect(fs.existsSync(path.join(API_DIR, rel)), `${rel} must exist`).toBe(true);
        }
        // A growing blanket allowlist is how gaps get re-accepted silently.
        expect(Object.keys(PLATFORM_WRITES).length).toBeLessThanOrEqual(3);
    });

    /**
     * Phase 3J: every tenant-owned parent reference in TENANT_PARENT_REFS must
     * stay listed. The delegate enforces these at create time; dropping an entry
     * silently re-opens a cross-tenant attach for that column.
     */
    it("the enforced parent-reference map covers every integrity-checked relation", () => {
        // Table names in the integrity script -> Prisma delegate keys.
        const DELEGATE: Record<string, string> = {
            advertisements: "advertisement",
            bookings: "booking",
            clients: "client",
            holdings: "holding",
            holding_photos: "holdingPhoto",
            inspection_photos: "inspectionPhoto",
            inspections: "inspection",
            invoice_items: "invoiceItem",
            invoices: "invoice",
            journal_entries: "journalEntry",
            journal_lines: "journalLine",
            ledgers: "ledger",
            location_suggestions: "locationSuggestion",
            maintenance_records: "maintenanceRecord",
            ownership_contracts: "ownershipContract",
            payments: "payment",
            receipts: "receipt",
            suggestion_photos: "suggestionPhoto",
            task_execution_photos: "taskExecutionPhoto",
            task_executions: "taskExecution",
            tasks: "task",
            vendors: "vendor",
        };

        const missing: string[] = [];
        for (const rel of TENANT_RELATIONS) {
            const model = DELEGATE[rel.child];
            const parent = DELEGATE[rel.parent];
            if (!model || !parent) continue;
            if (TENANT_PARENT_REFS[model]?.[rel.column] !== parent) {
                missing.push(`${model}.${rel.column} -> ${parent}`);
            }
        }
        expect(missing, `unenforced parent refs:\n${missing.join("\n")}`).toEqual([]);
    });
it("every tenant-owned child relation is covered by nested-write enforcement", () => {
        // Phase 3L: nested Prisma writes bypass the delegate, so
        // NESTED_TENANT_CHILDREN must list EVERY tenant-owned list relation. The
        // schema is the authority, so it is read and compared directly.
        const schema = fs.readFileSync(path.join(ROOT, "prisma", "schema.prisma"), "utf8");

        const models = new Map<string, string>();
        for (const m of schema.matchAll(/model (\w+) \{([\s\S]*?)\n\}/g)) {
            models.set(m[1], m[2]);
        }

        const owned = new Set(TENANT_OWNED_MODELS.map((k) => k.toUpperCase()));
        const uncovered: string[] = [];

        for (const [name, body] of models) {
            if (!owned.has(name.toUpperCase())) continue;
            for (const rel of body.matchAll(/^\s*(\w+)\s+(\w+)\[\]\s*$/gm)) {
                const [, field, target] = rel;
                if (!owned.has(target.toUpperCase())) continue; // shared/identity
                const delegate = name.charAt(0).toLowerCase() + name.slice(1);
                const targetDelegate = target.charAt(0).toLowerCase() + target.slice(1);
                if (NESTED_TENANT_CHILDREN[delegate]?.[field] !== targetDelegate) {
                    uncovered.push(`${delegate}.${field} -> ${targetDelegate}`);
                }
            }
        }

        expect(uncovered, `unenforced nested children:\n${uncovered.join("\n")}`).toEqual([]);
    });

    it("nested enforcement never lists a shared or identity model", () => {
        // A shared table has no tenantId; "enforcing" one would break the
        // legitimate cross-tenant connects (city, suggestedBy).
        const shared = new Set<string>([
            ...SHARED_MODELS.map((s) => s.toUpperCase()),
            ...IDENTITY_MODELS.map((s) => s.toUpperCase()),
        ]);
        const bad: string[] = [];
        for (const [parent, children] of Object.entries(NESTED_TENANT_CHILDREN)) {
            for (const [field, target] of Object.entries(children)) {
                if (shared.has(target.toUpperCase())) bad.push(`${parent}.${field} -> ${target}`);
            }
        }
        expect(bad, `shared/identity models must not be tenant-enforced:\n${bad.join("\n")}`)
            .toEqual([]);
    });
});

describe("no raw SQL in tenant-facing routes", () => {
    it("routes use no $queryRaw/$executeRaw", () => {
        const offenders: string[] = [];
        for (const file of files) {
            const src = fs.readFileSync(file, "utf8");
            if (/\$queryRaw|\$executeRaw|\$queryRawUnsafe|\$executeRawUnsafe/.test(src)) {
                offenders.push(path.relative(API_DIR, file));
            }
        }
        expect(offenders, offenders.join("\n")).toEqual([]);
    });
});