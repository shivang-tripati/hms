import { prisma } from "@/lib/db";

/**
 * Phase 3O: a holding that carries no tenant cannot authorise a task.
 *
 * The lookup below is deliberately platform-wide (this is a cross-tenant cron),
 * so it uses the RAW client. That makes the tenant stamp on the created task a
 * copy of `holding.tenantId` - authoritative, never inferred from a caller,
 * because this function takes no arguments at all.
 *
 * Fail closed rather than propagate: if the source holding has no tenant, no
 * task is created. Creating one anyway would write an unowned tenant-owned row.
 */
export async function scheduleMaintenanceTasks() {
    const today = new Date();

    // Find holdings that need maintenance
    const dueHoldings = await prisma.holding.findMany({
        where: {
            nextMaintenanceDue: {
                lte: today
            },
            status: {
                notIn: ["UNINSTALLED", "INACTIVE"]
            }
        }
    });

    if (dueHoldings.length === 0) {
        return { created: 0, message: "No holdings are due for maintenance." };
    }

    let createdCount = 0;
    let skippedCount = 0;

    for (const holding of dueHoldings) {
        // Phase 3O: refuse to create an unowned task. Once holdings.tenantId is
        // NOT NULL this is unreachable via the ORM, but the raw read here is
        // platform-wide and the guard documents the invariant explicitly.
        if (!holding.tenantId) {
            skippedCount++;
            continue;
        }

        // Check if there's already an active maintenance task to avoid duplicates
        const existingTask = await prisma.task.findFirst({
            where: {
                holdingId: holding.id,
                taskType: "MAINTENANCE",
                status: {
                    in: ["PENDING", "IN_PROGRESS", "UNDER_REVIEW"]
                }
            }
        });

        if (!existingTask) {
            // Create a new Maintenance Task
            const dueDate = new Date();
            dueDate.setDate(dueDate.getDate() + 7); // Default due date is 7 days from now

            await prisma.task.create({
                data: {
                    title: `Scheduled Maintenance: ${holding.code}`,
                    description: `Automated maintenance task for ${holding.name} (${holding.code}). Please inspect and perform necessary maintenance.`,
                    taskType: "MAINTENANCE",
                    priority: "MEDIUM",
                    status: "PENDING",
                    scheduledDate: dueDate,
                    holdingId: holding.id,
                    // The holding's own tenantId is the authoritative owner.
                    // Nothing in this function can override it.
                    tenantId: holding.tenantId,
                }
            });
            createdCount++;
        }
    }

    return {
        created: createdCount,
        skipped: skippedCount,
        totalDue: dueHoldings.length,
        message: `Created ${createdCount} maintenance tasks.`,
    };
}
