// Runs before the app server starts for the browser tests: checks the targets
// are test-only and starts from an empty, migrated database.
import { checkMinio, recreateDatabase } from '../support/integration-global-setup';
import { assertTestTargets, loadTestEnv } from '../support/test-env';

const env = loadTestEnv();
assertTestTargets(env.E2E_DATABASE_URL, [env.E2E_S3_BUCKET, `${env.E2E_S3_BUCKET}-exports`]);
await recreateDatabase(env.E2E_DATABASE_URL);
await checkMinio(env.S3_ENDPOINT);
