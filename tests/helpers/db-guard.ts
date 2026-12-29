/**
 * Production-database protection guards.
 *
 * Every tool/test that connects to PostgreSQL must go through these helpers.
 * They fail closed: if we cannot PROVE the target is a disposable test
 * database, they refuse to connect / refuse destructive operations.
 */

const ALLOWED_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  "host.docker.internal",
]);

/** Database names that prove a database is disposable. */
const SAFE_DB_PATTERNS = [
  /^hms_test/,
  /_test$/,
  /_rehearsal$/,
  /^hms_rehearsal/,
  /_clone$/,
  /^hms_clone/,
];

export type ParsedDatabaseUrl = {
  host: string;
  port: string;
  database: string;
  url: string;
};

export function parseDatabaseUrl(rawUrl: string): ParsedDatabaseUrl {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`REFUSED: could not parse database URL (protocol must be postgresql://)`);
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    throw new Error(`REFUSED: database URL protocol must be postgresql://`);
  }
  return {
    host: url.hostname,
    port: url.port || "5432",
    database: decodeURIComponent(url.pathname.replace(/^\//, "")),
    url: rawUrl,
  };
}

/**
 * Refuse any URL that does not look like a disposable local test database.
 * Fails closed: unknown host or non-test database name => throw.
 */
export function assertTestDatabaseUrl(rawUrl: string, label = "database URL"): ParsedDatabaseUrl {
  if (!rawUrl) {
    throw new Error(
      `REFUSED: ${label} is not set. Tests/tools must never fall back to DATABASE_URL. ` +
        `Set TEST_DATABASE_URL in .env.test.`,
    );
  }
  const parsed = parseDatabaseUrl(rawUrl);
  if (!ALLOWED_HOSTS.has(parsed.host)) {
    throw new Error(
      `REFUSED: ${label} host "${parsed.host}" is not a local host. ` +
        `Destructive/test operations are only allowed against localhost.`,
    );
  }
  const isSafeName = SAFE_DB_PATTERNS.some((p) => p.test(parsed.database));
  if (!isSafeName) {
    throw new Error(
      `REFUSED: ${label} database name "${parsed.database}" does not look like a disposable ` +
        `test database (must match ${SAFE_DB_PATTERNS.map((p) => p.source).join(" | ")}).`,
    );
  }
  return parsed;
}

/**
 * Extra guard for DESTRUCTIVE commands (drop/recreate/reset):
 * additionally refuses when the URL equals the application DATABASE_URL.
 */
export function assertSafeForDestructiveOps(rawUrl: string): ParsedDatabaseUrl {
  const parsed = assertTestDatabaseUrl(rawUrl, "destructive target URL");
  const appUrl = process.env.DATABASE_URL;
  if (appUrl && normalize(appUrl) === normalize(parsed.url)) {
    throw new Error(
      `REFUSED: destructive operation targets the application DATABASE_URL. ` +
        `Only disposable test databases may be reset.`,
    );
  }
  return parsed;
}

function normalize(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.hostname}:${u.port || "5432"}${u.pathname}`;
  } catch {
    return url;
  }
}
