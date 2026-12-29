/**
 * Phase 3U-P10: tenant-scoped user administration.
 *
 * The routes are called directly with a mocked session; tenant resolution and
 * every database read/write are real. No global-admin fixture bypasses the
 * membership checks.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import { createOrganization } from "@/lib/tenancy/organization";
import { makeTestPrisma } from "../helpers/test-db";
import { GET, POST } from "@/app/api/users/route";
import { PUT, DELETE } from "@/app/api/users/[id]/route";

const mockAuth = vi.hoisted(() => vi.fn());

vi.mock("@/auth", () => ({
    auth: mockAuth,
    handlers: {},
    signIn: vi.fn(),
    signOut: vi.fn(),
}));

let prisma: PrismaClient;
let orgA = "";
let orgB = "";
let adminA = "";
let staffA = "";
let adminB = "";
let staffB = "";
let editableA = "";
let ownerA = "";

let seq = 0;
const uniq = () => `${Date.now().toString(36)}-${++seq}`;

async function createMember(
    organizationId: string,
    label: string,
    role: "OWNER" | "ADMIN" | "STAFF",
) {
    const user = await prisma.user.create({
        data: {
            email: `p10-${label}-${uniq()}@test.local`,
            name: label,
            password: "x",
            role: role === "OWNER" ? "ADMIN" : role,
        },
    });
    await prisma.organizationMembership.create({
        data: { userId: user.id, organizationId, role },
    });
    return user;
}

function request(method: string, path: string, body?: unknown): NextRequest {
    return new NextRequest(
        new Request(`http://localhost${path}`, {
            method,
            ...(body === undefined
                ? {}
                : {
                      body: JSON.stringify(body),
                      headers: { "content-type": "application/json" },
                  }),
        }),
    );
}

function callPut(id: string, body: unknown) {
    return PUT(request("PUT", `/api/users/${id}`, body), {
        params: Promise.resolve({ id }),
    });
}

function callDelete(id: string) {
    return DELETE(request("DELETE", `/api/users/${id}`), {
        params: Promise.resolve({ id }),
    });
}

function asAdmin(userId: string) {
    mockAuth.mockResolvedValue({ user: { id: userId } });
}

beforeAll(async () => {
    prisma = makeTestPrisma();

    const a = await createOrganization({ name: `P10 User A ${uniq()}`, type: "TENANT" }, prisma);
    const b = await createOrganization({ name: `P10 User B ${uniq()}`, type: "TENANT" }, prisma);
    orgA = a.id;
    orgB = b.id;

    adminA = (await createMember(orgA, "admin-a", "ADMIN")).id;
    staffA = (await createMember(orgA, "staff-a", "STAFF")).id;
    editableA = (await createMember(orgA, "editable-a", "STAFF")).id;
    ownerA = (await createMember(orgA, "owner-a", "OWNER")).id;
    adminB = (await createMember(orgB, "admin-b", "ADMIN")).id;
    staffB = (await createMember(orgB, "staff-b", "STAFF")).id;
});

afterAll(async () => {
    await prisma.$disconnect();
});

beforeEach(() => {
    mockAuth.mockReset();
});

describe("P10 user administration isolation", () => {
    it("lists only the active tenant's members and never returns credentials", async () => {
        asAdmin(adminA);
        const res = await GET();
        expect(res.status).toBe(200);

        const body = (await res.json()) as Array<Record<string, unknown>>;
        expect(body.map((u) => u.id).sort()).toEqual(
            [adminA, staffA, editableA, ownerA].sort(),
        );

        for (const user of body) {
            expect(user).not.toHaveProperty("password");
            expect(user).not.toHaveProperty("plainPassword");
            expect(Object.keys(user).sort()).toEqual(
                ["createdAt", "email", "id", "isActive", "name", "role"].sort(),
            );
        }

        expect(body.find((u) => u.id === adminB)).toBeUndefined();
        expect(body.find((u) => u.id === staffB)).toBeUndefined();
    });

    it("rejects STAFF membership from user administration", async () => {
        asAdmin(staffA);
        expect((await GET()).status).toBe(403);

        const res = await POST(
            request("POST", "/api/users", {
                name: "Nope",
                email: `nope-${uniq()}@test.local`,
                password: "secret123",
                role: "STAFF",
            }),
        );
        expect(res.status).toBe(403);
    });

    it("creates a user and its active-tenant membership atomically without storing plaintext", async () => {
        asAdmin(adminA);
        const email = `p10-created-${uniq()}@test.local`;
        const res = await POST(
            request("POST", "/api/users", {
                name: "Created Staff",
                email,
                password: "secret123",
                role: "STAFF",
            }),
        );

        expect(res.status).toBe(201);
        const body = (await res.json()) as Record<string, unknown>;
        expect(body).not.toHaveProperty("password");
        expect(body).not.toHaveProperty("plainPassword");
        expect(body.role).toBe("STAFF");

        const created = await prisma.user.findUniqueOrThrow({ where: { email } });
        expect(created.plainPassword).toBeNull();
        expect(await bcrypt.compare("secret123", created.password)).toBe(true);

        const membership = await prisma.organizationMembership.findUniqueOrThrow({
            where: {
                userId_organizationId: {
                    userId: created.id,
                    organizationId: orgA,
                },
            },
        });
        expect(membership.role).toBe("STAFF");
        expect(
            await prisma.organizationMembership.count({ where: { userId: created.id } }),
        ).toBe(1);
    });

    it("rejects duplicate email without creating an orphan or a second membership", async () => {
        asAdmin(adminA);
        const beforeUsers = await prisma.user.count();
        const beforeMemberships = await prisma.organizationMembership.count();

        const res = await POST(
            request("POST", "/api/users", {
                name: "Duplicate",
                email: (await prisma.user.findUniqueOrThrow({ where: { id: adminB } })).email,
                password: "secret123",
                role: "STAFF",
            }),
        );

        expect(res.status).toBe(409);
        expect(await prisma.user.count()).toBe(beforeUsers);
        expect(await prisma.organizationMembership.count()).toBe(beforeMemberships);
    });

    it("cannot assign OWNER or any platform role through this endpoint", async () => {
        asAdmin(adminA);
        const res = await POST(
            request("POST", "/api/users", {
                name: "Owner Attempt",
                email: `owner-attempt-${uniq()}@test.local`,
                password: "secret123",
                role: "OWNER",
            }),
        );
        expect(res.status).toBe(400);
    });

    it("cannot update or delete a user from another tenant", async () => {
        asAdmin(adminA);

        const put = await callPut(staffB, { name: "Hijacked" });
        expect(put.status).toBe(404);

        const del = await callDelete(staffB);
        expect(del.status).toBe(404);

        const stillThere = await prisma.user.findUniqueOrThrow({ where: { id: staffB } });
        expect(stillThere.name).toBe("staff-b");
    });

    it("resets a same-tenant password without persisting plaintext", async () => {
        asAdmin(adminA);
        const before = await prisma.user.findUniqueOrThrow({ where: { id: editableA } });

        const res = await callPut(editableA, { password: "new-secret-123" });
        expect(res.status).toBe(200);
        const body = (await res.json()) as Record<string, unknown>;
        expect(body).not.toHaveProperty("password");
        expect(body).not.toHaveProperty("plainPassword");

        const after = await prisma.user.findUniqueOrThrow({ where: { id: editableA } });
        expect(after.password).not.toBe(before.password);
        expect(after.plainPassword).toBeNull();
        expect(await bcrypt.compare("new-secret-123", after.password)).toBe(true);
    });

    it("updates the membership role and keeps the response credential-free", async () => {
        asAdmin(adminA);
        const res = await callPut(editableA, { role: "ADMIN" });
        expect(res.status).toBe(200);
        expect(((await res.json()) as Record<string, unknown>).role).toBe("ADMIN");

        const membership = await prisma.organizationMembership.findUniqueOrThrow({
            where: {
                userId_organizationId: {
                    userId: editableA,
                    organizationId: orgA,
                },
            },
        });
        expect(membership.role).toBe("ADMIN");
    });

    it("refuses to mutate a user shared with another organization", async () => {
        const shared = await createMember(orgA, "shared-a", "STAFF");
        await prisma.organizationMembership.create({
            data: { userId: shared.id, organizationId: orgB, role: "STAFF" },
        });

        asAdmin(adminA);
        const res = await callPut(shared.id, { name: "Cross Tenant Change" });
        expect(res.status).toBe(409);

        const unchanged = await prisma.user.findUniqueOrThrow({ where: { id: shared.id } });
        expect(unchanged.name).toBe("shared-a");
    });

    it("prevents an ADMIN from modifying the owner", async () => {
        asAdmin(adminA);
        const res = await callPut(ownerA, { password: "owner-reset-123" });
        expect(res.status).toBe(403);

        const del = await callDelete(ownerA);
        expect(del.status).toBe(403);
    });

    it("deletes a same-tenant user and its membership", async () => {
        const removable = await createMember(orgA, "removable-a", "STAFF");
        asAdmin(adminA);

        const res = await callDelete(removable.id);
        expect(res.status).toBe(204);
        expect(await prisma.user.findUnique({ where: { id: removable.id } })).toBeNull();
        expect(
            await prisma.organizationMembership.count({ where: { userId: removable.id } }),
        ).toBe(0);
    });
});
