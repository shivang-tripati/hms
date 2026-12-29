export const dynamic = 'force-dynamic';
import { apiFetch } from "@/lib/api";
import { PageHeader } from "@/components/shared/page-header";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Plus } from "lucide-react";
import { VendorTable } from "./vendor-table";
import { requireTenantAdminPage } from "@/lib/tenancy/page";

export default async function VendorsPage() {
    await requireTenantAdminPage();

    const vendors = await apiFetch<any[]>(`/api/accounting/vendors?all=true`);

    return (
        <div className="space-y-6">
            <PageHeader
                title="Vendors"
                description="Manage vendors for outgoing payments"
            >
                <div className="flex items-center gap-4">
                    <Link href="/master-data/vendors/new">
                        <Button>
                            <Plus className="h-4 w-4 mr-2" />
                            Add Vendor
                        </Button>
                    </Link>
                </div>
            </PageHeader>

            <div className="bg-card rounded-xl border shadow-sm">
                <VendorTable vendors={vendors} />
            </div>
        </div>
    );
}
