import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { normalizePostTags } from '../../../server/utils/post-tags';
import { DeviantArtChannel, deviationFields } from '../../../server/services/social/deviantart-channel';
import { ThreadsChannel, threadsTopicTag } from '../../../server/services/social/threads-channel';
import { TwitterChannel } from '../../../server/services/social/twitter-channel';
import { InstagramChannel } from '../../../server/services/social/instagram-channel';

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('normalizePostTags', () => {
  test('drops "#", extra spaces, blanks and duplicates, keeping the first spelling', () => {
    expect(normalizePostTags(['#Neon', '  neon ', 'digital   art', '', '##', '＃风景', 'CyberPunk', 'cyberpunk'])).toEqual([
      'Neon',
      'digital art',
      '风景',
      'CyberPunk',
    ]);
  });

  test('keeps at most 30 tags of at most 50 characters', () => {
    expect(normalizePostTags(Array.from({ length: 40 }, (_, i) => `t${i}`))).toHaveLength(30);
    expect(Array.from(normalizePostTags(['x'.repeat(80)])[0])).toHaveLength(50);
  });
});

describe('DeviantArt tags', () => {
  test('come from the post tags first, then the text hashtags, without duplicates', () => {
    expect(deviationFields('Harbor #neon #city', ['Neon', 'digital art', 'café']).tags).toEqual(['Neon', 'digitalart', 'cafe', 'city']);
  });

  test('stay at 30 across post tags and hashtags', () => {
    const postTags = Array.from({ length: 25 }, (_, i) => `p${i}`);
    const text = Array.from({ length: 10 }, (_, i) => `#h${i}`).join(' ');
    const { tags } = deviationFields(text, postTags);
    expect(tags).toHaveLength(30);
    expect(tags.slice(24, 26)).toEqual(['p24', 'h0']);
  });

  test('are sent with the Sta.sh upload', async () => {
    vi.stubEnv('DEVIANTART_CLIENT_ID', '1234');
    vi.stubEnv('DEVIANTART_CLIENT_SECRET', 'secret');
    fetchMock
      .mockResolvedValueOnce(json({ status: 'success', itemid: 1 }))
      .mockResolvedValueOnce(json({ status: 'success', deviationid: 'D-1' }));
    await new DeviantArtChannel().publish(
      'Harbor #neon',
      [{ type: 'image', mimeType: 'image/png', buffer: Buffer.from('p') }],
      { accessToken: 'at' },
      { tags: ['cyberpunk', 'neon'] },
    );
    expect((fetchMock.mock.calls[0][1].body as FormData).getAll('tags[]')).toEqual(['cyberpunk', 'neon']);
  });
});

describe('Threads topic tag', () => {
  test('is the first usable tag, without periods or ampersands, up to 50 characters', () => {
    expect(threadsTopicTag(['Digital Art', 'neon'])).toBe('Digital Art');
    expect(threadsTopicTag(['...', 'R&D.lab'])).toBe('RDlab');
    expect(Array.from(threadsTopicTag(['y'.repeat(70)])!)).toHaveLength(50);
    expect(threadsTopicTag([])).toBeUndefined();
    expect(threadsTopicTag(undefined)).toBeUndefined();
  });

  let containers = 0;
  const mockThreads = () => {
    containers = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/me/threads')) return json({ id: `container-${++containers}` });
      if (url.endsWith('/me/threads_publish')) return json({ id: 'published-1' });
      if (url.includes('fields=status')) return json({ status: 'FINISHED' });
      return json({ permalink: 'https://www.threads.net/@a/post/1' });
    });
  };
  const containerBodies = () =>
    fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/me/threads')).map(([, init]) => new URLSearchParams(init.body));
  const image = (n: number) => ({ type: 'image' as const, mimeType: 'image/jpeg', publicUrl: `https://cdn.test/${n}.jpg` });

  test('goes on a text post, leaving the text as it is', async () => {
    mockThreads();
    await new ThreadsChannel().publish('hello', [], { accessToken: 'at' }, { tags: ['neon', 'city'] });
    const [body] = containerBodies();
    expect(body.get('topic_tag')).toBe('neon');
    expect(body.get('text')).toBe('hello');
  });

  test('goes on the carousel parent only', async () => {
    mockThreads();
    await new ThreadsChannel().publish('hello', [image(1), image(2)], { accessToken: 'at' }, { tags: ['neon'] });
    const bodies = containerBodies();
    expect(bodies.slice(0, 2).every((child) => !child.has('topic_tag'))).toBe(true);
    expect(bodies[2].get('topic_tag')).toBe('neon');
  });

  test('is left out when the post has no tags', async () => {
    mockThreads();
    await new ThreadsChannel().publish('hello #neon', [], { accessToken: 'at' }, {});
    expect(containerBodies()[0].has('topic_tag')).toBe(false);
  });
});

describe('channels without a tag field', () => {
  test('X sends the text as it is', async () => {
    fetchMock.mockResolvedValue(json({ data: { id: 'tweet-1' } }));
    await new TwitterChannel().publish('hello', [], { accessToken: 'at' }, { tags: ['neon'] });
    const body = JSON.parse(fetchMock.mock.calls.find(([url]) => String(url).includes('/2/tweets'))![1].body);
    expect(body).toEqual({ text: 'hello' });
  });

  test('Instagram sends the caption as it is', async () => {
    vi.stubEnv('INSTAGRAM_APP_ID', 'ig-app');
    vi.stubEnv('INSTAGRAM_APP_SECRET', 'ig-secret');
    fetchMock.mockImplementation(async (url: string) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/me')) return json({ user_id: '1789' });
      if (path.endsWith('/1789/media')) return json({ id: 'c1' });
      if (path.endsWith('/1789/media_publish')) return json({ id: 'media-1' });
      if (path.endsWith('/c1')) return json({ status_code: 'FINISHED' });
      return json({ permalink: 'https://www.instagram.com/p/abc/' });
    });
    await new InstagramChannel().publish(
      'Harbor',
      [{ type: 'image', mimeType: 'image/jpeg', publicUrl: 'https://s3.example/i1.jpg' }],
      { accessToken: 'tok' },
      { tags: ['neon'] },
    );
    const container = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/1789/media'))!;
    expect(Object.fromEntries(new URLSearchParams(container[1].body))).toEqual({
      image_url: 'https://s3.example/i1.jpg',
      caption: 'Harbor',
      access_token: 'tok',
    });
  });
});
