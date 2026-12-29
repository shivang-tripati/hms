/**
 * Phase 3U-P10: the receipt form's cash/bank ledger options must come from the
 * active tenant, not the global ledger table.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { PrismaClient } from "@prisma/client";
import { createOrganization } from "@/lib/tenancy/organization";
import { makeTestPrisma } from "../helpers/test-db";

const mockAuth = vi.hoisted(() => vi.fn());
const mockApiFetch = vi.hoisted(() => vi.fn());
type ReceiptFormProps = {
    cashBankLedgers: Array<{ id: string; name: string }>;
};

const mockReceiptForm = vi.hoisted(() =>
    vi.fn((props: ReceiptFormProps) => {
        void props;
        return null;
    }),
);

vi.mock("@/auth", () => ({
    auth: mockAuth,
    handlers: {},
    signIn: vi.fn(),
    signOut: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
    apiFetch: mockApiFetch,
}));

vi.mock("@/components/finance/receipt-form", () => ({
    ReceiptForm: mockReceiptForm,
}));

import NewReceiptPage from "@/app/billing/receipts/new/page";

let prisma: PrismaClient;
let adminA = "";

let seq = 0;
const uniq = () => `${Date.now().toString(36)}-${++seq}`;

async function createTenant(label: string) {
    const org = await createOrganization(
        { name: `P10 Receipt ${label} ${uniq()}`, type: "TENANT" },
        prisma,
    );
    const user = await prisma.user.create({
        data: {
            email: `p10-receipt-${label}-${uniq()}@test.local`,
            name: `receipt-${label}`,
            password: "x",
            role: "ADMIN",
        },
    });
    await prisma.organizationMembership.create({
        data: { userId: user.id, organizationId: org.id, role: "ADMIN" },
    });
    return { orgId: org.id, userId: user.id };
}

async function makeLedger(
    organizationId: string,
    name: string,
    flags: { isCash?: boolean; isBank?: boolean; isGroup?: boolean } = {},
) {
    return prisma.ledger.create({
        data: {
            name,
            code: `P10-R-${uniq()}`,
            type: "ASSET",
            tenantId: organizationId,
            ...flags,
        },
    });
}

beforeAll(async () => {
    prisma = makeTestPrisma();
    const a = await createTenant("A");
    const b = await createTenant("B");
    adminA = a.userId;

    await makeLedger(a.orgId, "A Cash", { isCash: true });
    await makeLedger(a.orgId, "A Bank", { isBank: true });
    await makeLedger(a.orgId, "A Cash Group", { isCash: true, isGroup: true });
    await makeLedger(b.orgId, "B Cash", { isCash: true });
    await makeLedger(b.orgId, "B Bank", { isBank: true });

    mockAuth.mockResolvedValue({ user: { id: adminA } });
    mockApiFetch.mockResolvedValue([]);
});

afterAll(async () => {
    await prisma.$disconnect();
});

describe("P10 receipt page isolation", () => {
    it("passes only the active tenant's eligible cash/bank ledgers to the form", async () => {
        mockReceiptForm.mockClear();

        renderToStaticMarkup(await NewReceiptPage());

        expect(mockReceiptForm).toHaveBeenCalledTimes(1);
        const props = mockReceiptForm.mock.calls[0][0];

        expect(props.cashBankLedgers.map((ledger) => ledger.name)).toEqual([
            "A Bank",
            "A Cash",
        ]);
        expect(props.cashBankLedgers.map((ledger) => ledger.name)).not.toContain("B Cash");
        expect(props.cashBankLedgers.map((ledger) => ledger.name)).not.toContain("B Bank");
        expect(props.cashBankLedgers.map((ledger) => ledger.name)).not.toContain("A Cash Group");
    });
});
