import { NextRequest, NextResponse } from "next/server";
import { errorResponse, requireActiveTenant } from "@/lib/tenancy/route";
import { tenantDb, tenantTransaction } from "@/lib/tenancy/repository";
import { auth } from "@/auth";
import { taskExecutionSchema } from "@/lib/validations";

export async function POST(
    request: NextRequest,
    { params }: { params: Promise<{ id: string }> }
) {
    try {
        const ctx = await requireActiveTenant();
        const scoped = tenantDb(ctx);
                        const session = await auth();
        if (!session) {
            return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
        }

        const { id: holdingId } = await params;
        const body = await request.json();
        
        // We expect the body to match TaskExecutionFormData but withtaskId removed (since we create it here)
        // and we'll create the task and execution in a transaction.
        const { taskId: _, ...executionData } = body;
        const parsed = taskExecutionSchema.omit({ taskId: true }).parse(executionData);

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

        const holding = await scoped.holding.findUnique({
            where: { id: holdingId },
            select: { code: true, name: true }
        });

        if (!holding) {
            return NextResponse.json({ error: "Holding not found" }, { status: 404 });
        }

        const result = await tenantTransaction(ctx, async (tx) => {
        // Phase 3L: tx is the tenant-scoped transaction client; the raw
        // Prisma client is no longer reachable from here.
            // 1. Create an ad-hoc task
            const task = await tx.task.create({
                data: {
                    title: `Ad-hoc Inspection: ${holding.code}`,
                    description: `Unscheduled inspection reported by ${session.user.name}`,
                    taskType: "INSPECTION",
                    priority: "MEDIUM",
                    status: "UNDER_REVIEW",
                    scheduledDate: new Date(),
                    assignedToId: session.user.id,
                    holdingId: holdingId,
                    notes: parsed.remarks,
                    // Phase 3U-P2: tasks.tenantId is NOT NULL. The scoped
                    // transaction client stamps the same value; it is stated
                    // explicitly so the create is type- and review-visible.
                    tenantId: ctx.organizationId,
                }
            });

            // 2. Create the execution
            const execution = await tx.taskExecution.create({
                data: {
                    ...parsed,
                    taskId: task.id,
                    // Phase 3M: task_executions.tenantId is NOT NULL.
                    tenantId: ctx.organizationId,
                    performedById: session.user.id,
                    status: "UNDER_REVIEW",
                    frontViewUrl: frontMeta.url,
                    leftViewUrl: leftMeta.url,
                    rightViewUrl: rightMeta.url,
                    photos: {
                        create: [
                            { url: frontMeta.url, viewType: "FRONT", tenantId: ctx.organizationId, uploadedByUserName: session.user.name, uploadedById: session.user.id, latitude: frontMeta.latitude, longitude: frontMeta.longitude },
                            { url: leftMeta.url, viewType: "LEFT", tenantId: ctx.organizationId, uploadedByUserName: session.user.name, uploadedById: session.user.id, latitude: leftMeta.latitude, longitude: leftMeta.longitude },
                            { url: rightMeta.url, viewType: "RIGHT", tenantId: ctx.organizationId, uploadedByUserName: session.user.name, uploadedById: session.user.id, latitude: rightMeta.latitude, longitude: rightMeta.longitude },
                        ].filter(p => p.url)
                    }
                }
            });

            return { task, execution };
        });

        return NextResponse.json(result, { status: 201 });
    } catch (error: any) {
        if (error.name === "ZodError") {
            return NextResponse.json({ error: error.errors }, { status: 400 });
        }
        const handled = errorResponse(error);
        if (handled.status !== 500) return handled;
        console.error("[POST /api/holdings/[id]/inspections]", error);
        return NextResponse.json({ error: "Failed to submit inspection" }, { status: 500 });
    }
}
