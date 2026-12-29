import { NextRequest, NextResponse } from "next/server";
import { errorResponse, isTenantAdmin, requireActiveTenant } from "@/lib/tenancy/route";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";
import { tenantDb } from "@/lib/tenancy/repository";

export async function GET(request: NextRequest) {
    try {
        const ctx = await requireActiveTenant();
        if (!isTenantAdmin(ctx)) {
            return NextResponse.json({ error: "Forbidden" }, { status: 403 });
        }
        const scoped = tenantDb(ctx);
                const { searchParams } = new URL(request.url);
        const ledgerId = searchParams.get("ledgerId");
        const from = searchParams.get("from");
        const to = searchParams.get("to");

        if (!ledgerId) {
            return NextResponse.json({ error: "ledgerId is required" }, { status: 400 });
        }

        const where: any = {
            ledgerId,
            journal: { status: "POSTED" },
        };

        if (from || to) {
            where.journal.entryDate = {};
            if (from) where.journal.entryDate.gte = new Date(from);
            if (to) where.journal.entryDate.lte = new Date(to);
        }

        const lines = await scoped.journalLine.findMany({
            where,
            orderBy: { journal: { entryDate: "asc" } },
            include: {
                journal: {
                    select: {
                        id: true,
                        entryNumber: true,
                        entryDate: true,
                        description: true,
                        source: true,
                    },
                },
            },
        });

        // Get the ledger info
        const ledger = await scoped.ledger.findUnique({
            where: { id: ledgerId },
        });

        // Compute running balance
        let runningBalance = 0;
        const isNaturalDebit =
            ledger?.type === "ASSET" || ledger?.type === "EXPENSE";

        const enrichedLines = lines.map((line: any) => {
            const debit = Number(line.debit || 0);
            const credit = Number(line.credit || 0);

            if (isNaturalDebit) {
                runningBalance += debit - credit;
            } else {
                runningBalance += credit - debit;
            }

            return {
                ...line,
                runningBalance,
            };
        });

    // Phase 3J Step 2: nested journal rows must belong to this tenant.
    assertTenantOwnedTree(lines, ctx);
        return NextResponse.json({
            ledger,
            lines: enrichedLines,
            closingBalance: runningBalance,
        });
    } catch (error) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[GET /api/accounting/reports/general-ledger]", error);
        return NextResponse.json({ error: "Failed to generate general ledger report" }, { status: 500 });
    }
}
