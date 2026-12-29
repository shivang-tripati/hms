import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { makeTestPrisma } from "../helpers/test-db";
import {
    createCity,
    createHolding,
    createHoldingType,
    createHsnCode,
    createTestTenant,
} from "../helpers/fixtures";

const mockAuth = vi.hoisted(() => vi.fn());

vi.mock("@/auth", () => ({
    auth: mockAuth,
    handlers: {},
    signIn: vi.fn(),
    signOut: vi.fn(),
}));

import { POST as tasksPOST } from "@/app/api/tasks/route";
import { PUT as taskPUT } from "@/app/api/tasks/[id]/route";
import { POST as executionPOST } from "@/app/api/tasks/[id]/executions/route";
import { POST as inspectionsPOST } from "@/app/api/inspections/route";
import { POST as maintenancePOST } from "@/app/api/maintenance/route";
import { GET as invoicePrintGET } from "@/app/api/invoices/[id]/print/route";
import { GET as invoiceAnnexureGET } from "@/app/api/invoices/[id]/annexure/route";
import { GET as receiptPrintGET } from "@/app/api/receipts/[id]/print/route";

type Tenant = Awaited<ReturnType<typeof createTestTenant>>;

let prisma: ReturnType<typeof makeTestPrisma>;
let A: Tenant;
let B: Tenant;
let staff: { id: string; name: string };
let otherStaff: { id: string; name: string };
let holdingA: { id: string };
let holdingB: { id: string };
let taskA: { id: string };

