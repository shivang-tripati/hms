/**
 * Contract tests for the authConfig `authorized` callback (CURRENT behavior).
 * This callback is only wired into src/proxy.ts, whose matcher EXCLUDES /api,
 * so restrictedApiPrefixes below are dead code — the tests document that too.
 */

import { describe, expect, it } from "vitest";
import { authConfig } from "@/auth.config";
import type { NextAuthConfig } from "next-auth";

const authorized = (authConfig as NextAuthConfig).callbacks!.authorized!;

function req(pathname: string) {
  return { nextUrl: new URL(`http://localhost${pathname}`) };
}

const ADMIN = { user: { role: "ADMIN" } } as never;
const STAFF = { user: { role: "STAFF" } } as never;

describe("authorized() callback — CURRENT behavior", () => {
  it("unauthenticated access to a protected page returns false (redirect to /login)", () => {
    expect(authorized({ auth: null, request: req("/holdings") } as never)).toBe(false);
  });

  it("unauthenticated access to /login is allowed", () => {
    expect(authorized({ auth: null, request: req("/login") } as never)).toBe(true);
  });

  it("logged-in visitor hitting /login is redirected to /", () => {
    const res = authorized({ auth: ADMIN, request: req("/login") } as never) as Response;
    // Response.redirect default status is 302; Location is an absolute URL
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get("location")!).pathname).toBe("/");
  });

  it("static assets and /api/auth and /api/cron/* are always allowed", () => {
    expect(authorized({ auth: null, request: req("/_next/static/x.js") } as never)).toBe(true);
    expect(authorized({ auth: null, request: req("/api/auth/session") } as never)).toBe(true);
    expect(authorized({ auth: null, request: req("/api/cron/maintenance") } as never)).toBe(true);
  });

  it("ADMIN passes page restrictions", () => {
    const res = authorized({ auth: ADMIN, request: req("/billing") } as never);
    expect(res).toBe(true);
  });

  it("STAFF is redirected away from restricted PAGES", () => {
    for (const p of ["/billing", "/bookings", "/invoices", "/accounting", "/reports", "/settings", "/admin/staff", "/master-data/ledgers"]) {
      const res = authorized({ auth: STAFF, request: req(p) } as never) as Response;
      expect(res.status, `page ${p}`).toBe(302);
      expect((res.headers.get("location") ?? "").endsWith("/login"), `page ${p}`).toBe(true);
    }
  });

  it("STAFF gets 403 on restricted API prefixes as CONFIGURED — but this branch is unreachable because the proxy matcher excludes /api", async () => {
    // As written against authConfig alone (e.g. if it were wired into middleware):
    const res = authorized({ auth: STAFF, request: req("/api/invoices") } as never) as Response;
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("Forbidden: Admin access required");
  });

  it("documents the DEAD CODE: restrictedApiPrefixes never apply to real requests (proxy.ts matcher excludes /api)", () => {
    // src/proxy.ts matcher: matcher: ["/((?!api|_next/static|...).*)"] — /api excluded.
    // The test suite for the middleware (src/proxy.ts) is in
    // tests/unit/proxy-matcher.test.ts and asserts /api paths match NOTHING.
  });
});
