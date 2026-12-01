import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const TEST_ENV_FILE = path.join(REPO_ROOT, 'tests/test.env');

/** Reads tests/test.env. Values already set in the environment (as CI does) win. */
export function loadTestEnv(): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of fs.readFileSync(TEST_ENV_FILE, 'utf-8').split('\n')) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (match) values[match[1]] = match[2];
  }
  for (const key of Object.keys(values)) {
    if (process.env[key] !== undefined && process.env[key] !== '') values[key] = process.env[key]!;
  }
  return values;
}

const LOCAL_DB_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

/**
 * Refuses to go on unless the database and buckets are clearly test-only: the
 * database name must end in _test or _e2e, and each bucket in -test or -e2e.
 * This keeps a typo in an env file from pointing the tests at real data.
 */
export function assertTestTargets(databaseUrl: string, buckets: string[]) {
  const url = new URL(databaseUrl);
  const database = url.pathname.replace(/^\//, '');
  if (!/_(test|e2e)$/.test(database)) {
    throw new Error(`Refusing to run tests against database "${database}": its name must end in _test or _e2e.`);
  }
  const allowedHosts = (process.env.NETWORK_GUARD_ALLOW || '').split(',').map((h) => h.trim()).filter(Boolean);
  if (!LOCAL_DB_HOSTS.has(url.hostname) && !allowedHosts.includes(url.hostname)) {
    throw new Error(`Refusing to run tests against database host "${url.hostname}": only local test databases are allowed.`);
  }
  for (const bucket of buckets) {
    if (!/-(test|e2e)(-exports)?$/.test(bucket)) {
      throw new Error(`Refusing to run tests against bucket "${bucket}": its name must end in -test or -e2e.`);
    }
  }
}
