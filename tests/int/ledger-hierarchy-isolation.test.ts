/**
 * Phase 3U-P10: ledger parent ownership and hierarchy integrity.
 *
 * Routes are called directly with a mocked session; tenant resolution, scoped
 * reads and writes are real. Foreign/cyclic parents must be rejected before a
 * write, and corrupt nested rows must never be emitted.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { PrismaClient } from "@prisma/client";
import { createOrganization } from "@/lib/tenancy/organization";
import { makeTestPrisma } from "../helpers/test-db";
import { GET, POST } from "@/app/api/accounting/ledgers/route";
import { GET as GET_BY_ID, PUT } from "@/app/api/accounting/ledgers/[id]/route";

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

let seq = 0;
const uniq = () => `${Date.now().toString(36)}-${++seq}`;

async function createTenant(label: string) {
    const org = await createOrganization(
        { name: `P10 Ledger ${label} ${uniq()}`, type: "TENANT" },
        prisma,
    );
    const user = await prisma.user.create({
        data: {
            email: `p10-ledger-${label}-${uniq()}@test.local`,
            name: `ledger-${label}`,
            password: "x",
            role: "ADMIN",
        },
    });
    await prisma.organizationMembership.create({
        data: { userId: user.id, organizationId: org.id, role: "ADMIN" },
    });
    return { orgId: org.id, userId: user.id };
}

async function makeLedger(organizationId: string, label: string, parentId: string | null = null) {
    return prisma.ledger.create({
        data: {
            name: `${label}-${uniq()}`,
            code: `P10-${label}-${uniq()}`,
            type: "ASSET",
            parentId,
            tenantId: organizationId,
        },
    });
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

function ledgerBody(name: string, parentId: string | null = null) {
    return {
        name,
        code: `P10-BODY-${uniq()}`,
        type: "ASSET",
        parentId,
    };
}

function callPut(id: string, body: unknown) {
    return PUT(request("PUT", `/api/accounting/ledgers/${id}`, body), {
        params: Promise.resolve({ id }),
    });
}

function callGetById(id: string) {
    return GET_BY_ID(request("GET", `/api/accounting/ledgers/${id}`), {
        params: Promise.resolve({ id }),
    });
}

beforeAll(async () => {
    prisma = makeTestPrisma();
    const a = await createTenant("A");
    const b = await createTenant("B");
    orgA = a.orgId;
    orgB = b.orgId;
    adminA = a.userId;
});

afterAll(async () => {
    await prisma.$disconnect();
});

beforeEach(() => {
    mockAuth.mockReset();
    mockAuth.mockResolvedValue({ user: { id: adminA } });
});

describe("P10 ledger hierarchy isolation", () => {
    it("rejects creating a ledger under another tenant's parent", async () => {
        const foreign = await makeLedger(orgB, "foreign");
        const name = `attempt-${uniq()}`;

        const res = await POST(
            request("POST", "/api/accounting/ledgers", ledgerBody(name, foreign.id)),
        );
        expect(res.status).toBe(404);
        expect(await prisma.ledger.count({ where: { name } })).toBe(0);
    });

    it("rejects moving a ledger under another tenant's parent", async () => {
        const own = await makeLedger(orgA, "own");
        const foreign = await makeLedger(orgB, "foreign");

        const res = await callPut(own.id, {
            ...ledgerBody(own.name, foreign.id),
            code: own.code,
            type: own.type,
        });
        expect(res.status).toBe(404);

        const unchanged = await prisma.ledger.findUniqueOrThrow({ where: { id: own.id } });
        expect(unchanged.parentId).toBeNull();
    });

    it("rejects self-parenting", async () => {
        const own = await makeLedger(orgA, "self");

        const res = await callPut(own.id, {
            ...ledgerBody(own.name, own.id),
            code: own.code,
            type: own.type,
        });
        expect(res.status).toBe(400);

        const unchanged = await prisma.ledger.findUniqueOrThrow({ where: { id: own.id } });
        expect(unchanged.parentId).toBeNull();
    });

    it("rejects a cycle over the whole proposed hierarchy", async () => {
        const root = await makeLedger(orgA, "root");
        const child = await makeLedger(orgA, "child", root.id);

        const res = await callPut(root.id, {
            ...ledgerBody(root.name, child.id),
            code: root.code,
            type: root.type,
        });
        expect(res.status).toBe(400);

        const unchanged = await prisma.ledger.findUniqueOrThrow({ where: { id: root.id } });
        expect(unchanged.parentId).toBeNull();
    });

    it("still accepts a valid same-tenant parent and updates path/level", async () => {
        const parent = await makeLedger(orgA, "valid-parent");
        const child = await makeLedger(orgA, "valid-child");

        const res = await callPut(child.id, {
            ...ledgerBody(child.name, parent.id),
            code: child.code,
            type: child.type,
        });
        expect(res.status).toBe(200);

        const updated = await prisma.ledger.findUniqueOrThrow({ where: { id: child.id } });
        expect(updated.parentId).toBe(parent.id);
        expect(updated.level).toBe(1);

        const create = await POST(
            request("POST", "/api/accounting/ledgers", ledgerBody(`new-child-${uniq()}`, parent.id)),
        );
        expect(create.status).toBe(201);
        expect(((await create.json()) as { parentId: string | null }).parentId).toBe(parent.id);
    });

    it("never emits a foreign parent/child after a corrupt link", async () => {
        const root = await makeLedger(orgA, "mixed-root");
        const foreignChild = await makeLedger(orgB, "mixed-foreign-child");

        await prisma.ledger.update({
            where: { id: foreignChild.id },
            data: { parentId: root.id },
        });

        const list = await GET(request("GET", "/api/accounting/ledgers"));
        expect(list.status).toBe(500);
        expect(await list.text()).not.toContain(foreignChild.name);

        const detail = await callGetById(root.id);
        expect(detail.status).toBe(500);
        expect(await detail.text()).not.toContain(foreignChild.name);
    });
});
