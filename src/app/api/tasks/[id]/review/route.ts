import { NextRequest, NextResponse } from "next/server";
import { errorResponse, isTenantAdmin, requireActiveTenant } from "@/lib/tenancy/route";
import { tenantDb, tenantTransaction } from "@/lib/tenancy/repository";

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const ctx = await requireActiveTenant();
        if (!isTenantAdmin(ctx)) {
            return NextResponse.json({ error: "Forbidden" }, { status: 403 });
        }
        const scoped = tenantDb(ctx);

        const { id: taskId } = await params;
        const body = await request.json();
        const { action, reason } = body;

        if (action !== "APPROVE" && action !== "REJECT") {
            return NextResponse.json({ error: "Invalid action" }, { status: 400 });
        }

        const task = await scoped.task.findUnique({
            where: { id: taskId },
            include: {
                advertisement: {
                    select: {
                        bookingId: true,
                        booking: {
                            select: { holdingId: true }
                        }
                    },
                },
                booking: {
                    select: { holdingId: true }
                },
                executions: {
                    orderBy: { createdAt: "desc" },
                    take: 1,
                    include: { performedBy: true }
                }
            },
        });

        if (!task) return NextResponse.json({ error: "Task not found" }, { status: 404 });
        if (task.status !== "UNDER_REVIEW") {
            return NextResponse.json({ error: "Task is not under review" }, { status: 400 });
        }

        const result = await tenantTransaction(ctx, async (tx) => {
        // Phase 3L: tx is the tenant-scoped transaction client; the raw
        // Prisma client is no longer reachable from here.
            let updatedTask;
            let updatedBooking = null;
            const latestExecution = task.executions[0];

            if (action === "APPROVE") {
                // Update task to COMPLETED
                updatedTask = await tx.task.update({
                    where: { id: taskId },
                    data: {
                        status: "COMPLETED",
                        completedDate: new Date(),
                    },
                });

                // Mark the execution as COMPLETED
                if (latestExecution && latestExecution.status === "UNDER_REVIEW") {
                    await tx.taskExecution.update({
                        where: { id: latestExecution.id },
                        data: { status: "COMPLETED" },
                    });
                }

                // INSTALLATION task completed â†’ make holding AVAILABLE
                if (task.taskType === "INSTALLATION") {
                    if (!task.holdingId) {
                        throw new Error("Installation task must have a linked holdingId.");
                    }
                    await tx.holding.update({
                        where: { id: task.holdingId },
                        data: {
                            status: "AVAILABLE"
                        }
                    });
                }

                // MOUNTING task completed, update counts and advertisement
                if (task.taskType === "MOUNTING") {
                    if (task.advertisementId) {
                        await (tx as any).advertisement.update({
                            where: { id: task.advertisementId },
                            data: { status: "COMPLETED" }
                        });
                    }

                    const bId = task.bookingId || task.advertisement?.bookingId;
                    if (bId) {
                        updatedBooking = await (tx as any).booking.update({
                            where: { id: bId },
                            data: {
                                totalMountings: { increment: 1 },
                                status: "ACTIVE"
                            },
                        });
                    }
                }

                // If this is an INSPECTION task, create the Inspection record
                if (task.taskType === "INSPECTION" && task.holdingId && latestExecution) {
                    const inspection = await (tx as any).inspection.create({
                        data: {
                            inspectionDate: latestExecution.createdAt,
                            inspectorName: latestExecution.performedBy?.name || "Unknown Staff",
                            condition: latestExecution.condition,
                            illuminationOk: latestExecution.illuminationOk ?? true,
                            structureOk: latestExecution.structureOk ?? true,
                            visibilityOk: latestExecution.visibilityOk ?? true,
                            remarks: latestExecution.remarks,
                            holdingId: task.holdingId,
                        }
                    });

                    // Add photos to the inspection
                    const inspectionPhotos: any[] = [];
                    const commonMeta = {
                        uploadedByUserName: latestExecution.performedBy?.name || "System",
                        uploadedById: latestExecution.performedById,
                        latitude: latestExecution.latitude,
                        longitude: latestExecution.longitude,
                        createdAt: latestExecution.createdAt
                    };

                    if (latestExecution.frontViewUrl) inspectionPhotos.push({ url: latestExecution.frontViewUrl, caption: "Front View", inspectionId: inspection.id, ...commonMeta });
                    if (latestExecution.leftViewUrl) inspectionPhotos.push({ url: latestExecution.leftViewUrl, caption: "Left View", inspectionId: inspection.id, ...commonMeta });
                    if (latestExecution.rightViewUrl) inspectionPhotos.push({ url: latestExecution.rightViewUrl, caption: "Right View", inspectionId: inspection.id, ...commonMeta });

                    if (inspectionPhotos.length > 0) {
                        await (tx as any).inspectionPhoto.createMany({
                            // Phase 3I: createMany rows are NOT auto-stamped by
                            // the scoped delegate — stamp explicitly.
                            data: inspectionPhotos.map((p) => ({
                                ...p,
                                tenantId: ctx.organizationId,
                            })),
                        });
                    }
                }

                // If this is a MAINTENANCE task, update holding and create record
                if (task.taskType === "MAINTENANCE" && task.holdingId) {
                    const holding = await tx.holding.findUnique({ where: { id: task.holdingId }, select: { maintenanceCycle: true, nextMaintenanceDue: true, status: true } });
                    if (holding) {
                        const cycleDays = holding.maintenanceCycle || 90;
                        const nextDueDate = new Date();
                        nextDueDate.setDate(nextDueDate.getDate() + cycleDays);

                        await tx.holding.update({
                            where: { id: task.holdingId },
                            data: {
                                nextMaintenanceDue: nextDueDate,
                                status: holding.status === "UNDER_MAINTENANCE" ? "AVAILABLE" : "AVAILABLE",
                            }
                        });

                        await (tx as any).maintenanceRecord.create({
                            data: {
                                holdingId: task.holdingId,
                                maintenanceType: "OTHER",
                                description: latestExecution?.remarks || "Scheduled maintenance completed.",
                                cost: 0,
                                performedDate: latestExecution?.createdAt || new Date(),
                                performedBy: latestExecution?.performedBy?.name || "System",
                                status: "COMPLETED",
                            }
                        });
                    }
                }

                // Save execution images into holding
                const targetHoldingId = task.holdingId || task.booking?.holdingId || task.advertisement?.booking?.holdingId;
                if (targetHoldingId && latestExecution) {
                    const newImages: string[] = [];
                    if (latestExecution.frontViewUrl) newImages.push(latestExecution.frontViewUrl);
                    if (latestExecution.leftViewUrl) newImages.push(latestExecution.leftViewUrl);
                    if (latestExecution.rightViewUrl) newImages.push(latestExecution.rightViewUrl);

                    if (newImages.length > 0) {
                        await (tx as any).holdingPhoto.createMany({
                            data: newImages.map(url => ({
                                url,
                                holdingId: targetHoldingId,
                                uploadedByUserName: latestExecution.performedBy?.name || "System",
                                latitude: latestExecution.latitude,
                                longitude: latestExecution.longitude,
                                createdAt: latestExecution.createdAt,
                                // Phase 3I: createMany rows are not auto-stamped.
                                tenantId: ctx.organizationId,
                            }))
                        });
                    }
                }
            } else if (action === "REJECT") {
                // Determine new notes with rejection reason
                const notePrefix = `\n\n--- [REJECTED on ${new Date().toLocaleDateString()}] ---\nReason: ${reason}`;
                const newNotes = task.notes ? `${task.notes}${notePrefix}` : notePrefix.trim();

                // Update task to PENDING
                updatedTask = await tx.task.update({
                    where: { id: taskId },
                    data: {
                        status: "PENDING",
                        notes: newNotes,
                    },
                });

                // Revert completed date if it was set
                if (task.completedDate) {
                    await tx.task.update({
                        where: { id: taskId },
                        data: { completedDate: null },
                    });
                }

                // Mark the latest execution as REJECTED/CANCELLED so it's clear
                if (latestExecution && latestExecution.status === "UNDER_REVIEW") {
                    await tx.taskExecution.update({
                        where: { id: latestExecution.id },
                        data: { status: "CANCELLED" },
                    });
                }
            }

            return { updatedTask, updatedBooking };
        });

        return NextResponse.json(result);
    } catch (error: any) {
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[POST /api/tasks/[id]/review]", error);
        return NextResponse.json({ error: "Failed to review task" }, { status: 500 });
    }
}
