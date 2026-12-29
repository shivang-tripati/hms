export const dynamic = 'force-dynamic';
import { AdminDashboard } from "@/components/dashboard/admin-dashboard";
import { StaffDashboard } from "@/components/dashboard/staff-dashboard";
import { apiFetch } from "@/lib/api";
import { requireTenantPage } from "@/lib/tenancy/page";

export default async function DashboardPage() {
  const ctx = await requireTenantPage();

  if (ctx.role === "STAFF") {
    const stats = await apiFetch<any>(`/api/dashboard/staff/${ctx.userId}`);
    return <StaffDashboard stats={stats} />;
  }

  const stats = await apiFetch<any>("/api/dashboard");

  return <AdminDashboard stats={stats} />;
}
