// Which generators get reference images as bytes, and which only as links.
import { beforeEach, expect, test, vi } from 'vitest';
import type { ProviderType } from '../../../src/types';
import { buildGenerator } from '../../../server/generators/build-generator';
import { buildVideoGenerator } from '../../../server/generators/build-video-generator';
import { QueueManager } from '../../../server/queue/queue-manager';

const storage = {
  read: vi.fn(async (key: string) => Buffer.from(`bytes of ${key}`)),
  exists: vi.fn(async (key: string) => key !== 'u/p/gone.png'),
  getPresignedUrl: vi.fn(async (key: string) => `https://s3.example.com/${key}`),
};
beforeEach(() => { vi.clearAllMocks(); storage.getPresignedUrl.mockImplementation(async (key) => `https://s3.example.com/${key}`); });

const image = (type: ProviderType) => buildGenerator(type, 'key', 'https://api.example.com');
const video = (type: ProviderType) => buildVideoGenerator(type, 'key', 'https://api.example.com');
const load = (generator: unknown, imageContexts?: string[]): Promise<{ refImages?: string[]; refImageUrls?: string[] }> =>
  (QueueManager.prototype as any).loadReferenceImages.call({ storage }, { id: 'job', imageContexts }, generator);

const DATA_URL = 'data:image/png;base64,AAAA';

test.each([
  ['Grok image', () => image('Grok')],
  ['Replicate image', () => image('Replicate')],
  ['Grok video', () => video('Grok')],
  ['Replicate video', () => video('Replicate')],
  ['APIMart video', () => video('APIMart')],
  ['BytePlus video', () => video('BytePlus')],
  ['MiniMax video', () => video('MiniMax')],
  ['RunningHub video', () => video('RunningHub')],
])('%s gets links, and the files are not read', async (_name, build) => {
  expect(await load(build(), ['u/p/a.png', DATA_URL])).toEqual({ refImageUrls: ['https://s3.example.com/u/p/a.png', DATA_URL] });
  expect(storage.read).not.toHaveBeenCalled();
});

test.each([
  ['Google image', () => image('GoogleAI')],
  ['OpenAI image', () => image('OpenAI')],
  ['Google video', () => video('GoogleAI')],
])('%s gets the bytes too', async (_name, build) => {
  expect(await load(build(), ['u/p/a.png', DATA_URL])).toEqual({
    refImages: [Buffer.from('bytes of u/p/a.png').toString('base64'), 'AAAA'],
    refImageUrls: ['https://s3.example.com/u/p/a.png', DATA_URL],
  });
});

test('RunningHub video cannot open links to a local server, so it gets the bytes then', async () => {
  storage.getPresignedUrl.mockImplementation(async (key) => `http://localhost:9000/${key}`);
  expect((await load(video('RunningHub'), ['u/p/a.png'])).refImages).toHaveLength(1);
});

test('a deleted reference image fails the job before the provider is asked', async () => {
  await expect(load(video('Grok'), ['u/p/gone.png'])).rejects.toThrow('Reference image not found in storage: u/p/gone.png');
});

test('a job without reference images loads nothing', async () => {
  expect(await load(video('Grok'))).toEqual({});
  expect(await load(video('Grok'), [])).toEqual({});
});
