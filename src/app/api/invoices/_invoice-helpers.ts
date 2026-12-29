import type { TenantScopedDb } from "@/lib/tenancy/repository";

/**
 * Invoice pre-write guards.
 *
 * Phase 3M: both helpers now REQUIRE a tenant-scoped client. They previously
 * accepted `typeof prisma`, and both invoice routes passed the raw singleton —
 * so `assertBookingsNotAlreadyBilled` read EVERY tenant's invoices, and its
 * error message disclosed the matching `invoiceNumber`, which could belong to
 * another tenant. Typing the parameter as `TenantScopedDb` makes the unscoped
 * call a compile error rather than a silent leak.
 */
type ScopedDb = Pick<TenantScopedDb, "booking" | "invoice">;

export async function assertBookingsBelongToClient(
    db: ScopedDb,
    clientId: string,
    items: { bookingId?: string }[],
): Promise<void> {
    const ids = [...new Set(items.map((i) => i.bookingId).filter(Boolean))] as string[];
    if (ids.length === 0) return;
    const count = await db.booking.count({
        where: { id: { in: ids }, clientId },
    });
    if (count !== ids.length) {
        throw new Error("One or more line items reference bookings that do not belong to this client");
    }
}

export async function assertBookingsNotAlreadyBilled(
    db: ScopedDb,
    bookingIds: string[],
    excludeInvoiceId?: string,
): Promise<void> {
    const ids = [...new Set(bookingIds.filter(Boolean))];
    if (ids.length === 0) return;

    const duplicate = await db.invoice.findFirst({
        where: {
            OR: [
                { bookingId: { in: ids } },
                { items: { some: { bookingId: { in: ids } } } },
            ],
            status: { not: "CANCELLED" },
            ...(excludeInvoiceId ? { id: { not: excludeInvoiceId } } : {}),
        },
        select: {
            invoiceNumber: true,
            bookingId: true,
            items: {
                where: { bookingId: { in: ids } },
                select: { bookingId: true },
                take: 1,
            },
        },
    });

    if (duplicate) {
        const duplicateBookingId = duplicate.bookingId || duplicate.items[0]?.bookingId || "unknown";
        throw new Error(
            `Booking period already billed for booking ${duplicateBookingId} (invoice ${duplicate.invoiceNumber})`,
        );
    }
}