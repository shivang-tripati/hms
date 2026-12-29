import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/db";
import { requireActiveTenant, RouteTenantError } from "@/lib/tenancy/route";
import { tenantTransaction } from "@/lib/tenancy/repository";
import {
    TENANT_USER_SELECT,
    assertUserAdmin,
    toTenantUser,
} from "@/lib/tenancy/user-admin";

const createUserSchema = z.object({
    name: z.string().trim().min(2, "Name must be at least 2 characters").max(200),
    email: z.string().trim().email("Invalid email address").max(320),
    password: z.string().min(6, "Password must be at least 6 characters").max(200),
    role: z.enum(["ADMIN", "STAFF"]).default("STAFF"),
});

function prismaCode(error: unknown): string | undefined {
    if (typeof error !== "object" || error === null) return undefined;
    return (error as { code?: string }).code;
}

export async function GET() {
    try {
        const ctx = await requireActiveTenant();
        assertUserAdmin(ctx);

        const memberships = await prisma.organizationMembership.findMany({
            where: { organizationId: ctx.organizationId },
            orderBy: { user: { createdAt: "desc" } },
            select: {
                role: true,
                user: { select: TENANT_USER_SELECT },
            },
        });

        return NextResponse.json(
            memberships.map(({ role, user }) => toTenantUser(user, role)),
        );
    } catch (error) {
        if (error instanceof RouteTenantError) {
            return NextResponse.json({ error: error.message }, { status: error.status });
        }
        console.error("[GET /api/users]", error);
        return NextResponse.json({ error: "Failed to fetch users" }, { status: 500 });
    }
}

export async function POST(request: NextRequest) {
    try {
        const ctx = await requireActiveTenant();
        assertUserAdmin(ctx);

        const parsed = createUserSchema.parse(await request.json());
        const email = parsed.email.toLowerCase();
        const password = await bcrypt.hash(parsed.password, 10);

        const user = await tenantTransaction(ctx, async (tx) => {
            const created = await tx.user.create({
                data: {
                    name: parsed.name,
                    email,
                    password,
                    role: parsed.role,
                },
                select: TENANT_USER_SELECT,
            });

            await tx.organizationMembership.create({
                data: {
                    userId: created.id,
                    organizationId: ctx.organizationId,
                    role: parsed.role,
                },
            });

            return created;
        });

        return NextResponse.json(toTenantUser(user, parsed.role), { status: 201 });
    } catch (error) {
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
        console.error("[POST /api/users]", error);
        return NextResponse.json({ error: "Failed to create user" }, { status: 500 });
    }
}
