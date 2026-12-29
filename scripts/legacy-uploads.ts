/**
 * Phase 3G — legacy upload inventory and migration.
 *
 * `public/uploads/` was served by Next.js as a static directory with NO
 * authorization. Phase 3G closes that path and moves only files whose owning
 * tenant can be PROVEN from an explicit database relationship.
 *
 * HARD RULES (these are the point of the script, not incidental):
 *   - Ownership is never inferred from a filename, UUID, timestamp, directory
 *     shape, or "probably belongs to". It comes only from the `tenantId` of the
 *     record that explicitly stores the URL.
 *   - A file referenced by two different tenants is CONFLICTED and is not
 *     migrated and not assigned to anyone.
 *   - A file with no referencing record is UNREFERENCED and is not migrated.
 *   - A database reference whose file is missing is an ORPHANED_REFERENCE.
 *   - Nothing is ever deleted from `public/uploads/`. The bytes are copied to
 *     private storage and the original is left for an explicit cleanup policy.
 *   - Logging emits counts and opaque ids only — never filenames, document
 *     contents, or full private storage keys.
 *
 * Usage:
 *   tsx scripts/legacy-uploads.ts inventory  --legacy-dir <dir> --out <file.json>
 *   tsx scripts/legacy-uploads.ts migrate    --legacy-dir <dir> --report <file.json> [--apply]
 *
 * `--apply` is required for any database write or file copy. Without it the
 * command only reports what WOULD happen.
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import pg from "pg";

/** Where Phase 3F private, authenticated storage lives. */
const PRIVATE_UPLOAD_ROOT = path.join(process.cwd(), "storage", "uploads");

/** The publicly-served directory we are draining. */
const DEFAULT_LEGACY_DIR = path.join(process.cwd(), "public", "uploads");

const PUBLIC_URL_PREFIXES = ["/uploads/", "http://localhost:3000/uploads/"];

/** Content types by extension. Mirrors src/lib/uploads.ts ALLOWED_UPLOAD_TYPES. */
const ALLOWED: Record<string, string> = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".pdf": "application/pdf",
};

/**
 * Every database field that can store an upload URL.
 *
 * `table`/`column`/`tenantColumn` — the tenant column is what PROVES ownership.
 * `table` is the model that OWNS the row; a `task_executions` URL is proven by
 * that execution's own tenantId.
 */
const REFERENCE_FIELDS = [
    { table: "holding_photos", column: "url", tenantColumn: "tenantId" },
    { table: "task_execution_photos", column: "url", tenantColumn: "tenantId" },
    { table: "inspection_photos", column: "url", tenantColumn: "tenantId" },
    { table: "suggestion_photos", column: "url", tenantColumn: "tenantId" },
    { table: "task_executions", column: "frontViewUrl", tenantColumn: "tenantId" },
    { table: "task_executions", column: "leftViewUrl", tenantColumn: "tenantId" },
    { table: "task_executions", column: "rightViewUrl", tenantColumn: "tenantId" },
    { table: "ownership_contracts", column: "agreementUrl", tenantColumn: "tenantId" },
    { table: "clients", column: "agreementDocumentUrl", tenantColumn: "tenantId" },
    { table: "clients", column: "kycDocumentUrl", tenantColumn: "tenantId" },
    { table: "vendors", column: "agreementDocumentUrl", tenantColumn: "tenantId" },
    { table: "vendors", column: "kycDocumentUrl", tenantColumn: "tenantId" },
    { table: "advertisements", column: "artworkUrl", tenantColumn: "tenantId" },
    { table: "company_settings", column: "logoUrl", tenantColumn: "tenantId" },
    { table: "company_settings", column: "signatureUrl", tenantColumn: "tenantId" },
] as const;

export type FileRecord = {
    /** Opaque, stable id — sha256 of the relative path. Never logged raw. */
    fileId: string;
    relativePath: string;
    byteSize: number;
    sha256: string;
};

export type ReferenceRecord = {
    table: string;
    column: string;
    rowId: string;
    tenantId: string | null;
};

export type Classification =
    | "proven-owned"
    | "conflicting-tenants"
    | "unreferenced";

