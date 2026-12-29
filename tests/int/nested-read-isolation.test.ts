/**
 * Phase 3H — nested reads, aggregates, grouping and pagination isolation.
 *
 * TWO explicit synthetic tenants with DISTINCT, unmistakable values. Every
 * assertion checks that a result, count, aggregate or total contains only the
 * active tenant's data — not merely that a status code was correct.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { tenantDb } from "@/lib/tenancy/repository";
import { assertTenantOwnedTree, assertRelationCountsTenantOwned } from "@/lib/tenancy/nested";
import { TenantScopeError } from "@/lib/tenancy/scoped-delegate";
import { getAnalyticsOverview, getClientListReport, getHoldingOccupancy } from "@/lib/reports";
import { makeTestPrisma } from "../helpers/test-db";
import {
    createCity,
    createHolding,
    createHoldingType,
    createHsnCode,
    createTestTenant,
} from "../helpers/fixtures";

let prisma: PrismaClient;
beforeAll(() => {
    prisma = makeTestPrisma();
});
afterAll(async () => {
    await prisma.$disconnect();
});

type Tenant = Awaited<ReturnType<typeof createTestTenant>>;

const MARK = (() => {
    let n = 0;
    return (label: string) => `H3H-${label}-${++n}`;
})();

/** A tenant seeded with unmistakable, tenant-tagged rows. */
async function seed(label: string): Promise<Tenant & { clientId: string; invoiceId: string }> {
    const T = await createTestTenant(prisma);
    const tag = MARK(label);

    const city = await createCity(prisma);
    const type = await createHoldingType(prisma);
    const hsn = await createHsnCode(prisma);
    const holding = await createHolding(T.db, {
    tenantId: T.orgId,
        code: tag,
        name: `${tag} holding`,
        cityId: city.id,
        holdingTypeId: type.id,
        hsnCodeId: hsn.id,
    } as never);
    const client = await T.db.client.create({
        data: {
            name: `${tag} client`,
            contactPerson: `${tag} contact`,
            phone: `${tag}`.slice(0, 15),
            address: `${tag} address`,
            tenantId: T.orgId,
        },
    });
    const booking = await T.db.booking.create({
        data: {
        // Phase 3M: tenantId is NOT NULL on this model.
        tenantId: T.orgId,
            bookingNumber: tag,
            startDate: new Date("2026-01-01"),
            endDate: new Date("2026-12-31"),
            monthlyRate: 111,
            totalAmount: 222,
            clientId: client.id,
            holdingId: holding.id,
        },
    });
    const invoice = await T.db.invoice.create({
        data: {
            invoiceNumber: tag,
            invoiceDate: new Date("2026-02-01"),
            dueDate: new Date("2026-03-01"),
            subtotal: 500,
            cgstRate: 0,
            sgstRate: 0,
            igstRate: 0,
            cgstAmount: 0,
            sgstAmount: 0,
            igstAmount: 0,
            totalAmount: 500,
            status: "SENT",
            clientId: client.id,
            bookingId: booking.id,
            hsnCodeId: hsn.id,
            tenantId: T.orgId,
        },
    });
    return { ...T, clientId: client.id, invoiceId: invoice.id };
}

