/**
 * Tenant settings initialisation (Phase 3A).
 *
 * Explicit, idempotent creation of a tenant's settings row.
 *
 * Deliberate design decisions:
 *   * No legacy data is copied. A new tenant must never inherit the legacy
 *     company's GST/PAN/bank details or legal terms.
 *   * Nothing is invented. GST, PAN, bank and signature fields stay NULL for the
 *     operator to enter; only the company name is derived, and only from the
 *     tenant organization's own registered name.
 *   * Idempotent under concurrent requests: the read-then-create path is safe
 *     because company_settings.tenantId is unique, so the worst case is one
 *     losing the race and getting a unique-violation that we surface.
 */

import type { PrismaClient } from "@prisma/client";
import { prisma } from "@/lib/db";
import { tenantDb } from "./repository";
import type { TenantContext } from "./context";

export class SettingsInitializationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "SettingsInitializationError";
    }
}

/**
 * Return the tenant's settings row, creating a minimal one if absent.
 *
 * @throws SettingsInitializationError when the context is record-derived rather
 *         than a verified user membership.
 */
export async function initializeTenantSettings(
    ctx: TenantContext,
    db?: never,
) {
    if (ctx.kind !== "user-membership") {
        throw new SettingsInitializationError(
            "Settings may only be initialised by an authenticated tenant member, " +
                "not from a record-derived context.",
        );
    }

    const scoped = tenantDb(ctx, (db ?? prisma) as never);

    const existing = await scoped.companySettings.findFirst();
    if (existing) return existing;

    return scoped.companySettings.create({
        data: {
            companyName: ctx.organizationName,
            // Phase 3U-P1: the column and relation are required. The scoped
            // delegate still enforces and stamps the same tenant.
            tenantId: ctx.organizationId,
        },
    });
}