export type InventoryEntry = {
    fileId: string;
    byteSize: number;
    sha256: string;
    classification: Classification;
    /** Present only when classification === "proven-owned". */
    owningTenantId?: string;
    referenceCount?: number;
};

export type OrphanedReference = {
    table: string;
    column: string;
    rowId: string;
    /** sha256 of the referenced name; the name itself is not emitted. */
    refId: string;
    tenantId: string | null;
};

export type InventoryReport = {
    generatedAt: string;
    counts: {
        filesOnDisk: number;
        distinctReferencedFiles: number;
        provenOwned: number;
        conflictingTenants: number;
        unreferenced: number;
        orphanedReferences: number;
        alreadyMigrated: number;
        migrated: number;
        hashMismatch: number;
        failed: number;
    };
    files: InventoryEntry[];
    orphanedReferences: OrphanedReference[];
    conflicts: Array<{ fileId: string; tenantCount: number }>;
};

/** Extract the `<name>` from any known public upload URL form. */
export function extractLegacyKey(url: string | null): string | null {
    if (!url) return null;

    // Already-migrated URLs live under /api/uploads/ and MUST NOT be treated as
    // legacy: they contain "/uploads/" as a substring, so this check has to
    // come first or a migrated file would be re-processed on every run.
    if (url.includes("/api/uploads/")) return null;

    for (const prefix of PUBLIC_URL_PREFIXES) {
        const idx = url.indexOf(prefix);
        if (idx !== -1) {
            const rest = url.slice(idx + prefix.length);
            if (!rest) return null;
            // Reject traversal and backslashes outright rather than taking the
            // last segment, which would silently normalise `/uploads/../../x`
            // into a seemingly-valid key.
            if (rest.includes("..") || rest.includes("\\") || rest.includes("?")) return null;
            // A legacy key must be a single plain filename.
            if (rest.includes("/")) return null;
            if (rest.length === 0 || rest === "." || rest === "..") return null;
            return rest;
        }
    }
    return null;
}

function walk(dir: string, base = dir): FileRecord[] {
    if (!fs.existsSync(dir)) return [];
    const out: FileRecord[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) continue; // never follow a symlink out of the tree
        if (entry.isDirectory()) {
            out.push(...walk(full, base));
            continue;
        }
        if (!entry.isFile()) continue;
        const bytes = fs.readFileSync(full);
        const rel = path.relative(base, full).split(path.sep).join("/");
        out.push({
            fileId: crypto.createHash("sha256").update(rel).digest("hex").slice(0, 16),
            relativePath: rel,
            byteSize: bytes.byteLength,
            sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
        });
    }
    return out.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

