// lib/system-accounts.ts


import { LedgerType } from "@prisma/client";
import logger from "./logger";

export type SystemAccountType =
    | "SALES"        // Sales revenue
    | "CASH"         // Cash in hand
    | "BANK"         // Bank account
    | "CGST"         // CGST (Central GST)
    | "SGST"         // SGST (State GST)
    | "IGST"         // IGST (Integrated GST)
    | "CAPITAL";     // Owner's capital

interface SystemAccountConfig {
    name: string;
    code: string;
    type: LedgerType;
    isRevenue?: boolean;
    isCash?: boolean;
    isBank?: boolean;
    isTaxOutput?: boolean;  // For GST accounts
    naturalBalance?: "debit" | "credit";
}

const SYSTEM_ACCOUNT_CONFIG: Record<SystemAccountType, SystemAccountConfig> = {
    SALES: {
        name: "Sales",
        code: "SYS-SALES",
        type: "INCOME",
        isRevenue: true,
        naturalBalance: "credit",
    },
    CASH: {
        name: "Cash",
        code: "SYS-CASH",
        type: "ASSET",
        isCash: true,
        naturalBalance: "debit",
    },
    BANK: {
        name: "Bank",
        code: "SYS-BANK",
        type: "ASSET",
        isBank: true,
        naturalBalance: "debit",
    },
    CGST: {
        name: "CGST",
        code: "SYS-CGST",
        type: "LIABILITY",
        isTaxOutput: true,
        naturalBalance: "credit",
    },
    SGST: {
        name: "SGST",
        code: "SYS-SGST",
        type: "LIABILITY",
        isTaxOutput: true,
        naturalBalance: "credit",
    },
    IGST: {
        name: "IGST",
        code: "SYS-IGST",
        type: "LIABILITY",
        isTaxOutput: true,
        naturalBalance: "credit",
    },
    CAPITAL: {
        name: "Capital",
        code: "SYS-CAPITAL",
        type: "EQUITY",
        naturalBalance: "credit",
    },
};

import { prisma } from "./db";

/**
 * Phase 3M.
 *
 * `getWhereClause` matches ledgers by business flags (`isRevenue`, `isCash`,
 * ...) and carries NO tenant predicate of its own. It now takes the tenant
 * explicitly and every caller-owned lookup fails closed without one, so the
 * result is tenant-scoped at the QUERY rather than by trusting whatever client
 * the caller happened to pass. Before this, an unscoped client silently returned
 * the first matching ledger across every tenant.
 *
 * The remaining `prisma` use in this file is `validateSystemAccounts`, an
 * explicitly global health diagnostic that documents its own cross-tenant
 * semantics.
 */
export class SystemAccountManager {

    /**
     * Get a system account - ensures exactly ONE exists
     * Never returns null - creates if missing
     */
    static async getAccount(
        accountType: SystemAccountType,
        tx: any = prisma,
        tenantId?: string | null
    ): Promise<any> {
        const config = SYSTEM_ACCOUNT_CONFIG[accountType];

        // Phase 3M: fail closed. The lookup below is by business flags with no
        // tenant predicate of its own, so omitting the tenant would span every
        // tenant.
        if (!tenantId) {
            throw new Error(
                `System account "${accountType}" requires a tenantId. ` +
                    `Ledger codes are unique per tenant; reading or creating one ` +
                    `without a tenant would span every tenant.`,
            );
        }

        // Build where clause
        const whereClause = this.getWhereClause(accountType, config, tenantId);

        let accounts = await tx.ledger.findMany({
            where: whereClause,
            orderBy: [
                { isActive: 'desc' },
                { createdAt: 'asc' }
            ]
        });

        // Exactly one exists → return it
        if (accounts.length === 1) {
            return accounts[0];
        }

        // Multiple exist → cleanup (keep oldest active, deactivate others)
        if (accounts.length > 1) {
            logger.warn(`Multiple (${accounts.length}) system accounts found for ${accountType}. Cleaning up...`);

            const [primary, ...duplicates] = accounts;
            for (const dup of duplicates) {
                if (dup.isActive) {
                    await tx.ledger.update({
                        where: { id: dup.id },
                        data: { isActive: false }
                    });
                    logger.warn(`Deactivated duplicate system account: ${dup.name} (${dup.id})`);
                }
            }
            return primary;
        }

        // None exist → create it
        logger.info(`Creating system account: ${accountType} - ${config.name}`);
        return await this.createAccount(accountType, tx, tenantId);
    }

