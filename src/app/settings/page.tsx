import { requireTenantAdminPage } from "@/lib/tenancy/page";
import SettingsPageClient from "./settings-client";

export default async function SettingsPage() {
    await requireTenantAdminPage();

    return <SettingsPageClient />;
}
