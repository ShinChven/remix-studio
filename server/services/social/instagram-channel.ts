import {
  INSTAGRAM_MAX_CAROUSEL_ITEMS,
  selectInstagramMedia,
  type ISocialChannel,
  type MediaKind,
  type PreparedSocialMedia,
  type PublishOptions,
  type PublishResult,
  type SocialProfile,
  type TokenSet,
} from './index';
import { sendPublishRequest, UncertainPublishError } from './publish-request';

/**
 * Instagram, through the Instagram API with Instagram Login. Posting needs an
 * Instagram professional (business or creator) account; no Facebook Page is
 * involved.
 *
 * Like Threads, publishing is container-based and Meta fetches each file from
 * a public URL, so `publish()` takes `PreparedSocialMedia.publicUrl`. PostManager
 * hands Instagram JPEGs already fitted to the frame it accepts; see
 * fitInstagramImage. A post needs at least one image or video: Instagram has
 * no text-only posts.
 */
export const INSTAGRAM_GRAPH = 'https://graph.instagram.com';
export const INSTAGRAM_API_VERSION = 'v27.0';
/** Longest caption Instagram takes. */
export const INSTAGRAM_CAPTION_MAX = 2200;
/** Hashtags one caption may carry. */
export const INSTAGRAM_HASHTAGS_MAX = 30;

export class InstagramChannel implements ISocialChannel {
  platformName = 'instagram';
  private appId: string;
  private appSecret: string;
  private redirectUri: string;

  private static readonly SCOPES = ['instagram_business_basic', 'instagram_business_content_publish'];

  /** Meta wraps failures as `{ error: { message } }`; show that message. */
  private static async describeError(response: Response, fallback: string): Promise<string> {
    const body = await response.text();
    try {
      const parsed = JSON.parse(body);
      const message = parsed?.error?.message || parsed?.error_message;
      if (message) return `${fallback}: ${response.status} ${message}`;
    } catch {
      // Not JSON: fall through to the raw body.
    }
    return `${fallback}: ${response.status} ${body}`;
  }

  constructor() {
    this.appId = process.env.INSTAGRAM_APP_ID!;
    this.appSecret = process.env.INSTAGRAM_APP_SECRET!;
    this.redirectUri = `${process.env.APP_URL || 'http://localhost:3000'}/api/social/instagram/callback`;
  }

  private api(path: string): string {
    return `${INSTAGRAM_GRAPH}/${INSTAGRAM_API_VERSION}/${path}`;
  }

  // Instagram Login does not use PKCE; the state cookie guards the callback.
  getAuthUrl(state: string, _codeChallenge: string): string {
    const params = new URLSearchParams({
      client_id: this.appId,
      redirect_uri: this.redirectUri,
      response_type: 'code',
      scope: InstagramChannel.SCOPES.join(','),
      state,
    });
    return `https://www.instagram.com/oauth/authorize?${params.toString()}`;
  }