    /**
     * Get multiple system accounts at once
     */
    static async getAccounts(
        accountTypes: SystemAccountType[],
        tx: any = prisma,
        tenantId?: string | null
    ): Promise<Record<SystemAccountType, any>> {
        const result: Partial<Record<SystemAccountType, any>> = {};

        for (const type of accountTypes) {
            result[type] = await this.getAccount(type, tx, tenantId);
        }

        return result as Record<SystemAccountType, any>;
    }

    private static getWhereClause(accountType: SystemAccountType, config: SystemAccountConfig, tenantId?: string | null): any {
    // Phase 3M: the flag match below has NO tenant predicate of its own, so the
    // tenant is added here rather than trusted to the caller's client.
    const scope = tenantId ? { tenantId } : {};
        // Use specific flags for exact matching
        if (config.isRevenue) return { ...scope, isRevenue: true, isGroup: false };
        if (config.isCash) return { ...scope, isCash: true, isGroup: false };
        if (config.isBank) return { ...scope, isBank: true, isGroup: false };
        if (config.isTaxOutput) {
            // Match by name for GST accounts (CGST, SGST, IGST)
            return {
                name: { equals: config.name, mode: 'insensitive' },
                isTaxOutput: true,
                isGroup: false
            };
        }
        if (config.type === "EQUITY") {
            return { type: "EQUITY", isSystemLedger: true, isGroup: false };
        }

        // Fallback to name
        return { ...scope, name: { equals: config.name, mode: 'insensitive' }, isSystemLedger: true };
    }

    private static async createAccount(
        accountType: SystemAccountType,
        tx: any = prisma,
        tenantId?: string | null
    ): Promise<any> {
        const config = SYSTEM_ACCOUNT_CONFIG[accountType];

        // Phase 3E: system accounts are tenant-owned ledger rows. Creating one
        // without a tenant would produce an unowned row that the tenancy
        // integrity verifier reports as NULL_TENANT_ID. Fail closed.
if (!tenantId) {
            throw new Error(
                `System account "${accountType}" requires a tenantId. ` +
                    `Ledger codes are unique per tenant; creating one without a ` +
                    `tenant would produce an unowned ledger row.`,
            );
        }

        // Phase 3E Slice 5/7: code is unique PER TENANT, not globally, so each
        // tenant needs its own system-account ledger. Find-then-create rather
        // than upsert: the compound (tenantId, code) key is not accepted by the
        // scoped delegate's upsert implementation, but `findFirst` IS tenant
        // scoped and `create` IS stamped, so the result is equivalent.
        // Race: two concurrent creations could both miss and collide on the
        // (tenantId, code) index — that surfaces as P2002 rather than silently
        // returning another tenant's row.
        const data = {
            name: config.name,
            code: config.code,
            type: config.type,
            isRevenue: config.isRevenue || false,
            isCash: config.isCash || false,
            isBank: config.isBank || false,
            isTaxOutput: config.isTaxOutput || false,
            isSystemLedger: true,
            isActive: true,
            isGroup: false,
            tenantId,
        };

        const existing = await tx.ledger.findFirst({ where: { code: config.code, tenantId } });
        const ledger = existing ?? (await tx.ledger.create({ data }));

        logger.info(`Ensured system account: ${accountType}`, {
            ledgerId: ledger.id,
            name: ledger.name
        });

        return ledger;
    }


    /**
     * Validate all system accounts exist (for health check)
     */
    static async validateSystemAccounts(tenantId?: string | null): Promise<{
        valid: boolean;
        missing: SystemAccountType[];
        duplicates: Record<string, number>;
    }> {
        const missing: SystemAccountType[] = [];
        const duplicates: Record<string, number> = {};

        for (const type of Object.keys(SYSTEM_ACCOUNT_CONFIG) as SystemAccountType[]) {
            const config = SYSTEM_ACCOUNT_CONFIG[type];
            const base = this.getWhereClause(type, config, tenantId);

            // Phase 3E Slice 7: system accounts are PER TENANT. A global count
            // reports a healthy multi-tenant ledger chart as "duplicates",
            // because every tenant legitimately owns one SALES ledger. The
            // tenant id is therefore required for a meaningful answer; when it
            // is omitted the check is explicitly global and documented as such.
            const where = tenantId ? { ...base, tenantId } : base;

            const count = await prisma.ledger.count({ where });

            if (count === 0) {
                missing.push(type);
            } else if (count > 1) {
                duplicates[type] = count;
            }
        }

        return {
            valid: missing.length === 0 && Object.keys(duplicates).length === 0,
            missing,
            duplicates,
            scope: tenantId ? `tenant:${tenantId}` : "global",
        } as { valid: boolean; missing: SystemAccountType[]; duplicates: Record<string, number> };
    }
}