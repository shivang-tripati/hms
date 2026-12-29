/**
 * Upload storage helpers (Phase 3F, Slice 3).
 *
 * Ownership model: UPLOADS ARE TENANT-OWNED. Callers are:
 *   - settings-client.tsx       -> company logo / signature (tenant settings)
 *   - contract-form.tsx         -> contract document (ownership contract)
 *   - document-upload.tsx       -> vendor KYC documents
 *   - photo-upload.tsx / multi-photo-upload.tsx -> holding / task photos
 * Every one of those is a tenant-owned record, so an upload performed by a
 * signed-in tenant user is that tenant's file.
 *
 * Storage keys are namespaced by a SERVER-DERIVED tenant id:
 *     <tenantId>/<uuid>.<ext>
 * The tenant segment is never taken from the request. That makes ownership
 * checkable at retrieval time without needing a new database model, and it is
 * what stops one tenant reading another tenant's file by guessing a key.
 *
 * KNOWN, UNRESOLVED DEPENDENCY (reported, not silently ignored)
 *   Files written BEFORE this change live in `public/uploads/<uuid>.<ext>` and
 *   are served by Next.js as static assets with NO authorization. Roughly 87
 *   such files exist locally, including at least one real vendor KYC PDF whose
 *   URL is stored in `vendors.kycDocumentUrl`. Closing that exposure requires
 *   relocating those files and rewriting the stored URLs, and there is no
 *   ownership record to backfill them from. That needs a product decision and a
 *   data migration, so it is out of scope here — see docs/tenancy-isolation-3f.md.
 */

import path from "node:path";
import { randomUUID } from "node:crypto";

/** Root for authenticated uploads. OUTSIDE `public/`, so Next cannot serve it. */
export const UPLOAD_ROOT = path.join(process.cwd(), "storage", "uploads");

/**
 * Legacy location, still served statically by Next. Read-only here.
 */
export const LEGACY_PUBLIC_UPLOAD_ROOT = path.join(process.cwd(), "public", "uploads");

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB

/** Extensions we are willing to store, mapped to their content type. */
export const ALLOWED_UPLOAD_TYPES: Record<string, string> = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".pdf": "application/pdf",
};

export class UploadValidationError extends Error {
    readonly status: number;
    constructor(message: string, status = 400) {
        super(message);
        this.name = "UploadValidationError";
        this.status = status;
    }
}

/**
 * Reduce a client-supplied filename to a safe extension.
 *
 * The original name is never used for the stored filename — only its
 * extension is, after being matched against an allow-list. That prevents
 * `evil.html`, `x.php` or `a../../b.svg` from becoming a stored filename, and
 * prevents HTML/SVG uploads from being served back as active content.
 */
export function safeExtension(originalName: string): string {
    const ext = path.extname(originalName ?? "").toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(ALLOWED_UPLOAD_TYPES, ext)) {
        throw new UploadValidationError(
            `Unsupported file type "${ext || "(none)"}". Allowed: ` +
                Object.keys(ALLOWED_UPLOAD_TYPES).join(", "),
        );
    }
    return ext;
}

/**
 * Build the storage key and on-disk path for an upload.
 *
 * @param tenantId SERVER-derived tenant id. Never from the request body.
 */
export function buildUploadTarget(
    tenantId: string,
    originalName: string,
): { key: string; filePath: string; contentType: string } {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(tenantId)) {
        throw new UploadValidationError("Invalid tenant scope for an upload.");
    }
    const ext = safeExtension(originalName);
    const key = `${tenantId}/${randomUUID()}${ext}`;
    // Defence in depth: key is server-built from a validated tenant id and a
    // uuid, but assert it still resolves inside the upload root.
    const filePath = path.join(UPLOAD_ROOT, key);
    if (path.relative(UPLOAD_ROOT, filePath).startsWith("..")) {
        throw new UploadValidationError("Resolved upload path escapes the storage root.");
    }
    return { key, filePath, contentType: ALLOWED_UPLOAD_TYPES[ext] };
}

export function assertUploadSize(size: number): void {
    if (size <= 0) {
        throw new UploadValidationError("Uploaded file is empty.");
    }
    if (size > MAX_UPLOAD_BYTES) {
        throw new UploadValidationError(
            `File exceeds the ${Math.floor(MAX_UPLOAD_BYTES / 1024 / 1024)} MB limit.`,
            413,
        );
    }
}

/**
 * Resolve a request path to a stored file, refusing cross-tenant access.
 *
 * @returns the absolute path and content type, or null when the key is not
 *          readable by this tenant.
 */
export function resolveReadableUpload(
    requestedKey: string,
    tenantId: string,
): { filePath: string; contentType: string } | null {
    const segments = (requestedKey ?? "").split("/").filter(Boolean);
    if (segments.length !== 2) return null;

    const [scope, name] = segments;
    // Path traversal defence: reject anything that is not a plain filename.
    if (name !== path.basename(name) || name.includes("\\") || name.includes("..")) return null;
    if (!/^[A-Za-z0-9_-]{1,64}\.[a-z0-9]{1,8}$/.test(name)) return null;

    // Ownership check: the storage key must be inside the caller's own scope.
    if (scope !== tenantId) return null;

    const filePath = path.join(UPLOAD_ROOT, scope, name);
    if (path.relative(UPLOAD_ROOT, filePath).startsWith("..")) return null;

    const ext = path.extname(name).toLowerCase();
    const contentType = ALLOWED_UPLOAD_TYPES[ext];
    if (!contentType) return null;

    return { filePath, contentType };
}