/**
 * Manual bootstrap of the disposable test database.
 *
 * `npm test` already does all of this automatically (tests/global-setup.ts).
 * This script is the standalone entry point for CI steps that want the test
 * database ready before running anything else.
 *
 * Safety: the target URL is validated by tests/helpers/db-guard (localhost +
 * test-style DB name only). It never reads or uses DATABASE_URL.
 */

import { setup } from "../tests/global-setup";

setup().catch((err) => {
  console.error("❌", err instanceof Error ? err.message : err);
  process.exit(1);
});