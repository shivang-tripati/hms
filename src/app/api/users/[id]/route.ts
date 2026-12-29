import { NextRequest, NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import bcrypt from "bcryptjs";
import { requireActiveTenant, RouteTenantError } from "@/lib/tenancy/route";
import { tenantTransaction } from "@/lib/tenancy/repository";
import {
    TENANT_USER_SELECT,
    assertUserAdmin,
    assertUserHasNoOtherMemberships,
    deleteTenantUser,
    findTenantUser,
    toTenantUser,
} from "@/lib/tenancy/user-admin";

const updateUserSchema = z
    .object({
        name: z.string().trim().min(2, "Name must be at least 2 characters").max(200).optional(),
        email: z.string().trim().email("Invalid email address").max(320).optional(),
        password: z.string().min(6, "Password must be at least 6 characters").max(200).optional(),
        role: z.enum(["ADMIN", "STAFF"]).optional(),
        isActive: z.boolean().optional(),
    })
    .strict()
    .refine((data) => Object.keys(data).length > 0, {
        message: "No fields to update",
    });

function prismaCode(error: unknown): string | undefined {
    if (typeof error !== "object" || error === null) return undefined;
    return (error as { code?: string }).code;
}

function errorResponse(error: unknown, label: string, fallback: string): NextResponse {
    if (error instanceof RouteTenantError) {
        return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof z.ZodError) {
        return NextResponse.json({ error: error.issues }, { status: 400 });
    }
    if (error instanceof SyntaxError) {
        return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }
    if (prismaCode(error) === "P2002") {
        return NextResponse.json(
            { error: "A user with this email already exists" },
            { status: 409 },
        );
    }
    if (prismaCode(error) === "P2025") {
        return NextResponse.json({ error: "User not found" }, { status: 404 });
    }
    console.error(label, error);
    return NextResponse.json({ error: fallback }, { status: 500 });
}

export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const ctx = await requireActiveTenant();
        assertUserAdmin(ctx);

        const { id } = await params;
        const parsed = updateUserSchema.parse(await request.json());

        if (id === ctx.userId && parsed.isActive === false) {
            return NextResponse.json(
                { error: "Cannot deactivate your own account" },
                { status: 400 },
            );
        }

        const target = await findTenantUser(id, ctx.organizationId);
        if (!target) {
            return NextResponse.json({ error: "User not found" }, { status: 404 });
        }

        await assertUserHasNoOtherMemberships(id, ctx.organizationId);

        if (target.role === "OWNER" && ctx.role !== "OWNER") {
            return NextResponse.json({ error: "Forbidden" }, { status: 403 });
        }
        if (target.role === "OWNER" && parsed.role !== undefined) {
            return NextResponse.json(
                { error: "The owner role cannot be changed from this endpoint" },
                { status: 400 },
            );
        }

        const updateData: Prisma.UserUpdateInput = {};
        if (parsed.name !== undefined) updateData.name = parsed.name;
        if (parsed.email !== undefined) updateData.email = parsed.email.toLowerCase();
        if (parsed.role !== undefined) updateData.role = parsed.role;
        if (parsed.isActive !== undefined) updateData.isActive = parsed.isActive;
        if (parsed.password !== undefined) {
            updateData.password = await bcrypt.hash(parsed.password, 10);
        }

        const updated = await tenantTransaction(ctx, async (tx) => {
            const user =
                Object.keys(updateData).length > 0
                    ? await tx.user.update({
                          where: { id },
                          data: updateData,
                          select: TENANT_USER_SELECT,
                      })
                    : target.user;

            if (parsed.role !== undefined) {
                await tx.organizationMembership.update({
                    where: {
                        userId_organizationId: {
                            userId: id,
                            organizationId: ctx.organizationId,
                        },
                    },
                    data: { role: parsed.role },
                });
            }

            return toTenantUser(user, parsed.role ?? target.role);
        });

        return NextResponse.json(updated);
    } catch (error) {
        return errorResponse(error, "[PUT /api/users/[id]]", "Failed to update staff user");
    }
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const ctx = await requireActiveTenant();
        assertUserAdmin(ctx);

        const { id } = await params;

        if (id === ctx.userId) {
            return NextResponse.json(
                { error: "Cannot delete your own account" },
                { status: 400 },
            );
        }

        const target = await findTenantUser(id, ctx.organizationId);
        if (!target) {
            return NextResponse.json({ error: "User not found" }, { status: 404 });
        }

        await assertUserHasNoOtherMemberships(id, ctx.organizationId);

        if (target.role === "OWNER") {
            return NextResponse.json(
                { error: "Owner accounts cannot be deleted from this endpoint" },
                { status: 403 },
            );
        }

        await deleteTenantUser(id);
        return new NextResponse(null, { status: 204 });
    } catch (error) {
        return errorResponse(error, "[DELETE /api/users/[id]]", "Failed to delete staff user");
    }
}
