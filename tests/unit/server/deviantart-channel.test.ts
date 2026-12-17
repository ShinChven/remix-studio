import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { DeviantArtChannel, deviationFields } from '../../../server/services/social/deviantart-channel';
import { selectDeviantArtMedia, SocialChannelFactory, type MediaKind } from '../../../server/services/social';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('deviationFields', () => {
  test('takes the title from the first line with words, without hashtags or links', () => {
    const fields = deviationFields('#cyberpunk #neon\nNeon rain over the harbor https://example.com #city\n\nMore notes');
    expect(fields.title).toBe('Neon rain over the harbor');
    expect(fields.tags).toEqual(['cyberpunk', 'neon', 'city']);
    expect(fields.description).toBe('#cyberpunk #neon\nNeon rain over the harbor https://example.com #city\n\nMore notes');
  });

  test('cuts a long title to 50 characters at a word boundary', () => {
    const { title } = deviationFields('A very long title that keeps going well past the fifty character limit');
    expect(Array.from(title).length).toBeLessThanOrEqual(50);
    expect(title).toBe('A very long title that keeps going well past the');
  });

  test('cuts text without spaces at 50 characters', () => {
    const { title } = deviationFields('霓虹'.repeat(40));
    expect(Array.from(title)).toHaveLength(50);
  });

  test('falls back to Untitled', () => {
    expect(deviationFields('').title).toBe('Untitled');
    expect(deviationFields('#only #tags').title).toBe('Untitled');
  });

  test('keeps tags to letters, digits and underscores, without duplicates, up to 30', () => {
    const many = Array.from({ length: 40 }, (_, i) => `#tag${i}`).join(' ');
    expect(deviationFields(many).tags).toHaveLength(30);
    expect(deviationFields('#AI_art #ai_art #風景 #café').tags).toEqual(['AI_art', 'cafe']);
  });
});

describe('selectDeviantArtMedia', () => {
  const items = (...kinds: MediaKind[]) => kinds.map((type, index) => ({ id: `m${index}`, type }));

  test('keeps the first image or GIF only', () => {
    expect(selectDeviantArtMedia(items('video', 'image', 'image')).map((m) => m.id)).toEqual(['m1']);
    expect(selectDeviantArtMedia(items('gif', 'image')).map((m) => m.id)).toEqual(['m0']);
  });

  test('keeps nothing when there is no image', () => {
    expect(selectDeviantArtMedia(items('video'))).toEqual([]);
  });
});

