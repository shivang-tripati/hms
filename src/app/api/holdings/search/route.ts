import { NextRequest, NextResponse } from "next/server";
import { errorResponse, requireActiveTenant } from "@/lib/tenancy/route";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";
import { tenantDb } from "@/lib/tenancy/repository";
import { assertTenantReferences } from "@/lib/tenancy/relations";
import { auth } from "@/auth";

export async function GET(request: NextRequest) {
    try {
        const ctx = await requireActiveTenant();
        const scoped = tenantDb(ctx);
                const session = await auth();
        if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

        const { searchParams } = new URL(request.url);
        const q = searchParams.get("q");

        if (!q || q.trim() === "") {
            return NextResponse.json([]);
        }

        const holdings = await scoped.holding.findMany({
            where: {
                OR: [
                    { code: { contains: q, mode: "insensitive" } },
                    { name: { contains: q, mode: "insensitive" } }
                ]
            },
            take: 10,
            select: {
                id: true,
                code: true,
                name: true
            },
            orderBy: { code: "asc" }
        });

        // Phase 3J Step 2: nested tenant-owned relations are not filtered

        // by the root predicate; refuse to emit a mixed tree.

        assertTenantOwnedTree(holdings, ctx);

        return NextResponse.json(holdings);
    } catch (error) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[GET /api/holdings/search]", error);
        return NextResponse.json({ error: "Search failed" }, { status: 500 });
    }
}