  async exchangeCode(code: string, _codeVerifier: string): Promise<TokenSet> {
    const params = new URLSearchParams({
      client_id: this.appId,
      client_secret: this.appSecret,
      grant_type: 'authorization_code',
      redirect_uri: this.redirectUri,
      // Instagram appends "#_" to the code in the redirect.
      code: code.replace(/#_$/, ''),
    });
    const response = await fetch('https://api.instagram.com/oauth/access_token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });
    if (!response.ok) {
      throw new Error(await InstagramChannel.describeError(response, 'Failed to exchange code'));
    }
    const body = await response.json();
    // Documented as { data: [{ access_token, user_id, permissions }] }; older
    // responses are flat.
    const data = Array.isArray(body?.data) ? body.data[0] : body;
    const scopes = this.parseScopes(data?.permissions ?? data?.scope);

    // Swap the one-hour token for a long-lived (60 day) one straight away.
    const exchange = new URLSearchParams({
      grant_type: 'ig_exchange_token',
      client_secret: this.appSecret,
      access_token: data.access_token,
    });
    const longLived = await fetch(`${INSTAGRAM_GRAPH}/access_token?${exchange.toString()}`);
    if (!longLived.ok) {
      throw new Error(await InstagramChannel.describeError(longLived, 'Failed to exchange for long-lived token'));
    }
    const tokens = this.parseTokenResponse(await longLived.json());
    return { ...tokens, scopes: scopes ?? tokens.scopes };
  }

  /**
   * A long-lived token is refreshed by presenting itself; the refresh slot
   * holds the same token. Meta refreshes a token only once it is a day old.
   */
  async refreshTokens(refreshToken: string): Promise<TokenSet> {
    const params = new URLSearchParams({ grant_type: 'ig_refresh_token', access_token: refreshToken });
    const response = await fetch(`${INSTAGRAM_GRAPH}/refresh_access_token?${params.toString()}`);
    if (!response.ok) {
      throw new Error(await InstagramChannel.describeError(response, 'Failed to refresh token'));
    }
    return this.parseTokenResponse(await response.json());
  }

  private parseTokenResponse(data: any): TokenSet {
    const accessToken: string = data.access_token;
    return {
      accessToken,
      refreshToken: accessToken,
      expiresAt: data.expires_in ? new Date(Date.now() + Number(data.expires_in) * 1000) : undefined,
      scopes: this.parseScopes(data.permissions ?? data.scope),
    };
  }

  private parseScopes(value: unknown): string[] | undefined {
    if (Array.isArray(value)) return value.map(String);
    if (typeof value === 'string') return value.split(/[,\s]+/).filter(Boolean);
    return undefined;
  }

  selectMedia<T extends { type: MediaKind }>(items: T[]): T[] {
    return selectInstagramMedia(items);
  }

  private async me(accessToken: string): Promise<{ user_id?: string; id?: string; username?: string; name?: string; profile_picture_url?: string }> {
    const params = new URLSearchParams({ fields: 'user_id,username,name,profile_picture_url,account_type', access_token: accessToken });
    const response = await fetch(`${this.api('me')}?${params.toString()}`);
    if (!response.ok) {
      throw new Error(await InstagramChannel.describeError(response, 'Failed to fetch Instagram profile'));
    }
    return response.json();
  }

  async getProfile(accessToken: string): Promise<SocialProfile> {
    const data = await this.me(accessToken);
    return {
      // user_id is the professional account id that publishing and Meta's
      // deauthorize callback use; id is scoped to this app.
      accountId: String(data.user_id ?? data.id),
      profileName: data.name || data.username || 'Instagram',
      avatarUrl: data.profile_picture_url ?? undefined,
      username: data.username ?? undefined,
    };
  }

  async publish(text: string, media: PreparedSocialMedia[], tokens: TokenSet, options: PublishOptions = {}): Promise<PublishResult> {
    const accessToken = tokens.accessToken;
    media = this.selectMedia(media);
    if (media.length === 0) {
      throw new Error('Instagram posts need at least one image or video; this post has none.');
    }
    const caption = text.trim();
    if (caption.length > INSTAGRAM_CAPTION_MAX) {
      throw new Error(`Instagram captions take at most ${INSTAGRAM_CAPTION_MAX} characters; this one has ${caption.length}.`);
    }
    const hashtags = caption.match(/#[\p{L}\p{N}_]+/gu)?.length ?? 0;
    if (hashtags > INSTAGRAM_HASHTAGS_MAX) {
      throw new Error(`Instagram captions take at most ${INSTAGRAM_HASHTAGS_MAX} hashtags; this one has ${hashtags}.`);
    }

    const profile = await this.me(accessToken);
    const igId = String(profile.user_id ?? profile.id);

    // Post-level fields go on the container that is published: the single
    // item's own, or the carousel's. Instagram rejects them on carousel items.
    const postFields: Record<string, string> = {};
    if (caption) postFields.caption = caption;
    if (options.aiGenerated) postFields.is_ai_generated = 'true';

    let creationId: string;
    if (media.length === 1) {
      creationId = await this.createContainer(igId, { ...this.mediaFields(media[0], false), ...postFields }, accessToken);
    } else {
      if (media.length > INSTAGRAM_MAX_CAROUSEL_ITEMS) {
        throw new Error(`Instagram carousels take at most ${INSTAGRAM_MAX_CAROUSEL_ITEMS} items (got ${media.length}).`);
      }
      const children: string[] = [];
      for (const item of media) {
        children.push(await this.createContainer(igId, this.mediaFields(item, true), accessToken));
      }
      for (const child of children) await this.waitForContainer(child, accessToken);
      creationId = await this.createContainer(igId, { media_type: 'CAROUSEL', children: children.join(','), ...postFields }, accessToken);
    }
    await this.waitForContainer(creationId, accessToken);

    const params = new URLSearchParams({ creation_id: creationId, access_token: accessToken });
    const published = await sendPublishRequest('Instagram', this.api(`${igId}/media_publish`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    }, (response) => InstagramChannel.describeError(response, 'Failed to publish Instagram post'));
    const id = published?.id;
    if (!id) throw new UncertainPublishError('Instagram', 'no post id in response');
    return { externalId: String(id), externalUrl: await this.fetchPermalink(String(id), accessToken) };
  }

  /** A single video goes out as a reel shown in the feed; in a carousel it is a plain video item. */
  private mediaFields(item: PreparedSocialMedia, carouselItem: boolean): Record<string, string> {
    if (!item.publicUrl) {
      throw new Error('Instagram requires a publicly reachable media URL (publicUrl was missing).');
    }
    const fields: Record<string, string> = item.type === 'video'
      ? { media_type: carouselItem ? 'VIDEO' : 'REELS', video_url: item.publicUrl }
      : { image_url: item.publicUrl };
    if (item.type === 'video' && !carouselItem) fields.share_to_feed = 'true';
    if (item.type !== 'video' && item.altText) fields.alt_text = item.altText.slice(0, 1000);
    if (carouselItem) fields.is_carousel_item = 'true';
    return fields;
  }

  private async createContainer(igId: string, fields: Record<string, string>, accessToken: string): Promise<string> {
    const params = new URLSearchParams({ ...fields, access_token: accessToken });
    const response = await fetch(this.api(`${igId}/media`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });
    if (!response.ok) {
      throw new Error(await InstagramChannel.describeError(response, 'Failed to create Instagram media container'));
    }
    const data = await response.json();
    return String(data.id);
  }

  /**
   * Wait until Meta has fetched and processed a container's file. Images are
   * ready in seconds; a video can take minutes, so the wait grows to Meta's
   * suggested once a minute and gives up after about ten minutes.
   */
  private async waitForContainer(
    containerId: string,
    accessToken: string,
    { delaysMs = [2000, 3000, 5000, 10_000, 20_000, 30_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000] }: { delaysMs?: number[] } = {},
  ): Promise<void> {
    for (const delay of [0, ...delaysMs]) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      const params = new URLSearchParams({ fields: 'status_code,status', access_token: accessToken });
      const response = await fetch(`${this.api(containerId)}?${params.toString()}`);
      if (!response.ok) {
        throw new Error(await InstagramChannel.describeError(response, 'Failed to check Instagram container'));
      }
      const data = await response.json();
      if (data.status_code === 'FINISHED' || data.status_code === 'PUBLISHED') return;
      if (data.status_code === 'ERROR' || data.status_code === 'EXPIRED') {
        throw new Error(`Instagram could not process the media (${data.status_code}${data.status ? `: ${data.status}` : ''}).`);
      }
    }
    throw new Error(`Instagram media container ${containerId} did not finish processing in time.`);
  }

  private async fetchPermalink(mediaId: string, accessToken: string): Promise<string | undefined> {
    try {
      const params = new URLSearchParams({ fields: 'permalink', access_token: accessToken });
      const response = await fetch(`${this.api(mediaId)}?${params.toString()}`);
      if (!response.ok) return undefined;
      const data = await response.json();
      return data.permalink ?? undefined;
    } catch {
      return undefined;
    }
  }
}
