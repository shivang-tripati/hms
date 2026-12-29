import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { errorResponse, requireActiveTenant, sharedMasterDataWriteForbidden } from "@/lib/tenancy/route";

export async function GET(request: NextRequest) {
    try {
        await requireActiveTenant();
        const fetchAll = request.nextUrl.searchParams.get("all") === "true";
        const whereClause = fetchAll ? {} : { isActive: true };
        const codes = await prisma.hsnCode.findMany({ where: whereClause, orderBy: { code: "asc" } });
        return NextResponse.json(codes);
    } catch (error) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[GET /api/master-data/hsn-codes]", error);
        return NextResponse.json({ error: "Failed to fetch HSN codes" }, { status: 500 });
    }
}

export async function POST() {
    try {
        await requireActiveTenant();
        return sharedMasterDataWriteForbidden();
    } catch (error) {
        return errorResponse(error);
    }
}
