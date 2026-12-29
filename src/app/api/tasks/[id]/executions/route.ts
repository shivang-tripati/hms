import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { taskExecutionSchema } from "@/lib/validations";
import { errorResponse, requireActiveTenant, RouteTenantError } from "@/lib/tenancy/route";
import { assertTenantOwnedTree } from "@/lib/tenancy/nested";
import { tenantTransaction } from "@/lib/tenancy/repository";

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const session = await auth();
        if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
        // Phase 3E: this route previously had NO tenant context at all â€” it
        // read and wrote the task named by a client-supplied id unscoped.
        const ctx = await requireActiveTenant();
        if (ctx.role !== "STAFF") {
            return NextResponse.json({ error: "Forbidden" }, { status: 403 });
        }

        const { id: taskId } = await params;
        const body = await request.json();

        // Inject taskId into body for validation
        body.taskId = taskId;

        const parsed = taskExecutionSchema.parse(body);

        const getMeta = (img: any, fallbackLat: number, fallbackLng: number) => {
            if (typeof img === "object" && img !== null) {
                return {
                    url: img.url as string,
                    latitude: img.latitude || fallbackLat,
                    longitude: img.longitude || fallbackLng
                };
            }
            return {
                url: img as string,
                latitude: fallbackLat,
                longitude: fallbackLng
            };
        };

        const frontMeta = getMeta(parsed.frontViewUrl, parsed.latitude, parsed.longitude);
        const leftMeta = getMeta(parsed.leftViewUrl, parsed.latitude, parsed.longitude);
        const rightMeta = getMeta(parsed.rightViewUrl, parsed.latitude, parsed.longitude);

        const result = await tenantTransaction(ctx, async (tx) => {
        // Phase 3L: tx is the tenant-scoped transaction client; the raw
        // Prisma client is no longer reachable from here.
            // 1. Fetch the task with all related data
            const task = await tx.task.findFirst({
                where: { id: parsed.taskId },
                include: {
                    booking: {
                        select: {
                            id: true,
                            status: true,
                            holdingId: true,
                            freeMountings: true,
                            totalMountings: true,
                        },
                    },
                    advertisement: {
                        select: { id: true, status: true },
                    },
                },
            });
            if (!task) throw new RouteTenantError("Task not found", 404);
            if (task.assignedToId !== ctx.userId) {
                throw new RouteTenantError("Only the assigned staff member can submit this task.", 403);
            }
            // Phase 3J Step 2: nested booking/advertisement must be this tenant's.
            assertTenantOwnedTree(task, ctx);

            // 2. Create task execution record
            const execution = await tx.taskExecution.create({
                data: {
taskId: parsed.taskId,
                // Phase 3M: task_executions.tenantId is NOT NULL.
                tenantId: ctx.organizationId,
                performedById: ctx.userId,
                    status: parsed.status,
                    condition: parsed.condition,
                    remarks: parsed.remarks,
                    latitude: parsed.latitude,
                    longitude: parsed.longitude,
                    frontViewUrl: frontMeta.url,
                    leftViewUrl: leftMeta.url,
                    rightViewUrl: rightMeta.url,
                    photos: {
                        create: [
                            { url: frontMeta.url, viewType: "FRONT", tenantId: ctx.organizationId, uploadedByUserName: session.user.name, uploadedById: ctx.userId, latitude: frontMeta.latitude, longitude: frontMeta.longitude },
                            { url: leftMeta.url, viewType: "LEFT", tenantId: ctx.organizationId, uploadedByUserName: session.user.name, uploadedById: ctx.userId, latitude: leftMeta.latitude, longitude: leftMeta.longitude },
                            { url: rightMeta.url, viewType: "RIGHT", tenantId: ctx.organizationId, uploadedByUserName: session.user.name, uploadedById: ctx.userId, latitude: rightMeta.latitude, longitude: rightMeta.longitude },
                        ].filter(p => p.url)
                    }
                },
            });

            // 3. Update task status
            const updatedTask = await tx.task.update({
                where: { id: parsed.taskId },
                data: {
                    status: parsed.status,
                    completedDate: parsed.status === "COMPLETED" ? new Date() : null,
                },
            });

            return { execution, updatedTask };
        });

        return NextResponse.json(result, { status: 201 });
    } catch (error: any) {
        if (error?.name === "ZodError") {
            return NextResponse.json({ error: error.errors }, { status: 400 });
        }
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[POST /api/tasks/[id]/executions]", error);
        return NextResponse.json({ error: "Failed to submit execution" }, { status: 500 });
    }
}