describe('DeviantArtChannel', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubEnv('DEVIANTART_CLIENT_ID', '1234');
    vi.stubEnv('DEVIANTART_CLIENT_SECRET', 'secret');
    vi.stubEnv('APP_URL', 'https://studio.test');
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  test('is built by the factory only when configured', () => {
    expect(SocialChannelFactory.getChannel('deviantart')).toBeInstanceOf(DeviantArtChannel);
    vi.stubEnv('DEVIANTART_CLIENT_SECRET', '');
    expect(() => SocialChannelFactory.getChannel('deviantart')).toThrow(/DEVIANTART_CLIENT_ID/);
  });

  test('builds a PKCE authorize URL with space-separated scopes', () => {
    const url = new URL(new DeviantArtChannel().getAuthUrl('state-1', 'challenge-1'));
    expect(url.origin + url.pathname).toBe('https://www.deviantart.com/oauth2/authorize');
    expect(url.searchParams.get('client_id')).toBe('1234');
    expect(url.searchParams.get('redirect_uri')).toBe('https://studio.test/api/social/deviantart/callback');
    expect(url.searchParams.get('scope')).toBe('basic user stash publish');
    expect(url.searchParams.get('code_challenge')).toBe('challenge-1');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('state')).toBe('state-1');
  });

  test('exchanges the code with the verifier and reads the tokens', async () => {
    fetchMock.mockResolvedValueOnce(
      json({ status: 'success', access_token: 'at', refresh_token: 'rt', expires_in: 3600, scope: 'basic user stash publish' }),
    );
    const tokens = await new DeviantArtChannel().exchangeCode('code-1', 'verifier-1');

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://www.deviantart.com/oauth2/token');
    const body = new URLSearchParams(init.body);
    expect(body.get('grant_type')).toBe('authorization_code');
    expect(body.get('code')).toBe('code-1');
    expect(body.get('code_verifier')).toBe('verifier-1');
    expect(body.get('client_secret')).toBe('secret');
    expect(body.get('redirect_uri')).toBe('https://studio.test/api/social/deviantart/callback');
    expect(tokens.accessToken).toBe('at');
    expect(tokens.refreshToken).toBe('rt');
    expect(tokens.scopes).toEqual(['basic', 'user', 'stash', 'publish']);
    expect(tokens.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 3500 * 1000);
  });

  test('reads the profile from whoami', async () => {
    fetchMock.mockResolvedValueOnce(json({ userid: 'U-1', username: 'painter', usericon: 'https://a.test/icon.png', type: 'regular' }));
    const profile = await new DeviantArtChannel().getProfile('at');
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer at');
    expect(profile).toEqual({ accountId: 'U-1', profileName: 'painter', avatarUrl: 'https://a.test/icon.png', username: 'painter' });
  });

  test('uploads the first image to Sta.sh, then publishes it', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ status: 'success', itemid: 987 }))
      .mockResolvedValueOnce(json({ status: 'success', deviationid: 'D-1', url: 'https://www.deviantart.com/painter/art/x-1' }));

    const result = await new DeviantArtChannel().publish(
      'Harbor at night #neon',
      [
        { type: 'video', mimeType: 'video/mp4', buffer: Buffer.from('v') },
        { type: 'image', mimeType: 'image/jpeg', buffer: Buffer.from('first') },
        { type: 'image', mimeType: 'image/jpeg', buffer: Buffer.from('second') },
      ],
      { accessToken: 'at' },
      { aiGenerated: true },
    );

    expect(result).toEqual({ externalId: 'D-1', externalUrl: 'https://www.deviantart.com/painter/art/x-1' });

    const [submitUrl, submitInit] = fetchMock.mock.calls[0];
    expect(submitUrl).toBe('https://www.deviantart.com/api/v1/oauth2/stash/submit');
    const form = submitInit.body as FormData;
    expect(form.get('title')).toBe('Harbor at night');
    expect(form.get('artist_comments')).toBe('Harbor at night #neon');
    expect(form.getAll('tags[]')).toEqual(['neon']);
    expect(form.get('is_ai_generated')).toBe('true');
    const file = form.get('file') as File;
    expect(await file.text()).toBe('first');
    expect(file.type).toBe('image/jpeg');

    const [publishUrl, publishInit] = fetchMock.mock.calls[1];
    expect(publishUrl).toBe('https://www.deviantart.com/api/v1/oauth2/stash/publish');
    const publishBody = new URLSearchParams(publishInit.body);
    expect(publishBody.get('itemid')).toBe('987');
    expect(publishBody.get('is_mature')).toBe('false');
    expect(publishBody.get('is_ai_generated')).toBe('true');
  });

  test('marks the deviation as not AI-generated when the post says so', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ status: 'success', itemid: 5 }))
      .mockResolvedValueOnce(json({ status: 'success', deviationid: 'D-2', url: 'https://www.deviantart.com/a/art/b-2' }));
    await new DeviantArtChannel().publish('t', [{ type: 'image', mimeType: 'image/png', buffer: Buffer.from('p') }], { accessToken: 'at' }, { aiGenerated: false });
    expect((fetchMock.mock.calls[0][1].body as FormData).get('is_ai_generated')).toBe('false');
    expect(new URLSearchParams(fetchMock.mock.calls[1][1].body).get('is_ai_generated')).toBe('false');
  });

  test('refuses a post without an image before calling DeviantArt', async () => {
    await expect(
      new DeviantArtChannel().publish('text only', [{ type: 'video', mimeType: 'video/mp4', buffer: Buffer.from('v') }], { accessToken: 'at' }),
    ).rejects.toThrow(/images only/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('reports DeviantArt errors with the HTTP status and error code', async () => {
    fetchMock.mockResolvedValueOnce(json({ status: 'success', itemid: 1 })).mockResolvedValueOnce(
      json({ error: 'invalid_request', error_description: 'Must accept DA submission policy', error_code: 0 }, 400),
    );
    await expect(
      new DeviantArtChannel().publish('t', [{ type: 'image', mimeType: 'image/png', buffer: Buffer.from('p') }], { accessToken: 'at' }),
    ).rejects.toThrow('DeviantArt publish failed: 400 Must accept DA submission policy (code 0)');
  });
});
