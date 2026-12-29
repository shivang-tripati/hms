/**
 * Phase 3E Slice 2 — architecture guard: no reintroduced raw transaction access.
 *
 * Phase 3D left 10 of 16 `$transaction` callbacks operating on the RAW Prisma
 * client with no tenant predicate, including every journal helper call site.
 * Those wrote NULL tenantIds and performed unscoped reads by client-supplied id.
 *
 * This test fails if a tenant-owned route gains a raw `$transaction` callback,
 * so the bypass cannot quietly come back.
 */

import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "..", "..");
const API_DIR = path.join(ROOT, "src", "app", "api");

/** Platform-level routes that are deliberately not tenant-scoped. */
const PLATFORM_EXCEPTIONS = new Set([
  // Lifecycle job spanning every tenant. Authenticated by CRON_SECRET and
  // now failing closed when that variable is absent.
  path.join("cron", "cleanup", "route.ts"),
]);

function walk(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? walk(full) : full.endsWith(".ts") ? [full] : [];
  });
}

describe("raw transaction access", () => {
  const files = walk(API_DIR);

  it("found the route directory", () => {
    expect(files.length).toBeGreaterThan(50);
  });

  it("no tenant-owned route opens a $transaction on an unscoped callback", () => {
    const offenders: string[] = [];

    for (const file of files) {
      const rel = path.relative(API_DIR, file);
      if (PLATFORM_EXCEPTIONS.has(rel)) continue;

      const src = fs.readFileSync(file, "utf8");
      // A raw callback is one that does NOT call tenantTx.
      const callbacks = [...src.matchAll(/\$transaction\(async \((\w+)(?::\s*any)?\)/g)];
      for (const m of callbacks) {
        const param = m[1];
        const after = src.slice(m.index ?? 0, (m.index ?? 0) + 2000);
        if (!new RegExp(`tenantTx\\(\\s*${param}\\s*,`).test(after)) {
          offenders.push(`${rel} (callback param "${param}")`);
        }
      }
    }

    expect(offenders, `Raw transaction access reintroduced in:\n${offenders.join("\n")}`)
      .toEqual([]);
  });

  it("no journal helper is called with a raw transaction client", () => {
    const offenders: string[] = [];
    const pattern = /create(Invoice|Receipt|Payment)Journal\(\s*[^,)]+,\s*(\w+)/g;

    for (const file of files) {
      const rel = path.relative(API_DIR, file);
      const src = fs.readFileSync(file, "utf8");
      for (const m of src.matchAll(pattern)) {
        const arg = m[2];
        // The scoped capability is always named `tx`; a raw client is `rawTx`.
        if (/^raw/i.test(arg)) offenders.push(`${rel}: ${m[0]}`);
      }
    }

    expect(offenders, offenders.join("\n")).toEqual([]);
  });

  it("no tenant-owned route opens a $transaction or names a raw client", () => {
    // Phase 3L: `tenantTransaction(ctx, cb)` keeps the raw Prisma client inside
    // src/lib/tenancy/repository.ts, so a route cannot obtain it at all. Any
    // `$transaction(` or `rawTx` in a route is a regression of that boundary.
    const offenders: string[] = [];

    for (const file of files) {
      const rel = path.relative(API_DIR, file);
      if (PLATFORM_EXCEPTIONS.has(rel)) continue;
      const src = fs.readFileSync(file, "utf8");
      const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
      if (code.includes("$transaction(")) offenders.push(`${rel}: $transaction(`);
      if (/\brawTx\b/.test(code)) offenders.push(`${rel}: rawTx`);
    }

    expect(offenders, `Raw transaction access reintroduced in:\n${offenders.join("\n")}`)
      .toEqual([]);
  });

  it("the raw transaction client stays private to the tenancy layer", () => {
    const offenders: string[] = [];
    const libDir = path.join(ROOT, "src", "lib");
    for (const file of walk(libDir)) {
      const rel = path.relative(ROOT, file);
      // repository.ts is the single infrastructure boundary that owns it.
      if (rel === path.join("src", "lib", "tenancy", "repository.ts")) continue;
      const src = fs.readFileSync(file, "utf8");
      if (/\$transaction\s*\(\s*async\s*\(/.test(src)) {
        offenders.push(`${rel} opens its own interactive transaction`);
      }
    }
    expect(offenders, offenders.join("\n")).toEqual([]);
  });

  it("tenantTx stays private to the tenancy infrastructure module", () => {
    // Phase 3M: `tenantTx` is no longer exported. Nothing outside
    // src/lib/tenancy/repository.ts may construct a scoped transaction from an
    // arbitrary client; the supported entry point is `tenantTransaction`.
    const repo = path.join(ROOT, "src", "lib", "tenancy", "repository.ts");
    const src = fs.readFileSync(repo, "utf8");
    expect(src).toMatch(/^function tenantTx\(/m); // not `export function`
    expect(src).toMatch(/export function tenantTransaction/);

    const importers: string[] = [];
    for (const dir of [path.join(ROOT, "src", "app"), path.join(ROOT, "src", "lib")]) {
      for (const file of walk(dir)) {
        const body = fs
          .readFileSync(file, "utf8")
          .replace(/\/\*[\s\S]*?\*\//g, "")
          .replace(/\/\/[^\n]*/g, "");
        const named = /import\s*\{([^}]*)\}\s*from\s*["'][^"']*tenancy\/repository["']/.exec(body);
        if (named?.[1].includes("tenantTx")) {
          importers.push(path.relative(ROOT, file));
        }
        if (/\btenantTx\s*\(/.test(body) && file !== repo) {
          importers.push(`${path.relative(ROOT, file)} (call)`);
        }
      }
    }
    expect(importers, `tenantTx used outside the infrastructure module:\n${importers.join("\n")}`)
      .toEqual([]);
  });

  it("documents every remaining module that imports the Prisma singleton", () => {
    // The singleton is still importable; this is NOT a closed boundary. This
    // guard exists so the list cannot grow silently - a new importer must be
    // classified here as a documented exception.
    const ALLOWED = new Set<string>([
      // Platform job spanning all tenants; CRON_SECRET-gated, fails closed.
      path.join("src", "app", "api", "cron", "cleanup", "route.ts"),
      // Shared reference data (city / holdingType / hsnCode) and identity
      // (user) have no tenantId and must stay globally readable.
      path.join("src", "app", "api", "master-data"),
      path.join("src", "app", "api", "users"),
      // Tenancy infrastructure itself.
      path.join("src", "auth.ts"),
      path.join("src", "lib", "tenancy"),
      // Platform service: derives ownership from the holding it schedules for.
      path.join("src", "lib", "services", "maintenance-scheduler.ts"),
      // Business service with no tenant-owned writes (number generation).
      path.join("src", "lib", "accounting.ts"),
      // UI page reads master data only.
      path.join("src", "app", "billing"),
    ]);

    const unclassified: string[] = [];
    for (const file of walk(path.join(ROOT, "src"))) {
      const body = fs.readFileSync(file, "utf8");
      if (!/from\s*["'][^"']*\/lib\/db["']/.test(body)) continue;
      const rel = path.relative(ROOT, file);
      const ok = [...ALLOWED].some(
        (a) => rel === a || rel.startsWith(a + path.sep),
      );
      if (!ok) unclassified.push(rel);
    }

    expect(
      unclassified,
      `unclassified Prisma-singleton importers (add to the documented list or scope the route):\n${unclassified.join("\n")}`,
    ).toEqual([]);
  });

  it("no raw SQL in tenant-facing routes or business services", () => {
    // Phase 3M extends the 3G route-only rule to src/lib business code.
    // Raw SQL exists only inside src/lib/tenancy, where it is infrastructure.
    const offenders: string[] = [];
    for (const dir of [path.join(ROOT, "src", "app", "api"), path.join(ROOT, "src", "lib")]) {
      for (const file of walk(dir)) {
        const rel = path.relative(ROOT, file);
        if (rel.startsWith(`src${path.sep}lib${path.sep}tenancy`)) continue; // approved infrastructure
        const src = fs.readFileSync(file, "utf8");
        if (/\$queryRaw|\$executeRaw/.test(src)) offenders.push(rel);
      }
    }
    expect(offenders, `raw SQL outside tenancy infrastructure:\n${offenders.join("\n")}`)
      .toEqual([]);
  });

  it("the migrate-hack route stays deleted", () => {
    expect(fs.existsSync(path.join(API_DIR, "migrate-hack"))).toBe(false);
  });

  it("cron/cleanup fails closed when CRON_SECRET is unset", () => {
    const src = fs.readFileSync(path.join(API_DIR, "cron", "cleanup", "route.ts"), "utf8");
    // The old shape was `if (cronSecret && authHeader !== ...)` — an AND that
    // silently skips the check when the secret is missing.
    expect(src).not.toMatch(/if \(cronSecret\s*&&/);
    expect(src).toMatch(/if \(!cronSecret\)/);
  });
});