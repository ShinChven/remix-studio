import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { InstagramChannel } from '../../../server/services/social/instagram-channel';
import { selectInstagramMedia, SocialChannelFactory, type MediaKind, type PreparedSocialMedia } from '../../../server/services/social';
import { fitInstagramImage, instagramFrameRatio } from '../../../server/utils/post-image-encoding';
import { collectPostMediaStorageKeys, instagramImageKey } from '../../../server/utils/post-media-cleanup';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const fetchMock = vi.fn();
const env = { ...process.env };

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  process.env.INSTAGRAM_APP_ID = 'ig-app';
  process.env.INSTAGRAM_APP_SECRET = 'ig-secret';
  process.env.APP_URL = 'https://studio.example';
});

afterEach(() => {
  vi.unstubAllGlobals();
  process.env = { ...env };
});

/** Answers Instagram's endpoints: containers get ids c1, c2...; every status check is FINISHED. */
function instagramApi(overrides: { status?: string } = {}) {
  let next = 0;
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/me')) return json({ user_id: '1789', id: 'app-scoped', username: 'remix', name: 'Remix' });
    if (u.pathname.endsWith('/1789/media')) return json({ id: `c${++next}` });
    if (u.pathname.endsWith('/1789/media_publish')) return json({ id: 'media-1' });
    if (/\/c\d+$/.test(u.pathname)) return json({ status_code: overrides.status ?? 'FINISHED', status: 'subcode 2207026' });
    if (u.pathname.endsWith('/media-1')) return json({ permalink: 'https://www.instagram.com/p/abc/' });
    throw new Error(`Unexpected ${init?.method ?? 'GET'} ${url}`);
  });
}

const containerCalls = () => fetchMock.mock.calls
  .filter(([url]) => String(url).endsWith('/1789/media'))
  .map(([, init]) => Object.fromEntries(new URLSearchParams(String((init as RequestInit).body))));

const image = (n: number): PreparedSocialMedia => ({ type: 'image', mimeType: 'image/jpeg', publicUrl: `https://s3.example/i${n}.jpg` });
const video: PreparedSocialMedia = { type: 'video', mimeType: 'video/mp4', publicUrl: 'https://s3.example/v.mp4' };

describe('InstagramChannel auth', () => {
  test('sends the user to Instagram Login with the publishing scopes', () => {
    const url = new URL(new InstagramChannel().getAuthUrl('st', 'ignored'));
    expect(url.origin + url.pathname).toBe('https://www.instagram.com/oauth/authorize');
    expect(url.searchParams.get('scope')).toBe('instagram_business_basic,instagram_business_content_publish');
    expect(url.searchParams.get('redirect_uri')).toBe('https://studio.example/api/social/instagram/callback');
    expect(url.searchParams.get('state')).toBe('st');
  });

  test('exchanges the code and swaps the token for a long-lived one', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ data: [{ access_token: 'short', user_id: '1789', permissions: 'instagram_business_basic,instagram_business_content_publish' }] }))
      .mockResolvedValueOnce(json({ access_token: 'long', token_type: 'bearer', expires_in: 5184000 }));
    const tokens = await new InstagramChannel().exchangeCode('abc#_', 'ignored');

    const [codeUrl, codeInit] = fetchMock.mock.calls[0];
    expect(codeUrl).toBe('https://api.instagram.com/oauth/access_token');
    expect(new URLSearchParams(String(codeInit.body)).get('code')).toBe('abc');
    const longUrl = new URL(fetchMock.mock.calls[1][0]);
    expect(longUrl.searchParams.get('grant_type')).toBe('ig_exchange_token');
    expect(longUrl.searchParams.get('access_token')).toBe('short');

    expect(tokens).toMatchObject({ accessToken: 'long', refreshToken: 'long', scopes: ['instagram_business_basic', 'instagram_business_content_publish'] });
    expect(tokens.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 59 * 24 * 3600 * 1000);
  });

  test('refreshes a long-lived token by presenting it', async () => {
    fetchMock.mockResolvedValueOnce(json({ access_token: 'long-2', expires_in: 5184000 }));
    const tokens = await new InstagramChannel().refreshTokens('long');
    const url = new URL(fetchMock.mock.calls[0][0]);
    expect(url.pathname).toBe('/refresh_access_token');
    expect(url.searchParams.get('grant_type')).toBe('ig_refresh_token');
    expect(tokens.refreshToken).toBe('long-2');
  });

  test('profiles use the professional account id', async () => {
    instagramApi();
    expect(await new InstagramChannel().getProfile('tok')).toMatchObject({ accountId: '1789', username: 'remix', profileName: 'Remix' });
  });

  test('the factory needs the app id and secret', () => {
    delete process.env.INSTAGRAM_APP_SECRET;
    expect(() => SocialChannelFactory.getChannel('instagram')).toThrow(/INSTAGRAM_APP_ID and INSTAGRAM_APP_SECRET/);
  });
});

