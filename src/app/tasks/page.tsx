export const dynamic = 'force-dynamic';
import { apiFetch } from "@/lib/api";
import { PageHeader } from "@/components/shared/page-header";
import { TaskTable } from "@/components/tasks/task-table";
import { Button } from "@/components/ui/button";
import { Plus, ClipboardList } from "lucide-react";
import Link from "next/link";
import { requireTenantPage } from "@/lib/tenancy/page";

export default async function TasksPage() {
    const ctx = await requireTenantPage();
    const isStaff = ctx.role === "STAFF";

    const tasks = await apiFetch<any[]>("/api/tasks");

    return (
        <div className="space-y-6">
            <PageHeader
                title="Tasks"
                description={isStaff ? "Your assigned tasks and actions." : "Manage installations, mounting, and maintenance."}
                icon={ClipboardList}
            >
                {!isStaff && (
                    <Button asChild className="w-full sm:w-auto">
                        <Link href="/tasks/new">
                            <Plus className="mr-2 h-4 w-4" /> New Task
                        </Link>
                    </Button>
                )}
            </PageHeader>
            <TaskTable tasks={tasks} role={isStaff ? "STAFF" : "ADMIN"} />
        </div>
    );
}
