import { NextRequest, NextResponse } from "next/server";
import { errorResponse, isTenantAdmin, requireActiveTenant } from "@/lib/tenancy/route";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";
import { tenantDb } from "@/lib/tenancy/repository";
import { assertTenantReferences } from "@/lib/tenancy/relations";
import { taskSchema } from "@/lib/validations";
import { findTenantUser } from "@/lib/tenancy/user-admin";

export async function GET() {
    try {
        const ctx = await requireActiveTenant();
        const scoped = tenantDb(ctx);

        const role = ctx.role;
        const userId = ctx.userId;

        const tasks = await scoped.task.findMany({
            where: role === "STAFF" ? { assignedToId: userId } : {},
            orderBy: { createdAt: "desc" },
            include: {
                holding: { select: { id: true, code: true, name: true } },
                booking: {
                    include: {
                        client: { select: { id: true, name: true } },
                        holding: { select: { id: true, code: true, name: true } },
                    },
                },
                advertisement: true,
                assignedTo: { select: { name: true } },
            },
        });

        // ── STAFF: strip financial info from list response ──
        if (role === "STAFF") {
            const safeTasks = tasks.map((task) => {
                const { estimatedCost, actualCost, ...safeTask } = task as any;
                if (safeTask.booking) {
                    const { monthlyRate, totalAmount, ...safeBooking } = safeTask.booking;
                    safeTask.booking = safeBooking;
                }
                return safeTask;
            });
            return NextResponse.json(safeTasks);
        }

        // Phase 3J Step 2: nested tenant-owned relations are not filtered

        // by the root predicate; refuse to emit a mixed tree.

        assertTenantOwnedTree(tasks, ctx);

        return NextResponse.json(tasks);
    } catch (error) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[GET /api/tasks]", error);
        return NextResponse.json({ error: "Failed to fetch tasks" }, { status: 500 });
    }
}

export async function POST(request: NextRequest) {
    try {
        const ctx = await requireActiveTenant();
        if (!isTenantAdmin(ctx)) {
            return NextResponse.json({ error: "Forbidden" }, { status: 403 });
        }
        const scoped = tenantDb(ctx);

        const body = await request.json();
        const parsed = taskSchema.parse(body);

        const { assignedTo, holdingId, bookingId, advertisementId, completedDate,
            newLatitude, newLongitude, newAddress, ...otherData } = parsed;

        // Validation for INSTALLATION tasks
        if (parsed.taskType === "INSTALLATION") {
            if (!holdingId) {
                return NextResponse.json({ error: "Holding ID is required for installation tasks" }, { status: 400 });
            }
            const holding = await scoped.holding.findUnique({
                where: { id: holdingId },
                select: { status: true }
            });
            if (!holding || holding.status !== "UNINSTALLED") {
                return NextResponse.json({ error: "Installation task can only be created for UNINSTALLED hoardings" }, { status: 400 });
            }
        }

        // For MOUNTING, auto-derive holdingId from the booking
        let derivedHoldingId = holdingId || null;
        if (parsed.taskType === "MOUNTING" && bookingId) {
            const booking = await scoped.booking.findUnique({
                where: { id: bookingId },
                select: { holdingId: true },
            });
            if (!booking) {
                return NextResponse.json({ error: "Booking not found" }, { status: 400 });
            }
            derivedHoldingId = booking.holdingId;
        }

        await assertTenantReferences(ctx, [
            ...(derivedHoldingId ? [{ model: "holding", id: derivedHoldingId, label: "Holding" }] : []),
            ...(bookingId ? [{ model: "booking", id: bookingId, label: "Booking" }] : []),
            ...(advertisementId ? [{ model: "advertisement", id: advertisementId, label: "Advertisement" }] : []),
        ], scoped);
        if (assignedTo && !(await findTenantUser(assignedTo, ctx.organizationId))) {
            return NextResponse.json({ error: "Assigned user not found" }, { status: 400 });
        }

        // For RELOCATION or INSTALLATION, embed proposed new location into notes if provided
        let notesWithLocation = otherData.notes || null;
        if ((parsed.taskType === "RELOCATION" || parsed.taskType === "INSTALLATION") && (newLatitude || newLongitude || newAddress)) {
            const label = parsed.taskType === "RELOCATION" ? "Proposed New Location" : "Suggested Installation Location";
            const locationNote = `[${label}] Lat: ${newLatitude ?? "N/A"}, Lng: ${newLongitude ?? "N/A"}${newAddress ? `, Address: ${newAddress}` : ""}`;
            notesWithLocation = otherData.notes ? `${otherData.notes}\n${locationNote}` : locationNote;
        }

        const task = await scoped.task.create({
            data: {
                ...otherData,
                notes: notesWithLocation,
                assignedToId: assignedTo || null,
                holdingId: derivedHoldingId,
                bookingId: bookingId || null,
                advertisementId: advertisementId || null,
                completedDate: completedDate || null,
                // Phase 3U-P2: tasks.tenantId is NOT NULL. The scoped delegate
                // stamps the active tenant; stating it keeps the write explicit.
                tenantId: ctx.organizationId,
            },
        });

        return NextResponse.json(task, { status: 201 });
    } catch (error: any) {
        if (error?.name === "ZodError") {
            return NextResponse.json({ error: error.errors }, { status: 400 });
        }
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[POST /api/tasks]", error);
        return NextResponse.json({ error: "Failed to create task" }, { status: 500 });
    }
}
