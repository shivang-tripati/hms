import type { NextAuthConfig } from "next-auth";

export const authConfig = {
    trustHost: true,
    pages: {
        signIn: "/login",
    },
    session: {
        strategy: "jwt",
        // NextAuth expects seconds, not milliseconds.
        maxAge: 30 * 60, // 30 minutes
    },
    jwt: {
        maxAge: 30 * 60, // 30 minutes
    },
    callbacks: {
        authorized({ auth, request: { nextUrl } }) {
            const isLoggedIn = !!auth?.user;
            const pathname = nextUrl.pathname;

            const isStaticAsset =
                pathname.startsWith("/_next") ||
                pathname.startsWith("/favicon.ico") ||
                pathname.startsWith("/hms.png") ||
                pathname.startsWith("/images") ||
                pathname.match(/\.(png|jpg|jpeg|gif|svg|webp)$/);

            const isApiAuthRoute = pathname.startsWith("/api/auth");
            const isCronRoute = pathname.startsWith("/api/cron/");

            const isPublicRoute = ["/login"].includes(pathname);

            if (isApiAuthRoute || isStaticAsset || isCronRoute) return true;

            if (isPublicRoute) {
                if (isLoggedIn) return Response.redirect(new URL("/", nextUrl));
                return true;
            }

            if (!isLoggedIn) return false;

            // Authorization is membership-scoped in pages/routes. The proxy
            // only enforces authentication; the global User.role is not used.
            return true;
        },
    },
    providers: [],
} satisfies NextAuthConfig;