function req(path: string, method = "GET", body?: unknown): NextRequest {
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

function withParams<T extends { id: string }>(value: T) {
    return { params: Promise.resolve(value) };
}

function asUser(user: { id: string; name: string } | null) {
    mockAuth.mockResolvedValue(user ? { user } : null);
}

beforeAll(async () => {
    prisma = makeTestPrisma();
    A = await createTestTenant(prisma);
    B = await createTestTenant(prisma);

    const suffix = Date.now().toString(36);
    const staffUser = await prisma.user.create({
        data: { email: `b13-staff-${suffix}@test.local`, name: "B13 Staff", password: "x", role: "STAFF" },
    });
    const otherUser = await prisma.user.create({
        data: { email: `b13-other-${suffix}@test.local`, name: "B13 Other", password: "x", role: "STAFF" },
    });
    await prisma.organizationMembership.createMany({
        data: [
            { userId: staffUser.id, organizationId: A.orgId, role: "STAFF" },
            { userId: otherUser.id, organizationId: A.orgId, role: "STAFF" },
        ],
    });
    staff = { id: staffUser.id, name: "B13 Staff" };
    otherStaff = { id: otherUser.id, name: "B13 Other" };

    const city = await createCity(prisma);
    const holdingType = await createHoldingType(prisma);
    const hsnCode = await createHsnCode(prisma);
    holdingA = await createHolding(prisma, {
        cityId: city.id,
        holdingTypeId: holdingType.id,
        hsnCodeId: hsnCode.id,
        tenantId: A.orgId,
    });
    holdingB = await createHolding(prisma, {
        cityId: city.id,
        holdingTypeId: holdingType.id,
        hsnCodeId: hsnCode.id,
        tenantId: B.orgId,
    });

    taskA = await A.db.task.create({
        data: {
            tenantId: A.orgId,
            title: "B13 assigned task",
            taskType: "INSPECTION",
            scheduledDate: new Date(),
            assignedToId: staff.id,
        },
        select: { id: true },
    });
});

afterAll(async () => {
    await prisma.$disconnect();
});

beforeEach(() => {
    mockAuth.mockReset();
});

describe("B1.3 role policy", () => {
    it("no session -> 401 on every guarded mutation", async () => {
        asUser(null);
        const cases: Array<[string, () => Promise<Response>]> = [
            ["POST /api/tasks", () => tasksPOST(req("/api/tasks", "POST", {}))],
            ["PUT /api/tasks/[id]", () => taskPUT(req("/api/tasks/x", "PUT", {}), withParams({ id: "x" }))],
            ["POST /api/tasks/[id]/executions", () => executionPOST(req("/api/tasks/x/executions", "POST", {}), withParams({ id: "x" }))],
            ["POST /api/inspections", () => inspectionsPOST(req("/api/inspections", "POST", {}))],
            ["POST /api/maintenance", () => maintenancePOST(req("/api/maintenance", "POST", {}))],
            ["GET /api/invoices/[id]/print", () => invoicePrintGET(req("/api/invoices/x/print"), withParams({ id: "x" }))],
            ["GET /api/invoices/[id]/annexure", () => invoiceAnnexureGET(req("/api/invoices/x/annexure"), withParams({ id: "x" }))],
            ["GET /api/receipts/[id]/print", () => receiptPrintGET(req("/api/receipts/x/print"), withParams({ id: "x" }))],
        ];

        for (const [name, invoke] of cases) {
            const res = await invoke();
            expect(res.status, name).toBe(401);
        }
    });

    it("STAFF -> 403 on admin-only mutations and financial prints", async () => {
        asUser(staff);
        const cases: Array<[string, () => Promise<Response>]> = [
            ["POST /api/tasks", () => tasksPOST(req("/api/tasks", "POST", {}))],
            ["PUT /api/tasks/[id]", () => taskPUT(req("/api/tasks/x", "PUT", {}), withParams({ id: "x" }))],
            ["POST /api/inspections", () => inspectionsPOST(req("/api/inspections", "POST", {}))],
            ["POST /api/maintenance", () => maintenancePOST(req("/api/maintenance", "POST", {}))],
            ["GET /api/invoices/[id]/print", () => invoicePrintGET(req("/api/invoices/x/print"), withParams({ id: "x" }))],
            ["GET /api/invoices/[id]/annexure", () => invoiceAnnexureGET(req("/api/invoices/x/annexure"), withParams({ id: "x" }))],
            ["GET /api/receipts/[id]/print", () => receiptPrintGET(req("/api/receipts/x/print"), withParams({ id: "x" }))],
        ];

        for (const [name, invoke] of cases) {
            const res = await invoke();
            expect(res.status, name).toBe(403);
        }
    });

    it("ADMIN can create a task for a member, but not for a foreign or missing holding", async () => {
        asUser({ id: A.ctx.userId, name: "Admin A" });

        const foreign = await tasksPOST(req("/api/tasks", "POST", {
            title: "Foreign holding",
            taskType: "MAINTENANCE",
            scheduledDate: new Date().toISOString(),
            holdingId: holdingB.id,
        }));
        expect(foreign.status).toBe(400);

        const foreignAssignee = await tasksPOST(req("/api/tasks", "POST", {
            title: "Foreign assignee",
            taskType: "INSPECTION",
            scheduledDate: new Date().toISOString(),
            holdingId: holdingA.id,
            assignedTo: staff.id,
        }));
        expect(foreignAssignee.status).toBe(201);

        const unknownAssignee = await tasksPOST(req("/api/tasks", "POST", {
            title: "Unknown assignee",
            taskType: "INSPECTION",
            scheduledDate: new Date().toISOString(),
            assignedTo: B.ctx.userId,
        }));
        expect(unknownAssignee.status).toBe(400);
    });

    it("only the assigned STAFF member may submit a task execution", async () => {
        const body = {
            status: "COMPLETED",
            condition: "GOOD",
            latitude: 1,
            longitude: 2,
            frontViewUrl: "https://example.test/front.jpg",
            leftViewUrl: "https://example.test/left.jpg",
            rightViewUrl: "https://example.test/right.jpg",
        };

        asUser(otherStaff);
        const wrongAssignee = await executionPOST(
            req(`/api/tasks/${taskA.id}/executions`, "POST", body),
            withParams({ id: taskA.id }),
        );
        expect(wrongAssignee.status).toBe(403);

        asUser({ id: A.ctx.userId, name: "Admin A" });
        const admin = await executionPOST(
            req(`/api/tasks/${taskA.id}/executions`, "POST", body),
            withParams({ id: taskA.id }),
        );
        expect(admin.status).toBe(403);

        asUser(staff);
        const ok = await executionPOST(
            req(`/api/tasks/${taskA.id}/executions`, "POST", body),
            withParams({ id: taskA.id }),
        );
        expect(ok.status).toBe(201);
    });

    it("a STAFF member cannot execute another tenant's task", async () => {
        const foreignTask = await B.db.task.create({
            data: {
                tenantId: B.orgId,
                title: "B13 foreign task",
                taskType: "INSPECTION",
                scheduledDate: new Date(),
                assignedToId: staff.id,
            },
            select: { id: true },
        });

        asUser(staff);
        const res = await executionPOST(
            req(`/api/tasks/${foreignTask.id}/executions`, "POST", {
                status: "COMPLETED",
                condition: "GOOD",
                latitude: 1,
                longitude: 2,
                frontViewUrl: "f",
                leftViewUrl: "l",
                rightViewUrl: "r",
            }),
            withParams({ id: foreignTask.id }),
        );
        expect(res.status).toBe(404);
    });

    it("direct inspection and maintenance writes reject a foreign holding", async () => {
        asUser({ id: A.ctx.userId, name: "Admin A" });

        const inspection = await inspectionsPOST(req("/api/inspections", "POST", {
            inspectionDate: new Date().toISOString(),
            inspectorName: "Admin A",
            condition: "GOOD",
            holdingId: holdingB.id,
        }));
        expect(inspection.status).toBe(400);

        const maintenance = await maintenancePOST(req("/api/maintenance", "POST", {
            maintenanceType: "STRUCTURAL_REPAIR",
            description: "Foreign",
            cost: 10,
            performedDate: new Date().toISOString(),
            performedBy: "Admin A",
            holdingId: holdingB.id,
        }));
        expect(maintenance.status).toBe(400);

        const ownInspection = await inspectionsPOST(req("/api/inspections", "POST", {
            inspectionDate: new Date().toISOString(),
            inspectorName: "Admin A",
            condition: "GOOD",
            holdingId: holdingA.id,
        }));
        expect(ownInspection.status).toBe(201);
    });
});