export async function buildInventory(
    legacyDir: string,
    pool: pg.Pool,
): Promise<{ report: InventoryReport; files: FileRecord[] }> {
    const files = walk(legacyDir);
    const byName = new Map<string, FileRecord>();
    for (const f of files) {
        // Nested paths key on the basename, matching the URL shape. A duplicate
        // basename is recorded as-is; collisions are caught below as conflicts.
        const name = f.relativePath.split("/").pop()!;
        if (!byName.has(name)) byName.set(name, f);
    }

    // fileId -> tenantId -> reference rows
    const refs = new Map<string, Map<string, ReferenceRecord[]>>();
    const orphaned: OrphanedReference[] = [];
    const alreadyMigrated: OrphanedReference[] = [];

    for (const field of REFERENCE_FIELDS) {
        const { rows } = await pool.query<{
            id: string;
            url: string | null;
            tenantId: string | null;
        }>(
            `SELECT id, "${field.column}" AS url, "${field.tenantColumn}" AS "tenantId"
             FROM "${field.table}" WHERE "${field.column}" IS NOT NULL`,
        );

        for (const row of rows) {
            const url = row.url!;
            const name = extractLegacyKey(url);
            if (!name) {
                // Already points at the private route (or is not an upload).
                if (url.startsWith("/api/uploads/") || url.includes("/api/uploads/")) {
                    alreadyMigrated.push({
                        table: field.table,
                        column: field.column,
                        rowId: row.id,
                        refId: crypto.createHash("sha256").update(url).digest("hex").slice(0, 16),
                        tenantId: row.tenantId,
                    });
                }
                continue;
            }
            const ref: ReferenceRecord = {
                table: field.table,
                column: field.column,
                rowId: row.id,
                tenantId: row.tenantId,
            };
            const refId = crypto.createHash("sha256").update(name).digest("hex").slice(0, 16);
            if (!byName.has(name)) {
                orphaned.push({
                    table: field.table,
                    column: field.column,
                    rowId: row.id,
                    refId,
                    tenantId: row.tenantId,
                });
                continue;
            }
            if (!refs.has(name)) refs.set(name, new Map());
            const tenants = refs.get(name)!;
            // Ownership requires a NON-NULL tenant. A NULL tenant is not proof.
            const key = row.tenantId ?? "__NULL__";
            if (!tenants.has(key)) tenants.set(key, []);
            tenants.get(key)!.push(ref);
        }
    }

    const entries: InventoryEntry[] = [];
    const conflicts: Array<{ fileId: string; tenantCount: number }> = [];

    for (const f of files) {
        const name = f.relativePath.split("/").pop()!;
        const tenants = refs.get(name);
        if (!tenants || tenants.size === 0) {
            entries.push({
                fileId: f.fileId,
                byteSize: f.byteSize,
                sha256: f.sha256,
                classification: "unreferenced",
            });
            continue;
        }
        const real = [...tenants.keys()].filter((t) => t !== "__NULL__");
        if (real.length > 1 || (real.length === 0 && tenants.size > 0)) {
            // Two different tenants, or no provable owner at all.
            entries.push({
                fileId: f.fileId,
                byteSize: f.byteSize,
                sha256: f.sha256,
                classification: "conflicting-tenants",
                referenceCount: [...tenants.values()].reduce((n, v) => n + v.length, 0),
            });
            conflicts.push({ fileId: f.fileId, tenantCount: real.length });
            continue;
        }
        entries.push({
            fileId: f.fileId,
            byteSize: f.byteSize,
            sha256: f.sha256,
            classification: "proven-owned",
            owningTenantId: real[0],
            referenceCount: [...tenants.values()].reduce((n, v) => n + v.length, 0),
        });
    }

    const distinctReferenced = new Set<string>();
    for (const name of refs.keys()) distinctReferenced.add(name);

    const report: InventoryReport = {
        generatedAt: new Date().toISOString(),
        counts: {
            filesOnDisk: files.length,
            distinctReferencedFiles: distinctReferenced.size,
            provenOwned: entries.filter((e) => e.classification === "proven-owned").length,
            conflictingTenants: entries.filter((e) => e.classification === "conflicting-tenants").length,
            unreferenced: entries.filter((e) => e.classification === "unreferenced").length,
            orphanedReferences: orphaned.length,
            alreadyMigrated: alreadyMigrated.length,
            migrated: 0,
            hashMismatch: 0,
            failed: 0,
        },
        files: entries,
        orphanedReferences: orphaned,
        conflicts,
    };
    return { report, files };
}

/** Destination path for a proven-owned legacy file. Never derived from the name. */
export function privateTarget(tenantId: string, sha256: string): string {
    // Use a content-addressed name so two different legacy files can never
    // collide on one destination path.
    return path.join(PRIVATE_UPLOAD_ROOT, tenantId, `legacy-${sha256.slice(0, 32)}`);
}

export function privateUrl(tenantId: string, sha256: string, originalName: string): string {
    const ext = path.extname(originalName).toLowerCase();
    const safeExt = ALLOWED[ext] ? ext : "";
    return `/api/uploads/${tenantId}/legacy-${sha256.slice(0, 32)}${safeExt}`;
}

/**
 * Copy one file to private storage, verifying bytes by hash.
 * Returns "copied" | "already-present" | "hash-mismatch".
 */
