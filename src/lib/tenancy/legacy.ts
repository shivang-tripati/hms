/**
 * Legacy tenant identity (Phase 2).
 *
 * The legacy HMS business is identified by its existing `company_settings`
 * row, NOT by a hard-coded name. This mirrors exactly what the backfill
 * migration does, so application code and the migration agree.
 *
 * Verified against the restored production clone:
 *   name  "Supreme Media Advertising"
 *   GST   16BBSPB2699J1Z4   PAN BBSPB2699J   state Tripura
 */

import { PrismaClient } from "@prisma/client";
import { slugifyOrganizationName } from "./organization";

export class LegacyTenantAmbiguityError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "LegacyTenantAmbiguityError";
    }
}

export type LegacyTenantIdentity = {
    /** Deterministic: the Organization id is the company_settings row id. */
    id: string;
    name: string;
    slug: string;
};

/**
 * Resolve the legacy tenant from the existing company_settings row.
 *
 * Throws rather than guessing when the settings row is missing or ambiguous,
 * because inventing a tenant would silently mis-assign business data.
 */
export async function resolveLegacyTenantIdentity(
    client: PrismaClient,
): Promise<LegacyTenantIdentity> {
    const rows = await client.companySettings.findMany({
        select: { id: true, companyName: true },
        orderBy: { id: "asc" },
    });

    if (rows.length === 0) {
        throw new LegacyTenantAmbiguityError(
            "Cannot derive the legacy tenant: company_settings has no row. " +
                "Create the company settings first, then re-run.",
        );
    }
    if (rows.length > 1) {
        throw new LegacyTenantAmbiguityError(
            `Cannot derive the legacy tenant: found ${rows.length} company_settings rows ` +
                `(${rows.map((r) => r.id).join(", ")}). Exactly one is expected for a ` +
                `single-business database. Refusing to guess.`,
        );
    }

    const row = rows[0];
    const name = row.companyName?.trim();
    if (!name) {
        throw new LegacyTenantAmbiguityError(
            `Cannot derive the legacy tenant: company_settings "${row.id}" has an empty companyName.`,
        );
    }

    return { id: row.id, name, slug: slugifyOrganizationName(name) };
}