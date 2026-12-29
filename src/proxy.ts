import { NextResponse, type NextRequest } from "next/server";
import NextAuth from "next-auth";
import { authConfig } from "./auth.config";

/**
 * Phase 3G — legacy upload containment.
 *
 * `/uploads/*` used to resolve to `public/uploads/`, which Next.js serves as a
 * static directory with NO authorization. A real vendor KYC PDF sat there.
 *
 * The primary fix is physical: those files now live under
 * `storage/legacy-quarantine/`, which is outside `public/` and therefore absent
 * from the build output. This guard is defence in depth — it makes the legacy
 * path fail closed even if a file is ever reintroduced under `public/uploads/`.
 *
 * It fails CLOSED: the path returns 404 rather than falling through to any
 * other handler. Authorized retrieval lives at `/api/uploads/<tenantId>/<file>`
 * and is unaffected.
 *
 * Deployment note: a reverse proxy or CDN that caches `/uploads/*` from before
 * this change can still serve stale copies. See docs/tenancy-isolation-3g.md.
 */
function blockLegacyUploads(request: NextRequest): NextResponse | null {
    const { pathname } = request.nextUrl;
    if (pathname === "/uploads" || pathname.startsWith("/uploads/")) {
        return new NextResponse("Not found", {
            status: 404,
            headers: { "Cache-Control": "private, no-store" },
        });
    }
    return null;
}

const authProxy = NextAuth(authConfig).auth;

// NextAuth's middleware is typed for the pages/API router shapes; the App
// Router handler signature is what we actually call.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const proxy = async (request: NextRequest, event: any) => {
    const blocked = blockLegacyUploads(request);
    if (blocked) return blocked;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (authProxy as any)(request, event);
};

export const config = {
    matcher: [
        "/uploads/:path*",
        "/((?!api|_next/static|_next/image|favicon.ico|.*\\.png$).*)",
    ],
};