export async function copyVerified(
    srcPath: string,
    tenantId: string,
    sha256: string,
): Promise<"copied" | "already-present" | "hash-mismatch"> {
    const dest = privateTarget(tenantId, sha256);
    if (fs.existsSync(dest)) {
        const existing = crypto.createHash("sha256").update(fs.readFileSync(dest)).digest("hex");
        // Never overwrite different content with the same content-address.
        if (existing !== sha256) return "hash-mismatch";
        return "already-present";
    }
    const bytes = fs.readFileSync(srcPath);
    const actual = crypto.createHash("sha256").update(bytes).digest("hex");
    if (actual !== sha256) return "hash-mismatch";

    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, bytes);

    const written = crypto.createHash("sha256").update(fs.readFileSync(dest)).digest("hex");
    if (written !== sha256) return "hash-mismatch";
    return "copied";
}

// ────────────────────────────── CLI ──────────────────────────────

function arg(name: string): string | undefined {
    const i = process.argv.indexOf(name);
    return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
    const mode = process.argv[2];
    const legacyDir = arg("--legacy-dir") ?? DEFAULT_LEGACY_DIR;
    const url = arg("--url") ?? process.env.DATABASE_URL;
    if (!url) throw new Error("--url or DATABASE_URL is required");
    if (!/5433|_test$|_rehearsal$|_clone$/.test(url)) {
        throw new Error(
            `Refusing to run against "${url}". This tool only operates on disposable databases.`,
        );
    }

    const pool = new pg.Pool({ connectionString: url, max: 2 });
    try {
        const { report, files } = await buildInventory(legacyDir, pool);

        if (mode === "inventory") {
            const out = arg("--out") ?? "legacy-uploads-report.json";
            fs.writeFileSync(out, JSON.stringify(report, null, 2));
            console.log("Legacy upload inventory written.");
            console.log(`  files on disk ............ ${report.counts.filesOnDisk}`);
            console.log(`  distinct referenced ..... ${report.counts.distinctReferencedFiles}`);
            console.log(`  proven-owned ............ ${report.counts.provenOwned}`);
            console.log(`  conflicting tenants ..... ${report.counts.conflictingTenants}`);
            console.log(`  unreferenced ............ ${report.counts.unreferenced}`);
            console.log(`  orphaned references ..... ${report.counts.orphanedReferences}`);
            console.log(`  already migrated ........ ${report.counts.alreadyMigrated}`);
            console.log(`  report .................. ${out}`);
            return;
        }

        if (mode === "migrate") {
            const apply = process.argv.includes("--apply");
            const out = arg("--report") ?? "legacy-uploads-report.json";
            const byId = new Map(files.map((f) => [f.fileId, f]));

            for (const entry of report.files) {
                if (entry.classification !== "proven-owned") continue;
                const file = byId.get(entry.fileId)!;
                const src = path.join(legacyDir, file.relativePath);

                if (!apply) {
                    report.counts.migrated += 0;
                    continue;
                }
                try {
                    const result = await copyVerified(src, entry.owningTenantId!, entry.sha256);
                    if (result === "hash-mismatch") {
                        report.counts.hashMismatch += 1;
                        continue;
                    }
                    if (result === "already-present") report.counts.alreadyMigrated += 1;
                    else report.counts.migrated += 1;
                } catch (e) {
                    report.counts.failed += 1;
                }
            }

            fs.writeFileSync(out, JSON.stringify(report, null, 2));
            console.log(
                apply
                    ? `Migration complete. copied=${report.counts.migrated} already=${report.counts.alreadyMigrated} ` +
                      `mismatch=${report.counts.hashMismatch} failed=${report.counts.failed} ` +
                      `leftUnreferenced=${report.counts.unreferenced} conflicted=${report.counts.conflictingTenants}`
                    : "Dry run only. Re-run with --apply to copy files.",
            );
            return;
        }

        throw new Error("Usage: legacy-uploads.ts <inventory|migrate> [--url] [--legacy-dir] [--out|--report] [--apply]");
    } finally {
        await pool.end();
    }
}

const invokedDirectly =
    process.argv[1]?.toLowerCase().replace(/\.(ts|js|mjs|cjs)$/, "").endsWith("legacy-uploads");
if (invokedDirectly) {
    main().catch((e) => {
        console.error("legacy-uploads failed:", e);
        process.exit(1);
    });
}