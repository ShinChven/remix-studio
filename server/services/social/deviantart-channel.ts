import { ISocialChannel, TokenSet, SocialProfile, PreparedSocialMedia, PublishResult, PublishOptions, MediaKind, selectDeviantArtMedia } from './index';
import { sendPublishRequest, UncertainPublishError } from './publish-request';

/**
 * DeviantArt social channel adapter.
 *
 * Verified against DeviantArt's developer docs (deviantart.readme.io) on
 * 2026-12-17.
 *
 * - OAuth 2 authorization code with PKCE (S256). Access tokens last one hour,
 *   refresh tokens three months; PostManager refreshes ahead of expiry.
 * - A deviation is one image. Publishing uploads the file to Sta.sh
 *   (`stash/submit`), then publishes that Sta.sh item (`stash/publish`).
 * - The deviation's title and description are taken from the post's text,
 *   its tags from the post's tags and the text's hashtags: see
 *   `deviationFields`. `is_ai_generated` follows the
 *   post's AI-generated setting.
 */
export class DeviantArtChannel implements ISocialChannel {
  platformName = 'deviantart';
  private clientId: string;
  private clientSecret: string;
  private redirectUri: string;

  private static readonly SITE = 'https://www.deviantart.com';
  private static readonly API = 'https://www.deviantart.com/api/v1/oauth2';
  private static readonly SCOPES = ['basic', 'user', 'stash', 'publish'];
  // DeviantArt may answer requests without a User-Agent with an HTML 403.
  private static readonly USER_AGENT = 'RemixStudio/1.0';

  constructor() {
    this.clientId = process.env.DEVIANTART_CLIENT_ID!;
    this.clientSecret = process.env.DEVIANTART_CLIENT_SECRET!;
    this.redirectUri = `${process.env.APP_URL || 'http://localhost:3000'}/api/social/deviantart/callback`;
  }

  /**
   * DeviantArt reports failures as `{ error, error_description, error_code? }`.
   * Keep the HTTP status in the message: PostManager looks for 401/403 to
   * decide whether to refresh the token and try again.
   */
  private static async describeError(response: Response, action: string): Promise<string> {
    const body = await response.text();
    try {
      const data = JSON.parse(body);
      const detail = data?.error_description || data?.error;
      if (detail) {
        const code = data.error_code !== undefined ? ` (code ${data.error_code})` : '';
        return `${action}: ${response.status} ${detail}${code}`;
      }
    } catch {
      // Not JSON; fall through to the raw body.
    }
    return `${action}: ${response.status} ${body.slice(0, 500)}`;
  }

