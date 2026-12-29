import { NextResponse } from "next/server";
import { auth } from "@/auth";
import {
  resolveTenantContextFromSession,
  TenantContextError,
} from "@/lib/tenancy/context";
import { tenantDb, TenantScopeError } from "@/lib/tenancy/repository";
import { isTenantAdmin } from "@/lib/tenancy/route";
import { initializeTenantSettings } from "@/lib/tenancy/settings-init";

/**
 * Company settings for the ACTIVE tenant.
 *
 * Phase 3A change: previously this route used `companySettings.findFirst()` with
 * no tenant filter AND no authentication, so any caller could read and mutate
 * the single global settings row. It now requires a session and resolves the
 * tenant from the caller's verified membership.
 */

function contextErrorResponse(error: unknown) {
  if (error instanceof TenantContextError) {
    const status = error.name === "NotAuthenticatedError" ? 401 : 403;
    return NextResponse.json({ error: error.message }, { status });
  }
  if (error instanceof TenantScopeError) {
    return NextResponse.json({ error: error.message }, { status: 404 });
  }
  return null;
}

export async function GET() {
  try {
    const session = await auth();
    const ctx = await resolveTenantContextFromSession(session);

    const settings = await initializeTenantSettings(ctx);

    return NextResponse.json(settings);
  } catch (error: unknown) {
    const handled = contextErrorResponse(error);
    if (handled) return handled;
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function PUT(request: Request) {
  try {
        const session = await auth();
        const ctx = await resolveTenantContextFromSession(session);
        if (!isTenantAdmin(ctx)) {
            return NextResponse.json({ error: "Forbidden" }, { status: 403 });
        }

        const data = (await request.json()) as Record<string, unknown>;

    // A caller must never be able to re-point the settings row at another tenant.
    delete data.tenantId;
    delete data.id;

    const scoped = tenantDb(ctx);
        const existing = await scoped.companySettings.findFirst();

    const settings = existing
      ? await scoped.companySettings.update({ where: { id: existing.id }, data })
      : await scoped.companySettings.create({
          data: { ...data, tenantId: ctx.organizationId } as never,
        });

    return NextResponse.json(settings);
  } catch (error: unknown) {
    const handled = contextErrorResponse(error);
    if (handled) return handled;
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
