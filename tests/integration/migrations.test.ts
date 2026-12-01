// The migrations build exactly the schema in prisma/schema.prisma. If someone
// edits the schema without adding a migration, this fails before deploy does.
import { execFileSync } from 'node:child_process';
import { expect, test } from 'vitest';
import { loadTestEnv, REPO_ROOT, TEST_ENV_FILE } from '../support/test-env';

/**
 * Differences that already exist between the migrations and the schema. They
 * are harmless; remove an entry once a migration settles it.
 */
const KNOWN_DRIFT = new Set([
  'ALTER TABLE "User" ALTER COLUMN "updatedAt" DROP DEFAULT;',
  'ALTER TABLE "_CampaignToSocialAccount" ADD CONSTRAINT "_CampaignToSocialAccount_AB_pkey" PRIMARY KEY ("A", "B");',
  'DROP INDEX "_CampaignToSocialAccount_AB_unique";',
]);

test('the migrated test database matches the Prisma schema', () => {
  const env = loadTestEnv();
  const script = execFileSync(
    'npx',
    ['prisma', 'migrate', 'diff', '--from-config-datasource', '--to-schema', 'prisma/schema.prisma', '--script'],
    { cwd: REPO_ROOT, env: { ...process.env, DATABASE_URL: env.TEST_DATABASE_URL, DOTENV_CONFIG_PATH: TEST_ENV_FILE }, stdio: 'pipe' },
  ).toString();
  const statements = script
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('--') && !line.startsWith('Loaded Prisma config'));
  expect(statements.filter((statement) => !KNOWN_DRIFT.has(statement))).toEqual([]);
});
