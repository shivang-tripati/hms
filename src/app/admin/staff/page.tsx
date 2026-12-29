export const dynamic = 'force-dynamic';
import { apiFetch } from "@/lib/api";
import { StaffList, type TenantUser } from "@/components/admin/staff-list";
import { AddStaffModal } from "@/components/admin/add-staff-modal";
import { PageHeader } from "@/components/shared/page-header";
import { Users } from "lucide-react";
import { requireTenantAdminPage } from "@/lib/tenancy/page";

export default async function StaffManagementPage() {
    const ctx = await requireTenantAdminPage();

    const staff = await apiFetch<TenantUser[]>("/api/users");

    return (
        <div className="space-y-6">
            <div className="flex items-center justify-between">
                <PageHeader
                    title="User Management"
                    description="Manage users in this organization."
                    icon={Users}
                />
                <AddStaffModal />
            </div>

            <StaffList staff={staff} currentUserId={ctx.userId} />
        </div>
    );
}
