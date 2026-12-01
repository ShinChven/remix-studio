// Runs last (files run in name order with one worker): every provider call the
import { MOCK_PROVIDER_URL, expect, test } from './fixtures';
// app made during the browser tests went to the local mock, with the test key.

test('every provider call went to the local mock with the test key', async ({ request }) => {
  const calls = await (await request.get(`${new URL(MOCK_PROVIDER_URL).origin}/__mock/requests`)).json();
  expect(calls.length).toBeGreaterThan(0);
  expect(new Set(calls.map((c: { authorization: string }) => c.authorization))).toEqual(new Set(['Bearer test-key']));
});
