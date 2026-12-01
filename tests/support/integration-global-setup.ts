// Runs once before the integration tests: checks the targets are test-only,
// recreates the test database from the migrations, and checks MinIO is up.
import { execFileSync } from 'node:child_process';
import pg from 'pg';
import { assertTestTargets, loadTestEnv, REPO_ROOT, TEST_ENV_FILE } from './test-env';

export async function recreateDatabase(databaseUrl: string) {
  const url = new URL(databaseUrl);
  const database = url.pathname.slice(1);
  const admin = new URL(databaseUrl);
  admin.pathname = '/postgres';
  const client = new pg.Client({ connectionString: admin.toString() });
  try {
    await client.connect();
  } catch (error: any) {
    throw new Error(
      `Cannot reach the test database at ${url.host} (${error?.code || error?.message}).\n` +
      'Start the test services with: npm run test:services:up',
    );
  }
  try {
    // The name was checked by assertTestTargets, and is quoted as an identifier.
    await client.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    await client.query(`CREATE DATABASE "${database}"`);
  } finally {
    await client.end();
  }
  execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
    cwd: REPO_ROOT,
    // DOTENV_CONFIG_PATH keeps prisma.config.ts from loading the real .env.
    env: { ...process.env, DATABASE_URL: databaseUrl, DOTENV_CONFIG_PATH: TEST_ENV_FILE },
    stdio: 'pipe',
  });
}

export async function checkMinio(endpoint: string) {
  try {
    // Any HTTP answer means the S3 endpoint is up; bucket checks happen in the app.
    await fetch(new URL('/minio/health/live', endpoint));
  } catch (error: any) {
    throw new Error(
      `Cannot reach MinIO at ${endpoint} (${error?.cause?.code || error?.message}).\n` +
      'Start the test services with: npm run test:services:up',
    );
  }
}

export default async function setup() {
  const env = loadTestEnv();
  assertTestTargets(env.TEST_DATABASE_URL, [env.TEST_S3_BUCKET, `${env.TEST_S3_BUCKET}-exports`]);
  await recreateDatabase(env.TEST_DATABASE_URL);
  await checkMinio(env.S3_ENDPOINT);
}
