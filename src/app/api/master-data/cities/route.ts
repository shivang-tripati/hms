import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { errorResponse, requireActiveTenant, sharedMasterDataWriteForbidden } from "@/lib/tenancy/route";

export async function GET(request: NextRequest) {
    try {
        await requireActiveTenant();
        const fetchAll = request.nextUrl.searchParams.get("all") === "true";
        const whereClause = fetchAll ? {} : { isActive: true };
        const cities = await prisma.city.findMany({ where: whereClause, orderBy: { name: "asc" } });
        return NextResponse.json(cities);
    } catch (error) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[GET /api/master-data/cities]", error);
        return NextResponse.json({ error: "Failed to fetch cities" }, { status: 500 });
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
