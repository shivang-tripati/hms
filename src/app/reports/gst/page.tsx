import { requireTenantAdminPage } from "@/lib/tenancy/page";
import GstReportPageClient from "./gst-report-client";

export default async function GstReportPage() {
    await requireTenantAdminPage();

    return <GstReportPageClient />;
}
