import { NextRequest, NextResponse } from "next/server";
import {
    assertBelongsToTenant,
    errorResponse,
    isTenantAdmin,
    requireActiveTenant,
} from "@/lib/tenancy/route";
import { tenantDb } from "@/lib/tenancy/repository";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";

/**
 * Receipt print data.
 *
 * Phase 3B Slice 0A: previously unauthenticated. Now requires a session and
 * only renders a receipt belonging to the active tenant (404 otherwise).
 */
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
        const { id } = await params;

    const ctx = await requireActiveTenant();
    if (!isTenantAdmin(ctx)) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    const receipt = await tenantDb(ctx).receipt.findUnique({
      where: { id },
      include: {
        client: {
          include: {
            city: true,
          },
        },
        invoice: {
          include: {
            booking: {
              include: {
                holding: {
                  include: {
                    city: true,
                    holdingType: true,
                  },
                },
              },
            },
            hsnCode: true,
          },
        },
      },
    });

    assertBelongsToTenant(receipt, ctx, "Receipt");
    // Phase 3D Slice 2: verify the nested invoice/booking/holding chain too.
    assertTenantOwnedTree(receipt, ctx);

    const settings = await tenantDb(ctx).companySettings.findFirst();

    return NextResponse.json({ ...receipt, settings });
  } catch (error) {
    const response = errorResponse(error);
    if (response.status < 500) return response;
    console.error("[GET /api/receipts/[id]/print]", error);
    return NextResponse.json(
      { error: "Failed to fetch receipt print data" },
      { status: 500 }
    );
  }
}