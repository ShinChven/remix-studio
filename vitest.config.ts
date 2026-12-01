import path from 'node:path';
import { defineConfig } from 'vitest/config';

const alias = { '@': path.resolve(import.meta.dirname, '.') };
const setupFiles = ['./tests/support/vitest-setup.ts'];

export default defineConfig({
  resolve: { alias },
  test: {
    // The app logs every handled error; show logs only for failing tests.
    silent: 'passed-only',
    coverage: {
      provider: 'v8',
      include: ['server/**/*.ts', 'src/**/*.{ts,tsx}'],
      exclude: ['**/*.d.ts', 'src/v2/locales/**'],
      reporter: ['text-summary', 'html', 'json-summary'],
      reportsDirectory: './coverage',
      // A floor just under today's unit-test coverage, so it can only go up.
      // Raise these as tests are added.
      thresholds: { lines: 6, statements: 6, functions: 4.5, branches: 4.5 },
    },
    projects: [
      {
        resolve: { alias },
        test: {
          name: 'unit',
          environment: 'node',
          // Ships ESM with extensionless imports, which only Vite can resolve.
          server: { deps: { inline: ['@material/material-color-utilities'] } },
          include: ['tests/unit/**/*.test.{ts,tsx}', 'tests/contracts/**/*.test.ts'],
          setupFiles,
        },
      },
      {
        resolve: { alias },
        test: {
          name: 'integration',
          environment: 'node',
          include: ['tests/integration/**/*.test.ts'],
          setupFiles,
          globalSetup: ['./tests/support/integration-global-setup.ts'],
          // One database for the whole run: files go one at a time.
          fileParallelism: false,
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
