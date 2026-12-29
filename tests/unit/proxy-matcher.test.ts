/**
 * Regression tests for the proxy (Next.js 16 middleware) matcher config.
 *
 * CURRENT behavior: /api paths are NOT matched, so the authorized() callback
 * never runs for API requests and restrictedApiPrefixes in auth.config.ts are
 * dead code. These tests pin that fact so a future security fix willfully
 * changes it.
 *
 * The matcher is evaluated by Next.js's own engine; we emulate its semantics
 * explicitly here (alternation of negative-lookahead prefixes) rather than
 * relying on V8, whose lookahead-alternation behavior differs across versions.
 */

import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { resolve } from "node:path";

const repoRoot = resolve(__dirname, "..", "..");

// From src/proxy.ts: matcher: ["/((?!api|_next/static|_next/image|favicon.ico|.*\\.png$).*)"]
const NEGATIVE_PREFIXES = ["api", "_next/static", "_next/image", "favicon.ico"];
const NEGATIVE_SUFFIX_PNG = /.*\.png$/;

function matchesMatcher(pathname: string): boolean {
  const normalized = pathname.startsWith("/") ? pathname.slice(1) : pathname;
  if (NEGATIVE_PREFIXES.some((p) => normalized === p || normalized.startsWith(p + "/"))) return false;
  if (NEGATIVE_SUFFIX_PNG.test(normalized)) return false;
  return true;
}

describe("src/proxy.ts matcher — CURRENT behavior", () => {
  it("API routes are EXCLUDED from middleware (dead restrictedApiPrefixes)", () => {
    expect(matchesMatcher("/api/invoices")).toBe(false);
    expect(matchesMatcher("/api/users")).toBe(false);
    expect(matchesMatcher("/api/migrate-hack")).toBe(false);
  });

  it("pages still go through middleware", () => {
    expect(matchesMatcher("/holdings")).toBe(true);
    expect(matchesMatcher("/billing/invoices")).toBe(true);
    expect(matchesMatcher("/login")).toBe(true);
  });

  it("static assets and _next paths are excluded", () => {
    expect(matchesMatcher("/_next/static/chunk.js")).toBe(false);
    expect(matchesMatcher("/hms.png")).toBe(false);
    expect(matchesMatcher("/favicon.ico")).toBe(false);
  });

  it("pins the literal matcher definition present in src/proxy.ts on disk", () => {
    const source = fs.readFileSync(path.join(repoRoot, "src", "proxy.ts"), "utf8");
    expect(source).toContain('"/((?!api|_next/static|_next/image|favicon.ico|.*\\\\.png$).*)"');
  });
});
