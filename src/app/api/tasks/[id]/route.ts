import { NextRequest, NextResponse } from "next/server";
import { errorResponse, isTenantAdmin, requireActiveTenant } from "@/lib/tenancy/route";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";
import { tenantDb } from "@/lib/tenancy/repository";
import { assertTenantReferences } from "@/lib/tenancy/relations";
import { findTenantUser } from "@/lib/tenancy/user-admin";
import { taskSchema } from "@/lib/validations";

// â”€â”€â”€ Locked statuses: tasks in these states cannot be edited â”€â”€â”€
const LOCKED_STATUSES = ["UNDER_REVIEW", "COMPLETED"];

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const ctx = await requireActiveTenant();
        const scoped = tenantDb(ctx);

        const { id } = await params;
        const task = await scoped.task.findUnique({
            where: { id },
            include: {
                holding: true,
                booking: {
                    include: {
                        client: { select: { id: true, name: true } },
                        holding: { select: { id: true, code: true, name: true, address: true } },
                    },
                },
                advertisement: true,
                executions: {
                    include: { 
                        performedBy: { select: { id: true, name: true } },
                        photos: true
                    },
                    orderBy: { createdAt: "desc" },
                },
                assignedTo: { select: { id: true, name: true } },
            },
        });
        if (!task) return NextResponse.json({ error: "Not found" }, { status: 404 });
        // Phase 3H: nested holding/booking/advertisement/executions must all
        // belong to this tenant before any field stripping or return.
        assertTenantOwnedTree(task, ctx);

        const role = ctx.role;

        // â”€â”€ STAFF: strip financial info from response â”€â”€
        if (role === "STAFF") {
            const { estimatedCost, actualCost, ...safeTask } = task as any;

            // Also strip booking financial info (monthlyRate, totalAmount)
            if (safeTask.booking) {
                const { monthlyRate, totalAmount, ...safeBooking } = safeTask.booking;
                safeTask.booking = safeBooking;
            }

            return NextResponse.json(safeTask);
        }

        return NextResponse.json(task);
    } catch (error) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[GET /api/tasks/[id]]", error);
        return NextResponse.json({ error: "Failed to fetch task" }, { status: 500 });
    }
}

export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const ctx = await requireActiveTenant();
        if (!isTenantAdmin(ctx)) {
            return NextResponse.json({ error: "Forbidden" }, { status: 403 });
        }
        const scoped = tenantDb(ctx);

        const { id } = await params;

        // â”€â”€ Fetch existing task to check lock state â”€â”€
        const existingTask = await scoped.task.findUnique({
            where: { id },
            select: { status: true },
        });

        if (!existingTask) {
            return NextResponse.json({ error: "Task not found" }, { status: 404 });
        }

        // â”€â”€ LOCK CHECK: block edits on UNDER_REVIEW / COMPLETED tasks â”€â”€
        if (LOCKED_STATUSES.includes(existingTask.status)) {
            return NextResponse.json(
                { error: `Task is locked (status: ${existingTask.status}). Editing is not allowed.` },
                { status: 403 }
            );
        }

        const body = await request.json();
        const parsed = taskSchema.parse(body);

        const { assignedTo, holdingId, bookingId, advertisementId, completedDate,
            newLatitude, newLongitude, newAddress, ...otherData } = parsed;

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

        const task = await scoped.task.update({
            where: { id },
            data: {
                ...otherData,
                notes: notesWithLocation,
                assignedToId: assignedTo || null,
                holdingId: derivedHoldingId,
                bookingId: bookingId || null,
                advertisementId: advertisementId || null,
                completedDate: completedDate || null,
            },
        });

        return NextResponse.json(task);
    } catch (error: any) {
        if (error?.name === "ZodError") {
            return NextResponse.json({ error: error.errors }, { status: 400 });
        }
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[PUT /api/tasks/[id]]", error);
        return NextResponse.json({ error: "Failed to update task" }, { status: 500 });
    }
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const ctx = await requireActiveTenant();
        if (!isTenantAdmin(ctx)) {
            return NextResponse.json({ error: "Forbidden" }, { status: 403 });
        }
        const scoped = tenantDb(ctx);

        // Only ADMIN can delete

        const { id } = await params;
        await scoped.task.delete({ where: { id } });
        return new NextResponse(null, { status: 204 });
    } catch (error) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[DELETE /api/tasks/[id]]", error);
        return NextResponse.json({ error: "Failed to delete task" }, { status: 500 });
    }
}
