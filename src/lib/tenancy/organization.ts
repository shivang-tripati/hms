/**
 * Organization hierarchy (Phase 2).
 *
 * Server-side enforcement of the rules the schema cannot express:
 *   - a TENANT's parent, when present, must be a RESELLER
 *   - a RESELLER may not be a child of anything
 *   - a TENANT may not own another TENANT
 *   - slugs are normalised and unique
 *
 * Prisma's CHECK constraint only covers the intra-row case (no self-parent).
 * Everything cross-row lives here, because a foreign key cannot express it.
 */

import type { PrismaClient } from "@prisma/client";

export const SLUG_MAX_LENGTH = 64;

export class OrganizationValidationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "OrganizationValidationError";
    }
}

/**
 * Normalise an organization name into a URL-safe slug.
 * "Supreme Media Advertising" -> "supreme-media-advertising"
 * Deterministic and idempotent (slugify(slugify(x)) === slugify(x)).
 */
export function slugifyOrganizationName(name: string): string {
    const slug = name
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "") // strip accents
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, SLUG_MAX_LENGTH)
        .replace(/-+$/g, "");

    if (!slug) {
        throw new OrganizationValidationError(
            `Cannot derive a slug from organization name "${name}".`,
        );
    }
    return slug;
}

export type CreateOrganizationInput = {
    name: string;
    type: "TENANT" | "RESELLER";
    parentId?: string | null;
    slug?: string;
    status?: "ACTIVE" | "SUSPENDED";
};

/** Validate hierarchy rules without touching the database. */
export async function validateOrganizationHierarchy(
    input: CreateOrganizationInput,
    client: PrismaClient,
): Promise<void> {
    if (!input.name?.trim()) {
        throw new OrganizationValidationError("Organization name is required.");
    }

    if (input.type === "RESELLER") {
        if (input.parentId) {
            throw new OrganizationValidationError(
                "A RESELLER organization cannot be a child of another organization. " +
                    "Resellers are top-level by design.",
            );
        }
        return;
    }

    // type === "TENANT"
    if (!input.parentId) return; // direct tenant

    const parent = await client.organization.findUnique({
        where: { id: input.parentId },
        select: { id: true, type: true, status: true },
    });

    if (!parent) {
        throw new OrganizationValidationError(
            `Parent organization "${input.parentId}" does not exist.`,
        );
    }
    if (parent.type !== "RESELLER") {
        throw new OrganizationValidationError(
            `A TENANT's parent must be a RESELLER, but "${parent.id}" is a ${parent.type}. ` +
                `A tenant cannot own another tenant.`,
        );
    }
    if (parent.status !== "ACTIVE") {
        throw new OrganizationValidationError(
            `Parent reseller "${parent.id}" is ${parent.status} and cannot own tenants.`,
        );
    }
}

/**
 * Validate then create an organization. Slug uniqueness is enforced by the DB
 * unique index; this maps Prisma's P2002 into a domain error.
 */
export async function createOrganization(
    input: CreateOrganizationInput,
    client: PrismaClient,
) {
    const slug = input.slug
        ? input.slug.toLowerCase().replace(/[^a-z0-9-]/g, "-")
        : slugifyOrganizationName(input.name);

    if (slug.length > SLUG_MAX_LENGTH) {
        throw new OrganizationValidationError(
            `Slug "${slug}" exceeds ${SLUG_MAX_LENGTH} characters.`,
        );
    }

    await validateOrganizationHierarchy({ ...input, slug }, client);

    try {
        return await client.organization.create({
            data: {
                name: input.name.trim(),
                slug,
                type: input.type,
                status: input.status ?? "ACTIVE",
                parentId: input.parentId ?? null,
            },
        });
    } catch (err) {
        if ((err as { code?: string }).code === "P2002") {
            throw new OrganizationValidationError(
                `An organization with slug "${slug}" already exists.`,
            );
        }
        throw err;
    }
}

/** Throws if the organization id does not exist and is of the expected type. */
export async function assertTenantOrganization(
    organizationId: string,
    client: PrismaClient,
) {
    const org = await client.organization.findUnique({ where: { id: organizationId } });
    if (!org) {
        throw new OrganizationValidationError(
            `Organization "${organizationId}" does not exist.`,
        );
    }
    if (org.type !== "TENANT") {
        throw new OrganizationValidationError(
            `"${organizationId}" is a ${org.type}, not a TENANT. ` +
                `Business records may only be owned by a TENANT.`,
        );
    }
    return org;
}