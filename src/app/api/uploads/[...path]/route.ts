import { NextRequest, NextResponse } from "next/server";
import fs from "node:fs/promises";
import { withErrorHandling } from "@/lib/api-wrapper";
import { requireActiveTenant } from "@/lib/tenancy/route";
import { resolveReadableUpload } from "@/lib/uploads";

/**
 * Phase 3F Slice 3 — authenticated file retrieval.
 *
 * PREVIOUSLY: unauthenticated, and reading from `process.cwd()/uploads` — a
 * directory that is not where the upload route actually wrote, so the route
 * was both a security hole and broken.
 *
 * NOW: requires an authenticated, active-tenant session, and resolves the
 * requested key only inside the CALLER'S OWN tenant scope. A key belonging to
 * another tenant is reported as 404, not 403, so the response does not reveal
 * that the file exists elsewhere.
 *
 * The legacy `public/uploads` tree is deliberately NOT served here. Those files
 * are still reachable as Next.js static assets; closing that requires
 * relocating files with no ownership record and is reported as an unresolved
 * dependency in docs/tenancy-isolation-3f.md.
 */
export const GET = withErrorHandling(
    async (
        _req: NextRequest,
        { params }: { params: Promise<{ path?: string[] }> },
    ) => {
        const ctx = await requireActiveTenant();
        const { path: segments } = await params;

        const requestedKey = Array.isArray(segments) ? segments.join("/") : "";

        const resolved = resolveReadableUpload(requestedKey, ctx.organizationId);
        // Same response for "not yours" and "does not exist".
        if (!resolved) {
            return new NextResponse("File not found", { status: 404 });
        }

        let buffer: Buffer;
        try {
            buffer = await fs.readFile(resolved.filePath);
        } catch {
            return new NextResponse("File not found", { status: 404 });
        }

        return new NextResponse(new Uint8Array(buffer), {
            headers: {
                "Content-Type": resolved.contentType,
                // Authenticated tenant content must not sit in a shared cache.
                "Cache-Control": "private, no-store",
                "X-Content-Type-Options": "nosniff",
                "Content-Disposition": "inline",
            },
        });
    },
);