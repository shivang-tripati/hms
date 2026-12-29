import { redirect } from "next/navigation";
import type { VerifiedTenantContext } from "./context";
import { isTenantAdmin, requireActiveTenant } from "./route";

/**
 * Page-level tenant guards (Phase 3U-P11 B2).
 *
 * Pages render the shell; APIs still enforce the same policy. These helpers
 * resolve the validated membership for UI branching and redirect instead of
 * throwing so a page never renders tenant data without a verified context.
 */
export async function requireTenantPage(): Promise<VerifiedTenantContext> {
    try {
        return await requireActiveTenant();
    } catch {
        redirect("/login");
    }
}

export async function requireTenantAdminPage(): Promise<VerifiedTenantContext> {
    const ctx = await requireTenantPage();
    if (!isTenantAdmin(ctx)) redirect("/");
    return ctx;
}

export async function requireTenantStaffPage(): Promise<VerifiedTenantContext> {
    const ctx = await requireTenantPage();
    if (ctx.role !== "STAFF") redirect("/");
    return ctx;
}