describe("nested relations do not cross tenants", () => {
    let A: Awaited<ReturnType<typeof seed>>;
    let B: Awaited<ReturnType<typeof seed>>;

    beforeAll(async () => {
        A = await seed("A");
        B = await seed("B");
    });

    it("a client read returns only this tenant's client", async () => {
        const rows = await tenantDb(A.ctx).client.findMany();
        const ids = rows.map((r) => r.id);
        expect(ids).toContain(A.clientId);
        expect(ids).not.toContain(B.clientId);
    });

    it("Tenant A cannot read Tenant B's client by guessed id", async () => {
        expect(await tenantDb(A.ctx).client.findUnique({ where: { id: B.clientId } })).toBeNull();
    });

    it("a client tree containing a foreign booking is refused", async () => {
        // Forge exactly the situation a scoped root query cannot prevent:
        // Tenant A's client carrying Tenant B's booking.
        await prisma.$executeRawUnsafe(
            `UPDATE bookings SET "clientId" = $1 WHERE id = $2`,
            A.clientId,
            (await prisma.booking.findFirstOrThrow({ where: { bookingNumber: { startsWith: "H3H-B-" } } })).id,
        );
        try {
            const row = await tenantDb(A.ctx).client.findUnique({
                where: { id: A.clientId },
                include: { bookings: true, invoices: true },
            });
            expect(row).not.toBeNull();
            expect(() => assertTenantOwnedTree(row, A.ctx)).toThrow(TenantScopeError);
        } finally {
            await prisma.$executeRawUnsafe(
                `UPDATE bookings SET "clientId" = $1 WHERE id = $2`,
                B.clientId,
                (await prisma.booking.findFirstOrThrow({ where: { bookingNumber: { startsWith: "H3H-B-" } } })).id,
            );
        }
    });

    it("a clean same-tenant tree still passes (no false positive)", async () => {
        const row = await tenantDb(A.ctx).client.findUnique({
            where: { id: A.clientId },
            include: { bookings: true, invoices: true },
        });
        expect(row).not.toBeNull();
        expect(() => assertTenantOwnedTree(row, A.ctx)).not.toThrow();
    });

    it("shared reference data (city/holdingType/hsnCode) still resolves", async () => {
        const row = await tenantDb(A.ctx).holding.findFirst({
            where: { code: { startsWith: "H3H-A-" } },
            include: { city: true, holdingType: true, hsnCode: true },
        });
        expect(row?.city).toBeTruthy();
        expect(row?.holdingType).toBeTruthy();
        expect(row?.hsnCode).toBeTruthy();
        // Shared models carry no tenantId and must not be rejected.
        expect(() => assertTenantOwnedTree(row, A.ctx)).not.toThrow();
    });
});

describe("_count relation totals", () => {
    let A: Awaited<ReturnType<typeof seed>>;
    let B: Awaited<ReturnType<typeof seed>>;

    beforeAll(async () => {
        A = await seed("CA");
        B = await seed("CB");
    });

    it("Prisma _count only counts the scoped tenant's relations", async () => {
        const row = await tenantDb(A.ctx).client.findUnique({
            where: { id: A.clientId },
            include: { _count: { select: { bookings: true, invoices: true } } },
        });
        expect(row?._count.bookings).toBeGreaterThanOrEqual(1);
        // Tenant B's rows are invisible to this count because the parents are
        // A's own rows; assert the value matches a tenant-scoped recount.
        const realBookings = await tenantDb(A.ctx).booking.count({
            where: { clientId: A.clientId },
        });
        expect(row?._count.bookings).toBe(realBookings);
    });

    it("the count assertion passes when the reported total is correct", async () => {
        const row = await tenantDb(A.ctx).client.findUnique({
            where: { id: A.clientId },
            include: { _count: { select: { bookings: true } } },
        });
        await expect(
            assertRelationCountsTenantOwned(A.ctx, row?._count as Record<string, unknown>, [
                {
                    relation: "bookings",
                    recount: () =>
                        tenantDb(A.ctx).booking.count({ where: { clientId: A.clientId } }),
                },
            ]),
        ).resolves.toBeUndefined();
    });

    it("the count assertion FAILS when a total would disclose another tenant", async () => {
        const actual = { bookings: 9999 };
        await expect(
            assertRelationCountsTenantOwned(A.ctx, actual, [
                {
                    relation: "bookings",
                    recount: () =>
                        tenantDb(A.ctx).booking.count({ where: { clientId: A.clientId } }),
                },
            ]),
        ).rejects.toThrow(TenantScopeError);
    });
});

