import { afterEach, expect, test, vi } from 'vitest';
import { sendPublishRequest, UncertainPublishError } from '../../../server/services/social/publish-request';

afterEach(() => { vi.unstubAllGlobals(); });

const send = (fetchMock: () => Promise<Response>) => {
  vi.stubGlobal('fetch', vi.fn(fetchMock));
  return sendPublishRequest('X', 'https://example.test', { method: 'POST' }, async (r) => `refused ${r.status}`);
};
const networkError = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: { code } });

test('returns the answer of an accepted post', async () => {
  expect(await send(async () => Response.json({ id: '1' }))).toEqual({ id: '1' });
});

test('a lost connection, a server error and an unreadable answer are uncertain', async () => {
  await expect(send(async () => { throw networkError('ECONNRESET'); })).rejects.toBeInstanceOf(UncertainPublishError);
  await expect(send(async () => new Response('', { status: 502 }))).rejects.toBeInstanceOf(UncertainPublishError);
  await expect(send(async () => new Response('<html>'))).rejects.toBeInstanceOf(UncertainPublishError);
});

test('a refusal and a connection never made can be tried again', async () => {
  const refused = await send(async () => new Response('', { status: 429 })).catch((e) => e);
  expect(refused).not.toBeInstanceOf(UncertainPublishError);
  expect(refused.message).toBe('refused 429');
  const offline = await send(async () => { throw networkError('ECONNREFUSED'); }).catch((e) => e);
  expect(offline).not.toBeInstanceOf(UncertainPublishError);
});
