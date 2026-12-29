import type { ReactNode } from "react";
import { requireTenantAdminPage } from "@/lib/tenancy/page";

export default async function ReportsLayout({ children }: { children: ReactNode }) {
    await requireTenantAdminPage();
    return <>{children}</>;
}