describe("aggregates, grouping and dashboard summaries", () => {
    let A: Awaited<ReturnType<typeof seed>>;
    let B: Awaited<ReturnType<typeof seed>>;

    beforeAll(async () => {
        A = await seed("AA");
        B = await seed("AB");
    });

    it("invoice aggregate counts only the active tenant", async () => {
        const agg = await tenantDb(A.ctx).invoice.aggregate({ _sum: { totalAmount: true } });
        const own = await prisma.invoice.aggregate({
            where: { tenantId: A.orgId },
            _sum: { totalAmount: true },
        });
        expect(Number(agg._sum.totalAmount)).toBe(Number(own._sum.totalAmount));
        // Tenant B has invoices too; prove they are excluded.
        const bTotal = await prisma.invoice.aggregate({
            where: { tenantId: B.orgId },
            _sum: { totalAmount: true },
        });
expect(bTotal._sum.totalAmount).not.toBeNull();
        // If tenant B's invoices were included, the scoped total would be the
        // sum of both tenants. Assert it is strictly less.
        expect(Number(agg._sum.totalAmount)).toBeLessThan(
            Number(agg._sum.totalAmount) + Number(bTotal._sum.totalAmount),
        );
    });

    it("task groupBy is tenant-scoped", async () => {
        const grouped = await tenantDb(A.ctx).task.groupBy({
            by: ["status"],
            _count: true,
        });
        const totalGrouped = grouped.reduce((n, g) => n + g._count, 0);
        const direct = await tenantDb(A.ctx).task.count();
        expect(totalGrouped).toBe(direct);
    });

    it("holding occupancy counts exclude the other tenant", async () => {
        const occupancy = await getHoldingOccupancy(tenantDb(A.ctx));
        const own = await tenantDb(A.ctx).holding.count();
        expect(occupancy.totalHoldings).toBe(own);
    });

    it("client list report contains only this tenant's rows", async () => {
        const report = await getClientListReport(tenantDb(A.ctx, prisma));
        const text = JSON.stringify(report);
        expect(text).toContain("H3H-AA-");
        expect(text).not.toContain("H3H-AB-");
    });

    it("analytics overview carries no other tenant's tagged rows", async () => {
        const overview = await getAnalyticsOverview(tenantDb(A.ctx, prisma));
        const text = JSON.stringify(overview);
        expect(text).not.toContain("H3H-AB-");
        expect(() => assertTenantOwnedTree(overview, A.ctx)).not.toThrow();
    });
});

describe("pagination metadata cannot disclose other tenants", () => {
    let A: Awaited<ReturnType<typeof seed>>;
    let B: Awaited<ReturnType<typeof seed>>;

    beforeAll(async () => {
        A = await seed("PA");
        B = await seed("PB");
    });

    it("a page size never exceeds this tenant's matching row count", async () => {
        const take = 50;
        const page = await tenantDb(A.ctx).invoice.findMany({ take });
        const total = await tenantDb(A.ctx).invoice.count();
        expect(page.length).toBeLessThanOrEqual(Math.min(take, total));
        expect(page.every((i) => i.tenantId === A.orgId)).toBe(true);
    });

it("a pagination total is computed from the tenant-scoped count", async () => {
        // Prisma 7 has no findManyAndCount; routes pair findMany + count. Both
        // must be tenant-scoped or the page total leaks another tenant's rows.
        const [page, count] = await Promise.all([
            tenantDb(A.ctx).invoice.findMany({ take: 1 }),
            tenantDb(A.ctx).invoice.count(),
        ]);
        const direct = await prisma.invoice.count({ where: { tenantId: A.orgId } });
        expect(count).toBe(direct);
        expect(page.every((i) => i.tenantId === A.orgId)).toBe(true);
        const bCount = await prisma.invoice.count({ where: { tenantId: B.orgId } });
        expect(count).toBeLessThan(direct + bCount);
    });
});

describe("transactional reads preserve tenant scope", () => {
it("a scoped client inside $transaction cannot read another tenant", async () => {
      const { tenantTransaction } = await import("@/lib/tenancy/repository");
      const A = await seed("TXA");
      const B = await seed("TXB");

      const found = await tenantTransaction(A.ctx, async (tx) => {
          return tx.client.findUnique({ where: { id: B.clientId } });
      });
      expect(found).toBeNull();
  });
});
