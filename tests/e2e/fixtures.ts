import { expect, test as base, type APIRequestContext, type Page } from '@playwright/test';

export const ADMIN = { email: 'e2e-admin@example.test', password: 'e2e-admin-password' };
export const MOCK_PROVIDER_URL = `http://127.0.0.1:${Number(process.env.MOCK_PROVIDER_PORT || 3199)}/v1`;

/** Creates a provider that points at the local mock, through the API. */
export async function createMockProvider(request: APIRequestContext, name = `Mock ${Date.now()}`) {
  const res = await request.post('/api/providers', {
    data: { name, type: 'OpenAI', apiKey: 'test-key', apiUrl: MOCK_PROVIDER_URL },
  });
  expect(res.status()).toBe(201);
  return (await res.json()).id as string;
}

/** Fails the test on uncaught page errors and on console errors. */
export function watchForErrors(page: Page) {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`console: ${message.text()}`);
  });
  return errors;
}

const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//;

/**
 * Pages may only reach this machine. The sidebar's update check gets a fixed
 * "no newer release" answer instead of calling GitHub; anything else outside is
 * aborted, so no test depends on (or sends anything to) the internet.
 */
export const test = base.extend({
  context: async ({ context }, use) => {
    await context.route((url) => !LOCAL.test(url.href), (route) => {
      if (route.request().url().startsWith('https://api.github.com/repos/shinchven/remix-studio/releases/latest')) {
        return route.fulfill({ json: { tag_name: 'v0.0.0', html_url: 'https://example.test/releases' } });
      }
      return route.abort('blockedbyclient');
    });
    await use(context);
  },
});
export { expect };
