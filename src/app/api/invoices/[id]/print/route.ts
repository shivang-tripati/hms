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
 * Invoice print data.
 *
 * Phase 3B Slice 0A: this route previously had NO authentication. It now
 * requires a session, resolves the active tenant, and only renders an invoice
 * that belongs to that tenant. A guessed invoice id from another tenant returns
 * 404 - indistinguishable from "does not exist".
 *
 * Settings are read for the SAME verified tenant via the tenant-scoped client.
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
    const invoice = await tenantDb(ctx).invoice.findUnique({
      where: { id },
      include: {
        client: {
          include: {
            city: true,
          },
        },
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
        items: {
          include: {
            hsnCode: true,
          },
        },
        receipts: {
          orderBy: { receiptDate: "desc" },
        },
      },
    });

    assertBelongsToTenant(invoice, ctx, "Invoice");
    // Phase 3D Slice 2: verify nested client/booking/items/receipts too.
    assertTenantOwnedTree(invoice, ctx);

    const settings = await tenantDb(ctx).companySettings.findFirst();

    return NextResponse.json({ ...invoice, settings });
  } catch (error) {
    const response = errorResponse(error);
    if (response.status < 500) return response;
    console.error("[GET /api/invoices/[id]/print]", error);
    return NextResponse.json(
      { error: "Failed to fetch invoice print data" },
      { status: 500 }
    );
  }
}