describe('InstagramChannel publish', () => {
  test('one image: caption and AI label on its own container', async () => {
    instagramApi();
    const result = await new InstagramChannel().publish('Neon harbor #ai', [image(1)], { accessToken: 'tok' }, { aiGenerated: true });
    expect(containerCalls()).toEqual([
      { image_url: 'https://s3.example/i1.jpg', caption: 'Neon harbor #ai', is_ai_generated: 'true', access_token: 'tok' },
    ]);
    expect(result).toEqual({ externalId: 'media-1', externalUrl: 'https://www.instagram.com/p/abc/' });
  });

  test('a carousel puts the caption and label on the carousel, not its items', async () => {
    instagramApi();
    await new InstagramChannel().publish('Set', [image(1), video, image(2)], { accessToken: 'tok' }, { aiGenerated: true });
    const calls = containerCalls();
    expect(calls.slice(0, 3)).toEqual([
      { image_url: 'https://s3.example/i1.jpg', is_carousel_item: 'true', access_token: 'tok' },
      { media_type: 'VIDEO', video_url: 'https://s3.example/v.mp4', is_carousel_item: 'true', access_token: 'tok' },
      { image_url: 'https://s3.example/i2.jpg', is_carousel_item: 'true', access_token: 'tok' },
    ]);
    expect(calls[3]).toEqual({ media_type: 'CAROUSEL', children: 'c1,c2,c3', caption: 'Set', is_ai_generated: 'true', access_token: 'tok' });
    const publish = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/media_publish'));
    expect(new URLSearchParams(String(publish![1].body)).get('creation_id')).toBe('c4');
  });

  test('one video goes out as a reel in the feed, with no label when the setting is off', async () => {
    instagramApi();
    await new InstagramChannel().publish('', [video], { accessToken: 'tok' }, { aiGenerated: false });
    expect(containerCalls()).toEqual([{ media_type: 'REELS', video_url: 'https://s3.example/v.mp4', share_to_feed: 'true', access_token: 'tok' }]);
  });

  test('keeps the first 20 items', async () => {
    instagramApi();
    await new InstagramChannel().publish('', Array.from({ length: 23 }, (_, i) => image(i)), { accessToken: 'tok' });
    expect(containerCalls()).toHaveLength(21);
  });

  test('refuses what Instagram would refuse, before creating anything', async () => {
    instagramApi();
    const channel = new InstagramChannel();
    await expect(channel.publish('text only', [], { accessToken: 'tok' })).rejects.toThrow(/at least one image or video/);
    await expect(channel.publish('x'.repeat(2201), [image(1)], { accessToken: 'tok' })).rejects.toThrow(/2200 characters/);
    const tags = Array.from({ length: 31 }, (_, i) => `#t${i}`).join(' ');
    await expect(channel.publish(tags, [image(1)], { accessToken: 'tok' })).rejects.toThrow(/30 hashtags/);
    expect(containerCalls()).toHaveLength(0);
  });

  test('reports a container Meta could not process', async () => {
    instagramApi({ status: 'ERROR' });
    await expect(new InstagramChannel().publish('', [image(1)], { accessToken: 'tok' })).rejects.toThrow(/ERROR: subcode 2207026/);
  });
});

describe('selectInstagramMedia', () => {
  test('keeps up to 20 items of any kind, in order', () => {
    const items = (Array.from({ length: 22 }, (_, i) => (i % 3 === 0 ? 'video' : 'image')) as MediaKind[]).map((type, i) => ({ id: i, type }));
    expect(selectInstagramMedia(items).map((item) => item.id)).toEqual(items.slice(0, 20).map((item) => item.id));
  });
});

describe('fitInstagramImage', () => {
  const make = (width: number, height: number) =>
    sharp({ create: { width, height, channels: 3, background: { r: 200, g: 180, b: 40 } } }).png().toBuffer();

  test('a 2:3 portrait gets bars at the sides to make 4:5, at 1440 px wide', async () => {
    const fitted = await fitInstagramImage(await make(2000, 3000));
    expect(fitted.padded).toBe(true);
    expect(fitted.width).toBe(1440);
    expect(fitted.width / fitted.height).toBeGreaterThanOrEqual(0.8);
    expect(fitted.width / fitted.height).toBeLessThan(0.81);
    const meta = await sharp(fitted.buffer).metadata();
    expect([meta.format, meta.space]).toEqual(['jpeg', 'srgb']);
    // The bar is black and the picture is untouched in the middle.
    const left = await sharp(await sharp(fitted.buffer).extract({ left: 0, top: 800, width: 40, height: 40 }).toBuffer()).stats();
    const middle = await sharp(await sharp(fitted.buffer).extract({ left: 700, top: 800, width: 40, height: 40 }).toBuffer()).stats();
    expect(left.channels[0].mean).toBeLessThan(10);
    expect(middle.channels[0].mean).toBeGreaterThan(190);
  });

  test('a 16:9 landscape is in range and only scaled', async () => {
    const fitted = await fitInstagramImage(await make(1920, 1080));
    expect(fitted).toMatchObject({ padded: false, width: 1440, height: 810 });
  });

  test('a wide panorama gets bars above and below', async () => {
    const fitted = await fitInstagramImage(await make(3000, 1000));
    expect(fitted.padded).toBe(true);
    expect(fitted.width / fitted.height).toBeLessThanOrEqual(1.91);
  });

  test('carousel images are fitted to the first image\'s frame', async () => {
    const frame = instagramFrameRatio(1000, 1000);
    const fitted = await fitInstagramImage(await make(1600, 900), frame);
    expect(fitted.width).toBe(fitted.height);
  });

  test('a small image is not enlarged', async () => {
    const fitted = await fitInstagramImage(await make(800, 800));
    expect([fitted.width, fitted.height, fitted.padded]).toEqual([800, 800, false]);
  });
});

describe('Instagram copies are cleaned up with their post', () => {
  test('deleting a post also removes any framed copy left from a cut-short send', () => {
    const storage = { getBucketName: () => 'bucket' } as any;
    const keys = collectPostMediaStorageKeys(
      [{ id: 'm1', postId: 'p1', sourceUrl: 'campaigns/c_1/posts/p1/media/m1.raw.jpg' }],
      storage,
      { userId: 'u', campaignId: 'c 1', postId: 'p1' },
    );
    expect(keys).toContain(instagramImageKey('c 1', 'p1', 'm1'));
    expect(instagramImageKey('c 1', 'p1', 'm1')).toBe('campaigns/c_1/posts/p1/media/m1.instagram.jpg');
  });
});
