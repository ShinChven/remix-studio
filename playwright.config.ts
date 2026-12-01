import { defineConfig, devices } from '@playwright/test';
import { loadTestEnv, TEST_ENV_FILE } from './tests/support/test-env';

const env = loadTestEnv();
const PORT = Number(process.env.E2E_PORT || 3100);
const MOCK_PORT = Number(process.env.MOCK_PROVIDER_PORT || 3199);
export const E2E_BASE_URL = `http://localhost:${PORT}`;

// CI runs the production build (npm run build first); locally the dev server
// is used so no build is needed. Set E2E_USE_BUILD=1 to test the build locally.
const useBuild = process.env.CI === 'true' || process.env.E2E_USE_BUILD === '1';
const serverEntry = useBuild ? 'dist-server/server.js' : 'server.ts';
const tsxImport = useBuild ? '' : '--import tsx ';

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: false,
  workers: 1,
  forbidOnly: process.env.CI === 'true',
  retries: process.env.CI === 'true' ? 1 : 0,
  timeout: 30_000,
  expect: { timeout: 10_000 },
  reporter: process.env.CI === 'true' ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: E2E_BASE_URL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },
  projects: [
    { name: 'setup', testMatch: /auth\.setup\.ts/ },
    {
      name: 'desktop',
      use: { ...devices['Desktop Chrome'], storageState: 'tests/e2e/.auth/admin.json' },
      dependencies: ['setup'],
      testIgnore: /auth\.setup\.ts/,
    },
  ],
  webServer: [
    {
      // The stand-in AI provider every test provider points at.
      command: `node tests/support/mock-provider.mjs ${MOCK_PORT}`,
      url: `http://127.0.0.1:${MOCK_PORT}/__mock/requests`,
      reuseExistingServer: false,
    },
    {
      // Resets the test database, then starts the app with every connection
      // outside this machine blocked. (Playwright starts web servers before
      // globalSetup, so the reset happens here.)
      command: `npx tsx tests/e2e/prepare.ts && node ${tsxImport}--import ./tests/support/network-guard.mjs ${serverEntry}`,
      url: `${E2E_BASE_URL}/readyz`,
      timeout: 120_000,
      reuseExistingServer: false,
      stdout: 'ignore',
      stderr: 'pipe',
      env: {
        ...env,
        NODE_ENV: useBuild ? 'production' : 'development',
        // Keeps the server (and prisma.config.ts) from reading the real .env.
        DOTENV_CONFIG_PATH: TEST_ENV_FILE,
        PORT: String(PORT),
        APP_URL: E2E_BASE_URL,
        DATABASE_URL: env.E2E_DATABASE_URL,
        S3_BUCKET: env.E2E_S3_BUCKET,
        DEFAULT_ADMIN_EMAIL: 'e2e-admin@example.test',
        DEFAULT_ADMIN_PASSWORD: 'e2e-admin-password',
        SKIP_DATA_IMPORT: 'true',
        DLNA_ENABLED: 'false',
      },
    },
  ],
});
