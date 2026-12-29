/**
 * Ledger hierarchy validation (Phase 3U-P10).
 *
 * TENANT_PARENT_REFS now rejects a foreign parent at the scoped delegate. This
 * helper additionally rejects self-parenting and cycles before any write, using
 * only the active tenant's rows so a foreign id is indistinguishable from a
 * missing one.
 */

import type { TenantScopedDb } from "./repository";
import { RouteTenantError } from "./route";

export async function assertValidLedgerParent(
    scoped: TenantScopedDb,
    ledgerId: string | null,
    parentId: string | null | undefined,
): Promise<void> {
    if (!parentId) return;

    if (ledgerId && parentId === ledgerId) {
        throw new RouteTenantError("A ledger cannot be its own parent", 400);
    }

    const seen = new Set<string>();
    let current: string | null = parentId;

    while (current) {
        if (current === ledgerId) {
            throw new RouteTenantError("Ledger hierarchy cannot contain a cycle", 400);
        }
        if (seen.has(current)) {
            throw new RouteTenantError("Ledger hierarchy contains a cycle", 400);
        }
        seen.add(current);

        const row = await scoped.ledger.findUnique({
            where: { id: current },
            select: { id: true, parentId: true },
        });
        if (!row) {
            throw new RouteTenantError("Parent ledger not found", 404);
        }
        current = row.parentId;
    }
}
