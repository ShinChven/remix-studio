import { TwitterChannel } from './twitter-channel';
import { ThreadsChannel } from './threads-channel';
import { DeviantArtChannel } from './deviantart-channel';
import { InstagramChannel } from './instagram-channel';

export interface TokenSet {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: Date;
  /** OAuth scopes granted by the provider, when reported. */
  scopes?: string[];
}

/** Normalized social profile, provider-neutral. */
export interface SocialProfile {
  accountId: string;
  profileName: string;
  avatarUrl?: string;
  username?: string;
}

/**
 * Provider-neutral media payload passed to publish().
 *
 * Some providers (X) consume the raw `buffer`; others (Threads) require a
 * publicly reachable `publicUrl` that the platform will fetch server-side.
 * `PostManager` populates whichever fields a given channel needs.
 */
export interface PreparedSocialMedia {
  type: 'image' | 'video' | 'gif';
  mimeType: string;
  buffer?: Buffer;
  publicUrl?: string;
  storageKey?: string;
  altText?: string;
}

/**
 * A post keeps any number of media items. Each channel keeps the ones its
 * platform accepts in one post, in post order, and drops the rest before any
 * file is read or uploaded.
 */
export type MediaKind = PreparedSocialMedia['type'];

/** X: up to 20 photos, or a single GIF, or a single video. */
export const X_MAX_PHOTOS = 20;
/** Threads: a carousel holds up to 20 images and videos. */
export const THREADS_MAX_CAROUSEL_ITEMS = 20;

export function selectXMedia<T extends { type: MediaKind }>(items: T[]): T[] {
  if (items.length === 0) return [];
  // A post that leads with a video or GIF goes out as that one item.
  if (items[0].type !== 'image') return [items[0]];
  return items.filter((item) => item.type === 'image').slice(0, X_MAX_PHOTOS);
}

export function selectThreadsMedia<T extends { type: MediaKind }>(items: T[]): T[] {
  return items.slice(0, THREADS_MAX_CAROUSEL_ITEMS);
}

/** Instagram: a carousel holds up to 20 images and videos. */
export const INSTAGRAM_MAX_CAROUSEL_ITEMS = 20;

export function selectInstagramMedia<T extends { type: MediaKind }>(items: T[]): T[] {
  return items.slice(0, INSTAGRAM_MAX_CAROUSEL_ITEMS);
}

/** DeviantArt: a deviation is one image (a GIF counts); videos are left out. */
export function selectDeviantArtMedia<T extends { type: MediaKind }>(items: T[]): T[] {
  const first = items.find((item) => item.type === 'image' || item.type === 'gif');
  return first ? [first] : [];
}

/** Post-level settings a channel applies when it publishes. */
export interface PublishOptions {
  /**
   * Disclose the post as AI-generated where the platform has a label for it:
   * X `made_with_ai`, Threads `is_made_with_ai`, Instagram and DeviantArt
   * `is_ai_generated`.
   */
  aiGenerated?: boolean;
  /**
   * The post's tags, without "#". Sent where the platform has a tag field:
   * DeviantArt's tags (ahead of the text's hashtags) and the Threads topic
   * (first tag only). X and Instagram have none, so they leave them out.
   */
  tags?: string[];
}

/** Structured result of a publish, provider-neutral. */
export interface PublishResult {
  externalId: string;
  externalUrl?: string;
}

export interface ISocialChannel {
  platformName: string;
  getAuthUrl(state: string, codeChallenge: string): string;
  exchangeCode(code: string, codeVerifier: string): Promise<TokenSet>;
  refreshTokens(refreshToken: string): Promise<TokenSet>;
  /** Look up the connected account's profile from an access token. */
  getProfile(accessToken: string): Promise<SocialProfile>;
  /** The media this platform takes from a post, in order; the rest are dropped. */
  selectMedia<T extends { type: MediaKind }>(items: T[]): T[];
  publish(text: string, media: PreparedSocialMedia[], tokens: TokenSet, options?: PublishOptions): Promise<PublishResult>;
}

export class SocialChannelFactory {
  static getChannel(platform: string): ISocialChannel {
    switch (platform) {
      case 'twitter':
        // Validation logic for X
        if (!process.env.X_CLIENT_ID || !process.env.X_CLIENT_SECRET) {
          throw new Error('X_CLIENT_ID and X_CLIENT_SECRET must be configured to use the X channel.');
        }
        return new TwitterChannel();
      case 'threads':
        if (!process.env.THREADS_APP_ID || !process.env.THREADS_APP_SECRET) {
          throw new Error('THREADS_APP_ID and THREADS_APP_SECRET must be configured to use the Threads channel.');
        }
        return new ThreadsChannel();
      case 'instagram':
        if (!process.env.INSTAGRAM_APP_ID || !process.env.INSTAGRAM_APP_SECRET) {
          throw new Error('INSTAGRAM_APP_ID and INSTAGRAM_APP_SECRET must be configured to use the Instagram channel.');
        }
        return new InstagramChannel();
      case 'deviantart':
        if (!process.env.DEVIANTART_CLIENT_ID || !process.env.DEVIANTART_CLIENT_SECRET) {
          throw new Error('DEVIANTART_CLIENT_ID and DEVIANTART_CLIENT_SECRET must be configured to use the DeviantArt channel.');
        }
        return new DeviantArtChannel();
      default:
        throw new Error(`Unsupported social platform: ${platform}`);
    }
  }
}
