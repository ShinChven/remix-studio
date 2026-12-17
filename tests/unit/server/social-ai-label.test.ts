import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { TwitterChannel } from '../../../server/services/social/twitter-channel';
import { ThreadsChannel } from '../../../server/services/social/threads-channel';

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

const fetchMock = vi.fn();
const calls = (fragment: string) => fetchMock.mock.calls.filter(([url]) => String(url).includes(fragment));

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('X made_with_ai', () => {
  beforeEach(() => {
    fetchMock.mockImplementation(async (url: string) =>
      url.includes('/2/media/upload') ? json({ data: { id: 'media-1' } }) : json({ data: { id: 'tweet-1' } }),
    );
  });

  const tweetBody = () => JSON.parse(calls('/2/tweets')[0][1].body);
  const image = { type: 'image' as const, mimeType: 'image/jpeg', buffer: Buffer.from('i') };

  test('is set on a post with media when the post is AI-generated', async () => {
    await new TwitterChannel().publish('hello', [image], { accessToken: 'at' }, { aiGenerated: true });
    expect(tweetBody()).toMatchObject({ text: 'hello', media: { media_ids: ['media-1'] }, made_with_ai: true });
  });

  test('is left out when the post is not AI-generated', async () => {
    await new TwitterChannel().publish('hello', [image], { accessToken: 'at' }, { aiGenerated: false });
    expect(tweetBody()).not.toHaveProperty('made_with_ai');
  });

  test('is left out of a text-only post, since it labels media', async () => {
    await new TwitterChannel().publish('hello', [], { accessToken: 'at' }, { aiGenerated: true });
    expect(tweetBody()).not.toHaveProperty('made_with_ai');
  });
});

describe('Threads is_made_with_ai', () => {
  let containers = 0;
  beforeEach(() => {
    containers = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/me/threads')) return json({ id: `container-${++containers}` });
      if (url.endsWith('/me/threads_publish')) return json({ id: 'published-1' });
      if (url.includes('fields=status')) return json({ status: 'FINISHED' });
      return json({ permalink: 'https://www.threads.net/@a/post/1' });
    });
  });

  const containerBodies = () => calls('/me/threads').filter(([url]) => String(url).endsWith('/me/threads')).map(([, init]) => new URLSearchParams(init.body));
  const image = (n: number) => ({ type: 'image' as const, mimeType: 'image/jpeg', publicUrl: `https://cdn.test/${n}.jpg` });

  test('is set on a text post', async () => {
    await new ThreadsChannel().publish('hello', [], { accessToken: 'at' }, { aiGenerated: true });
    const [body] = containerBodies();
    expect(body.get('media_type')).toBe('TEXT');
    expect(body.get('is_made_with_ai')).toBe('true');
  });

  test('is set on a single-image post', async () => {
    await new ThreadsChannel().publish('hello', [image(1)], { accessToken: 'at' }, { aiGenerated: true });
    const [body] = containerBodies();
    expect(body.get('media_type')).toBe('IMAGE');
    expect(body.get('text')).toBe('hello');
    expect(body.get('is_made_with_ai')).toBe('true');
  });

  test('goes on the carousel parent only, never on its items', async () => {
    await new ThreadsChannel().publish('hello', [image(1), image(2)], { accessToken: 'at' }, { aiGenerated: true });
    const bodies = containerBodies();
    expect(bodies).toHaveLength(3);
    for (const child of bodies.slice(0, 2)) {
      expect(child.get('is_carousel_item')).toBe('true');
      expect(child.has('is_made_with_ai')).toBe(false);
    }
    expect(bodies[2].get('media_type')).toBe('CAROUSEL');
    expect(bodies[2].get('is_made_with_ai')).toBe('true');
  });

  test('is left out when the post is not AI-generated', async () => {
    await new ThreadsChannel().publish('hello', [image(1)], { accessToken: 'at' }, { aiGenerated: false });
    expect(containerBodies()[0].has('is_made_with_ai')).toBe(false);
  });
});