  getAuthUrl(state: string, codeChallenge: string): string {
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: this.clientId,
      redirect_uri: this.redirectUri,
      scope: DeviantArtChannel.SCOPES.join(' '),
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });
    return `${DeviantArtChannel.SITE}/oauth2/authorize?${params.toString()}`;
  }

  async exchangeCode(code: string, codeVerifier: string): Promise<TokenSet> {
    return this.requestToken(
      {
        grant_type: 'authorization_code',
        code,
        redirect_uri: this.redirectUri,
        code_verifier: codeVerifier,
      },
      'Failed to exchange code',
    );
  }

  async refreshTokens(refreshToken: string): Promise<TokenSet> {
    return this.requestToken({ grant_type: 'refresh_token', refresh_token: refreshToken }, 'Failed to refresh token');
  }

  private async requestToken(fields: Record<string, string>, action: string): Promise<TokenSet> {
    const response = await fetch(`${DeviantArtChannel.SITE}/oauth2/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': DeviantArtChannel.USER_AGENT,
      },
      body: new URLSearchParams({ ...fields, client_id: this.clientId, client_secret: this.clientSecret }).toString(),
    });
    if (!response.ok) {
      throw new Error(await DeviantArtChannel.describeError(response, action));
    }
    const data = await response.json();
    if (data.status && data.status !== 'success') {
      throw new Error(`${action}: ${data.error_description || data.error || data.status}`);
    }
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: data.expires_in ? new Date(Date.now() + data.expires_in * 1000) : undefined,
      scopes: typeof data.scope === 'string' ? data.scope.split(/[\s,]+/).filter(Boolean) : undefined,
    };
  }

  async getProfile(accessToken: string): Promise<SocialProfile> {
    const response = await fetch(`${DeviantArtChannel.API}/user/whoami`, {
      headers: { Authorization: `Bearer ${accessToken}`, 'User-Agent': DeviantArtChannel.USER_AGENT },
    });
    if (!response.ok) {
      throw new Error(await DeviantArtChannel.describeError(response, 'Failed to fetch DeviantArt profile'));
    }
    const data = await response.json();
    return {
      accountId: data.userid,
      profileName: data.username,
      avatarUrl: data.usericon ?? undefined,
      username: data.username,
    };
  }

  selectMedia<T extends { type: MediaKind }>(items: T[]): T[] {
    return selectDeviantArtMedia(items);
  }

  async publish(text: string, media: PreparedSocialMedia[], tokens: TokenSet, options: PublishOptions = {}): Promise<PublishResult> {
    const [image] = this.selectMedia(media);
    if (!image) {
      throw new Error('DeviantArt publishes images only: add an image to this post to send it to DeviantArt.');
    }
    if (!image.buffer) {
      throw new Error('DeviantArt upload needs the image file (buffer was missing).');
    }

    const fields = deviationFields(text, options.tags);
    const aiGenerated = options.aiGenerated ?? false;
    const itemId = await this.submitToStash(image, fields, aiGenerated, tokens.accessToken);
    return this.publishStashItem(itemId, aiGenerated, tokens.accessToken);
  }

  /** Upload the file to the user's Sta.sh and return its item id. */
  private async submitToStash(image: PreparedSocialMedia, fields: DeviationFields, aiGenerated: boolean, accessToken: string): Promise<number> {
    const form = new FormData();
    form.append('title', fields.title);
    if (fields.description) form.append('artist_comments', fields.description);
    for (const tag of fields.tags) form.append('tags[]', tag);
    form.append('is_ai_generated', String(aiGenerated));
    const extension = image.mimeType.split('/')[1]?.replace('jpeg', 'jpg') || 'jpg';
    form.append('file', new Blob([new Uint8Array(image.buffer!)], { type: image.mimeType }), `remix-studio.${extension}`);

    const response = await fetch(`${DeviantArtChannel.API}/stash/submit`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'User-Agent': DeviantArtChannel.USER_AGENT },
      body: form,
    });
    if (!response.ok) {
      throw new Error(await DeviantArtChannel.describeError(response, 'DeviantArt upload failed'));
    }
    const data = await response.json();
    if (data.itemid === undefined || data.itemid === null) {
      throw new Error(`DeviantArt upload failed: no Sta.sh item id in response (${JSON.stringify(data).slice(0, 300)})`);
    }
    return data.itemid;
  }

  /** Publish a Sta.sh item as a deviation in the user's gallery. */
  private async publishStashItem(itemId: number, aiGenerated: boolean, accessToken: string): Promise<PublishResult> {
    const body = new URLSearchParams({
      itemid: String(itemId),
      is_mature: 'false',
      is_ai_generated: String(aiGenerated),
    });
    const data = await sendPublishRequest('DeviantArt', `${DeviantArtChannel.API}/stash/publish`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': DeviantArtChannel.USER_AGENT,
      },
      body: body.toString(),
    }, (response) => DeviantArtChannel.describeError(response, 'DeviantArt publish failed'));
    if (!data?.deviationid) {
      throw new UncertainPublishError('DeviantArt', `no deviation id in response: ${JSON.stringify(data).slice(0, 300)}`);
    }
    return { externalId: data.deviationid, externalUrl: data.url || undefined };
  }
}

export interface DeviationFields {
  title: string;
  description: string;
  tags: string[];
}

/** DeviantArt's site caps titles at 50 characters; the API docs state no limit. */
export const DEVIANTART_TITLE_MAX = 50;
/** Kept to the tag count DeviantArt's site allows; the API docs state no limit. */
export const DEVIANTART_TAGS_MAX = 30;

/**
 * Title, description and tags for a deviation, from a post's text and tags.
 *
 * - Title: the first line that has words once hashtags and links are taken
 *   out, cut to 50 characters at a word boundary; "Untitled" when there is none.
 * - Description: the whole post text.
 * - Tags: the post's tags, then the text's hashtags, as letters, digits and
 *   underscores (all a tag may hold: accents and spaces dropped), without
 *   duplicates, at most 30.
 */
export function deviationFields(text: string, postTags: readonly string[] = []): DeviationFields {
  const description = text.trim();

  const tags: string[] = [];
  const seen = new Set<string>();
  const hashtags = Array.from(description.matchAll(/#([\p{L}\p{N}_]+)/gu), (match) => match[1]);
  for (const raw of [...postTags, ...hashtags]) {
    // Accents are dropped (café -> cafe); anything else outside A-Z, 0-9 and _ goes.
    const tag = raw.normalize('NFD').replace(/\p{M}/gu, '').replace(/[^A-Za-z0-9_]/g, '');
    const key = tag.toLowerCase();
    if (!tag || seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
    if (tags.length === DEVIANTART_TAGS_MAX) break;
  }

  let title = '';
  for (const line of description.split(/\r?\n/)) {
    const cleaned = line
      .replace(/https?:\/\/\S+/g, '')
      .replace(/#[\p{L}\p{N}_]+/gu, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (/[\p{L}\p{N}]/u.test(cleaned)) {
      title = cleaned;
      break;
    }
  }
  title = truncateAtWord(title, DEVIANTART_TITLE_MAX) || 'Untitled';

  return { title, description, tags };
}

function truncateAtWord(value: string, max: number): string {
  const chars = Array.from(value);
  if (chars.length <= max) return value;
  const cut = chars.slice(0, max).join('');
  const lastSpace = cut.lastIndexOf(' ');
  // Cut at the last space when it keeps most of the title; CJK text has none.
  const trimmed = lastSpace >= max * 0.6 ? cut.slice(0, lastSpace) : cut;
  return trimmed.replace(/[\s.,;:!?\-–—]+$/u, '');
}
