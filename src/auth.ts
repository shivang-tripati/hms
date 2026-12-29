import NextAuth from "next-auth";
import type { NextAuthConfig } from "next-auth";
import { authConfig } from "./auth.config";
import Credentials from "next-auth/providers/credentials";
import { prisma } from "@/lib/db";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { UserRole } from "@prisma/client";
import { JWT } from "next-auth/jwt";

/**
 * Credentials authorize logic, extracted so it can be contract-tested.
 * Behavior is identical to what was previously inline in the provider:
 * - credentials parsed with zod (email + password min 6)
 * - unknown user -> null
 * - isActive=false -> throws AccountDisabled
 * - bcrypt compare; match -> user summary {id,email,name,role}; no match -> null
 */
export async function authorizeCredentials(
    credentials: Partial<Record<string, unknown>> | undefined,
): Promise<{ id: string; email: string; name: string | null; role: UserRole } | null> {
    const parsedCredentials = z
        .object({ email: z.string().email(), password: z.string().min(6) })
        .safeParse(credentials);

    if (parsedCredentials.success) {
        const { email, password } = parsedCredentials.data;
        const user = await prisma.user.findUnique({
            where: { email }
        });

        if (!user) return null;
        if (!user.isActive) throw new Error("AccountDisabled");

        const passwordsMatch = await bcrypt.compare(password, user.password);

        if (passwordsMatch) {
            return {
                id: user.id,
                email: user.email,
                name: user.name,
                role: user.role,
            };
        }
    }

    return null;
}

/** JWT/session callbacks, extracted for contract testing. */
export const authCallbacks = {
    async jwt({
        token,
        user,
    }: {
        token: JWT;
        user?: { id: string; name: string | null; email: string | null; role: UserRole } | null;
    }): Promise<JWT | null> {
        if (user) {
            token.id = user.id;
            token.role = user.role;
            token.name = user.name;
            token.email = user.email;
            return token;
        }

        // The JWT callback runs on every session read. Re-check the account so
        // deactivation/deletion takes effect immediately instead of waiting for
        // the token to expire. Returning null clears the session cookie.
        if (!token.id) return null;

        const currentUser = await prisma.user.findUnique({
            where: { id: token.id },
            select: { isActive: true, name: true, email: true, role: true },
        });
        if (!currentUser?.isActive) return null;

        token.role = currentUser.role;
        token.name = currentUser.name;
        token.email = currentUser.email;
        return token;
    },
    async session({ session, token }: { session: any; token: JWT }) {
        if (session.user) {
            session.user.id = token.id as string;
            session.user.role = token.role as UserRole;
            session.user.name = token.name as string;
            session.user.email = token.email as string;
        }
        return session;
    },
};

export const { handlers, auth, signIn, signOut } = NextAuth({
    ...authConfig,
    // Narrowed signatures are intentional (contract tests call these directly);
    // the runtime behaviour is unchanged from the previous inline callbacks.
    callbacks: authCallbacks as unknown as NextAuthConfig["callbacks"],
    providers: [
        Credentials({
            authorize: authorizeCredentials,
        }),
    ],
});

declare module "next-auth" {
    interface Session {
        user: {
            id: string;
            name?: string | null;
            email?: string | null;
            image?: string | null;
            role: UserRole;
        };
    }
}

declare module "next-auth/jwt" {
    interface JWT {
        id?: string;
        role?: UserRole;
        name?: string | null;
        email?: string | null;
    }
}