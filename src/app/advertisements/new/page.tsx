import { AdvertisementForm } from "@/components/advertisements/advertisement-form";
import { PageHeader } from "@/components/shared/page-header";
import { apiFetch } from "@/lib/api";
import { PlusCircle } from "lucide-react";

export const dynamic = "force-dynamic";
export const revalidate = 0;

import { requireTenantAdminPage } from "@/lib/tenancy/page";

export default async function NewAdvertisementPage() {
    await requireTenantAdminPage();

    const bookings = await apiFetch<any[]>("/api/bookings");

    const confirmedAndActiveBookings = bookings.filter((booking: any) => booking.status === "CONFIRMED" || booking.status === "ACTIVE");

    return (
        <div className="space-y-6 max-w-5xl mx-auto">
            <PageHeader
                title="Create Advertisement"
                description="Link artwork and creative details to a booking."
                icon={PlusCircle}
            />
            <div className="bg-card rounded-xl border border-border/50 p-6 shadow-sm">
                <AdvertisementForm bookings={confirmedAndActiveBookings} />
            </div>
        </div>
    );
}
