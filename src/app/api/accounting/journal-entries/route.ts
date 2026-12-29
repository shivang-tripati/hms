import { NextRequest, NextResponse } from "next/server";
import { journalEntrySchema } from "@/lib/validations";
import { generateJournalNumber, validateJournalEntry } from "@/lib/accounting";
import { errorResponse, isTenantAdmin, requireActiveTenant } from "@/lib/tenancy/route";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";
import { tenantDb } from "@/lib/tenancy/repository";
import { assertTenantReferences } from "@/lib/tenancy/relations";

export async function GET(request: NextRequest) {
    try {
        const { searchParams } = new URL(request.url);
        const source = searchParams.get("source");
        const status = searchParams.get("status");
        const from = searchParams.get("fromDate") || searchParams.get("from");
        const to = searchParams.get("toDate") || searchParams.get("to");

        const where: any = {};
        if (source) where.source = source;
        if (status) where.status = status;
        if (from || to) {
            where.entryDate = {};
            if (from) {
                if (from.includes("T")) {
                    where.entryDate.gte = new Date(from);
                } else {
                    const [year, month, day] = from.split("-").map(Number);
                    where.entryDate.gte = new Date(Date.UTC(year, month - 1, day, 0, 0, 0));
                }
            }
            if (to) {
                if (to.includes("T")) {
                    where.entryDate.lte = new Date(to);
                } else {
                    const [year, month, day] = to.split("-").map(Number);
                    where.entryDate.lte = new Date(Date.UTC(year, month - 1, day, 23, 59, 59, 999));
                }
            }
        }

        // Phase 3C: tenant-scoped journal list.
                const ctx = await requireActiveTenant();
                if (!isTenantAdmin(ctx)) {
                    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
                }
                const entries = await tenantDb(ctx).journalEntry.findMany({
            where,
            orderBy: { entryDate: "desc" },
            include: {
                lines: {
                    include: {
                        ledger: { select: { id: true, name: true, code: true, type: true } },
                    },
                },
            },
        });
        // Phase 3J Step 2: nested tenant-owned relations are not filtered
        // by the root predicate; refuse to emit a mixed tree.
        assertTenantOwnedTree(entries, ctx);
        return NextResponse.json(entries);
    } catch (error) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[GET /api/accounting/journal-entries]", error);
        return NextResponse.json({ error: "Failed to fetch journal entries" }, { status: 500 });
    }
}

export async function POST(request: NextRequest) {
    try {
        const ctx = await requireActiveTenant();
        if (!isTenantAdmin(ctx)) {
            return NextResponse.json({ error: "Forbidden" }, { status: 403 });
        }

        const body = await request.json();
        const parsed = journalEntrySchema.parse(body);

        const validation = validateJournalEntry(parsed.lines as any);
        if (!validation.valid) {
            return NextResponse.json({ error: validation.error }, { status: 400 });
        }

        
        // Slice 4: every referenced ledger must belong to this tenant.
        await assertTenantReferences(
            ctx,
            parsed.lines.map((l: any) => ({
                model: "ledger", id: l.ledgerId, label: "Ledger",
            })),
        );

        // Phase 3E: no client argument. The sequence is deliberately global
        // because entryNumber is globally unique — see generateJournalNumber.
        const entryNumber = await generateJournalNumber();

        const journal = await tenantDb(ctx).journalEntry.create({
            data: {
                entryNumber,
                entryDate: parsed.entryDate,
                description: parsed.description,
                source: "MANUAL",
                status: "DRAFT",
                // Phase 3U-P8: journal_entries.tenantId is NOT NULL; stamp the
                // verified context explicitly (the wrapper stamps the same value).
                tenantId: ctx.organizationId,
                // Slice 3: the wrapper stamps the entry; lines are nested,
                // so they are stamped explicitly.
                lines: {
                    create: parsed.lines.map((l: any) => ({
                        ledgerId: l.ledgerId,
                        debit: l.debit || null,
                        credit: l.credit || null,
                        description: l.description,
                        tenantId: ctx.organizationId,
                    })),
                },
            },
            include: {
                lines: {
                    include: { ledger: true },
                },
            },
        });

        return NextResponse.json(journal, { status: 201 });
    } catch (error: any) {
        if (error?.name === "ZodError") {
            return NextResponse.json({ error: error.errors }, { status: 400 });
        }
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[POST /api/accounting/journal-entries]", error);
        return NextResponse.json({ error: error.message || "Failed to create journal entry" }, { status: 500 });
    }
}
