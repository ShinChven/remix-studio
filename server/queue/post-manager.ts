import sharp from 'sharp';
import { PrismaClient } from '@prisma/client';
import { SocialChannelFactory, PreparedSocialMedia, PublishResult, MediaKind } from '../services/social';
import { UncertainPublishError } from '../services/social/publish-request';
import { decrypt, encrypt } from '../utils/crypto';
import {
  DEVIANTART_IMAGE_MAX_BYTES,
  fitImageToBudget,
  fitInstagramImage,
  instagramFrameRatio,
  INSTAGRAM_IMAGE_MAX_BYTES,
  THREADS_IMAGE_MAX_BYTES,
  X_IMAGE_UPLOAD_MAX_BYTES,
} from '../utils/post-image-encoding';
import { instagramImageKey } from '../utils/post-media-cleanup';
import type { LiveEventPublisher } from '../live/user-live-hub';

// Platforms that publish media by handing the provider a public URL it fetches
// server-side (vs. uploading raw bytes). These get presigned URLs instead of
// in-memory buffers.
const URL_BASED_PLATFORMS = new Set(['threads', 'instagram']);
// Presigned-URL lifetime. Generated fresh on each execution attempt so retries
// after expiry still get a valid URL; long enough to cover container processing.
const MEDIA_URL_TTL_SECONDS = 24 * 60 * 60;
// Largest image file each platform is sent; see post-image-encoding.ts.
const IMAGE_BYTE_BUDGETS: Record<string, number> = {
  twitter: X_IMAGE_UPLOAD_MAX_BYTES,
  x: X_IMAGE_UPLOAD_MAX_BYTES,
  threads: THREADS_IMAGE_MAX_BYTES,
  deviantart: DEVIANTART_IMAGE_MAX_BYTES,
  instagram: INSTAGRAM_IMAGE_MAX_BYTES,
};

// A manual send runs its executions itself. Until this passes the queue leaves
// them alone; after it, the queue picks up any the sender never reached.
const MANUAL_SEND_HEAD_START_MS = 5 * 60 * 1000;
// A send still marked as publishing after this was cut off, for example by a
// restart. Longer than the slowest platform takes to process a post's videos.
const STALE_PUBLISHING_MS = 60 * 60 * 1000;
const INTERRUPTED_MESSAGE =
  'Publishing was interrupted, and the post may already be live. Check the account before sending it again.';

/** The post is still going out from an earlier send. */
export class PostAlreadySendingError extends Error {
  constructor() {
    super('This post is already being sent. Wait for it to finish before sending it again.');
    this.name = 'PostAlreadySendingError';
  }
}

/**
 * The stored file to publish for one post media row. An image made by the
 * campaign import pipeline keeps its full-size copy (up to 4096 px) at
 * `sourceUrl` and a 2048 px preview at `processedUrl`: publish the full one.
 * Anything else publishes its processed copy, as before; for media added from
 * an arbitrary source, `sourceUrl` is the untouched original.
 */
export function selectPublishKey(
  media: { sourceUrl: string; processedUrl?: string | null },
  type: PreparedSocialMedia['type'],
): string {
  if (type === 'image' && /\.raw\.jpe?g$/i.test(media.sourceUrl)) return media.sourceUrl;
  return media.processedUrl || media.sourceUrl;
}

/** What kind of media a post media row is, from its stored type or MIME type. */
export function mediaKind(media: { type?: string | null; mimeType?: string | null }): MediaKind {
  if (media.type === 'video' || media.type === 'gif' || media.type === 'image') return media.type;
  const mimeType = media.mimeType || 'image/jpeg';
  if (mimeType.startsWith('video/')) return 'video';
  if (mimeType === 'image/gif') return 'gif';
  return 'image';
}

export class PostManager {
  private fanoutTimer: NodeJS.Timeout | null = null;
  private executionTimer: NodeJS.Timeout | null = null;
  private isFanningOut = false;
  private isExecuting = false;
  // In-process lock to prevent concurrent refresh races for the same account
  private refreshLocks = new Map<string, Promise<string | null>>();

  constructor(
    private prisma: PrismaClient,
    private storage: any,
    private liveEvents?: LiveEventPublisher
  ) {}

  start(intervalMs = 60000) {
    if (!this.fanoutTimer) {
      this.fanoutTimer = setInterval(() => this.fanOutPosts(), intervalMs);
    }
    if (!this.executionTimer) {
      this.executionTimer = setInterval(() => this.processExecutions(), intervalMs / 6); // More frequent for queue
    }
  }

  stop() {
    if (this.fanoutTimer) clearInterval(this.fanoutTimer);
    if (this.executionTimer) clearInterval(this.executionTimer);
    this.fanoutTimer = null;
    this.executionTimer = null;
  }

  /**
   * Fan out a post and immediately execute all resulting executions synchronously.
   * Returns per-account results so callers can report real success/failure.
   */
  async fanOutAndExecute(postId: string): Promise<{ results: Array<{ accountId: string; platform: string; ok: boolean; externalId?: string; error?: string }> }> {
    const { executions } = await this.fanOutPost(postId, 'manual');

    const results: Array<{ accountId: string; platform: string; ok: boolean; externalId?: string; error?: string }> = [];

    let stillSending = false;
    for (const exec of executions) {
      // Run execution and inspect the resulting DB state
      await this.executePost(exec);
      const updated = await this.prisma.postExecution.findUnique({
        where: { id: exec.id },
        include: { socialAccount: true },
      });
      // Waiting for its next try, or being published by another worker.
      const unsettled = updated?.status === 'pending' || updated?.status === 'publishing';
      if (unsettled) stillSending = true;
      results.push({
        accountId: exec.socialAccountId,
        platform: updated?.socialAccount?.platform ?? 'unknown',
        ok: updated?.status === 'posted',
        externalId: updated?.externalId ?? undefined,
        error: updated?.errorMsg
          ?? (unsettled ? 'Not published yet. It will be tried again automatically.' : undefined),
      });
    }

    // The queue finishes the remaining tries and then settles the post.
    if (stillSending) return { results };

    // Set post status based on real execution results
    const anyPosted = results.some((r) => r.ok);
    const allPosted = results.every((r) => r.ok);
    const finalStatus = allPosted ? 'completed' : anyPosted ? 'completed' : 'failed';
    await this.prisma.post.update({
      where: { id: postId },
      data: { status: finalStatus },
    });

    return { results };
  }

  /**
   * Creates one PostExecution per connected account and marks the post
   * 'queued', under a lock on the post so each send is fanned out once.
   *
   * 'scheduled' returns no executions when the post is no longer due or is
   * already going out. 'manual' may send a finished post again, but throws
   * PostAlreadySendingError while an earlier send is unfinished.
   *
   * Also throws on: post not found, inactive campaign, no connected accounts,
   * media not yet ready.
   */
  async fanOutPost(postId: string, trigger: 'manual' | 'scheduled'): Promise<{ executions: any[] }> {
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<any[]>`
        SELECT * FROM "Post" WHERE id = ${postId} FOR UPDATE
      `;
      if (rows.length === 0) {
        throw new Error('Post not found');
      }
      const post = rows[0];

      // The caller read the post before this lock, so check it again.
      if (trigger === 'scheduled') {
        const due = await tx.post.count({
          where: { id: post.id, status: 'scheduled', scheduledAt: { lte: new Date() } },
        });
        if (due === 0) return { executions: [] };
      }
      const unfinished = await tx.postExecution.count({
        where: { postId: post.id, status: { in: ['pending', 'publishing'] } },
      });
      if (unfinished > 0) {
        if (trigger === 'scheduled') return { executions: [] };
        throw new PostAlreadySendingError();
      }

      const media = await tx.postMedia.findMany({ where: { postId: post.id } });
      const notReady = media.filter((m) => m.status !== 'ready');
      if (media.length > 0 && notReady.length > 0) {
        throw new Error('Cannot publish: some media is still processing');
      }

      const campaign = await tx.campaign.findUnique({
        where: { id: post.campaignId },
        include: { socialAccounts: true },
      });

      if (!campaign || campaign.status !== 'active') {
        await tx.post.update({
          where: { id: post.id },
          data: { status: 'failed' },
        });
        throw new Error('Campaign is inactive');
      }

      if (!campaign || campaign.socialAccounts.length === 0) {
        await tx.post.update({
          where: { id: post.id },
          data: { status: 'failed' },
        });
        throw new Error('No social accounts connected to this campaign');
      }

      const executions: any[] = [];
      for (const account of campaign.socialAccounts) {
        const exec = await tx.postExecution.create({
          data: {
            postId: post.id,
            socialAccountId: account.id,
            status: 'pending',
            nextAttemptAt: new Date(Date.now() + (trigger === 'manual' ? MANUAL_SEND_HEAD_START_MS : 0)),
          },
        });
        executions.push(exec);
      }

      // Mark post as 'queued' so the scheduler doesn't re-pick it on the next tick.
      // fanOutAndExecute() will override this to 'completed'/'failed' based on real results.
      // The async queue path leaves it as 'queued' until all PostExecutions settle.
      await tx.post.update({
        where: { id: post.id },
        data: { status: 'queued' },
      });

      return { executions };
    });
  }

  // 3.4 PostManager Fan-out Trigger
  private async fanOutPosts() {
    if (this.isFanningOut) return;
    this.isFanningOut = true;

    try {
      const posts = await this.prisma.$queryRaw<any[]>`
        SELECT * FROM "Post"
        WHERE status = 'scheduled' AND "scheduledAt" <= NOW()
        FOR UPDATE SKIP LOCKED
        LIMIT 100
      `;

      for (const post of posts) {
        try {
          await this.fanOutPost(post.id, 'scheduled');
        } catch (e) {
          console.error(`[PostManager] fanOutPost(${post.id}) failed:`, e);
        }
        // Queued on success, failed otherwise: either way the post moved on.
        this.liveEvents?.publishChange(post.userId, { resource: 'post', action: 'updated', id: post.id, campaignId: post.campaignId });
      }
    } catch (e) {
      console.error('[PostManager] Error in fanOutPosts:', e);
    } finally {
      this.isFanningOut = false;
    }
  }

  // 3.5 PostManager Execution Worker
  private async processExecutions() {
    if (this.isExecuting) return;
    this.isExecuting = true;

    try {
      await this.failInterruptedExecutions();

      const executions = await this.prisma.$queryRaw<any[]>`
        SELECT * FROM "PostExecution"
        WHERE status = 'pending' AND "nextAttemptAt" <= NOW()
        FOR UPDATE SKIP LOCKED
        LIMIT 10
      `;

      for (const exec of executions) {
        if (!await this.executePost(exec)) continue;
        // After each execution, check if all executions for this post are settled
        // and update the parent Post status accordingly (async queue path)
        await this.settlePostStatus(exec.postId);
        await this.publishPostChange(exec.postId);
      }
    } catch (e) {
      console.error('[PostManager] Error in processExecutions:', e);
    } finally {
      this.isExecuting = false;
    }
  }

  /** Settle sends that were cut off. They are not retried: the post may be live. */
  private async failInterruptedExecutions() {
    const stale = await this.prisma.postExecution.findMany({
      where: { status: 'publishing', lastAttemptAt: { lt: new Date(Date.now() - STALE_PUBLISHING_MS) } },
      select: { id: true, postId: true, attempts: true },
      take: 100,
    });
    for (const exec of stale) {
      const { count } = await this.prisma.postExecution.updateMany({
        where: { id: exec.id, status: 'publishing', attempts: exec.attempts },
        data: { status: 'failed', errorMsg: INTERRUPTED_MESSAGE },
      });
      if (count === 0) continue;
      await this.settlePostStatus(exec.postId);
      await this.publishPostChange(exec.postId);
    }
  }

  /** Tell the post owner's open pages that a post's publishing state moved. */
  private async publishPostChange(postId: string) {
    if (!this.liveEvents) return;
    try {
      const post = await this.prisma.post.findUnique({
        where: { id: postId },
        select: { userId: true, campaignId: true },
      });
      if (post) {
        this.liveEvents.publishChange(post.userId, { resource: 'post', action: 'updated', id: postId, campaignId: post.campaignId });
      }
    } catch (e) {
      console.warn(`[PostManager] Failed to publish change for post ${postId}:`, e);
    }
  }

  // Update Post status once all its PostExecutions are no longer pending/publishing
  private async settlePostStatus(postId: string) {
    const post = await this.prisma.post.findUnique({
      where: { id: postId },
      select: { status: true },
    });
    if (post?.status === 'failed') return;

    const executions = await this.prisma.postExecution.findMany({ where: { postId } });
    const allSettled = executions.every((e) => e.status === 'posted' || e.status === 'failed');
    if (!allSettled) return; // still executing

    const anyPosted = executions.some((e) => e.status === 'posted');
    await this.prisma.post.update({
      where: { id: postId },
      data: { status: anyPosted ? 'completed' : 'failed' },
    });
  }

  /**
   * Publishes one pending execution. Claiming it is a single conditional write,
   * so of all the workers holding the same row only one publishes it. Returns
   * false, having done nothing, when another worker has it.
   */
  async executePost(exec: any): Promise<boolean> {
    const claim = { id: exec.id, status: 'publishing', attempts: exec.attempts + 1 };
    const { count } = await this.prisma.postExecution.updateMany({
      where: { id: exec.id, status: 'pending', attempts: exec.attempts },
      data: { status: 'publishing', attempts: claim.attempts, lastAttemptAt: new Date() },
    });
    if (count === 0) return false;

    let published: { externalId?: string; externalUrl?: string };
    try {
      const post = await this.prisma.post.findUnique({
        where: { id: exec.postId },
        include: {
          campaign: { select: { status: true } },
          media: { orderBy: { position: 'asc' } },
        },
      });
      if (!post) throw new Error('Post not found');

      if (post.campaign.status !== 'active') {
        await this.failPostForInactiveCampaign(post.id, exec.id);
        return true;
      }

      const account = await this.prisma.socialAccount.findUnique({ where: { id: exec.socialAccountId } });
      if (!account) throw new Error('Social Account not found');

      if (post.userId !== account.userId) {
        throw new Error('Tenant isolation mismatch: Post and Social Account belong to different users.');
      }

      const channel = SocialChannelFactory.getChannel(account.platform);

      let accessToken = account.accessToken;
      if (accessToken) {
         try {
           accessToken = decrypt(accessToken);
         } catch(e) {} // May not be encrypted in tests yet
      }

      // Proactive refresh: refresh if expired or within 5 minutes of expiry
      const fiveMinutes = 5 * 60 * 1000;
      if (account.expiresAt && account.expiresAt.getTime() - Date.now() < fiveMinutes && account.refreshToken) {
        const refreshed = await this.refreshAccountToken(account, channel);
        if (refreshed) accessToken = refreshed;
      }

      const kept = channel.selectMedia(post.media.map((m) => ({ ...m, type: mediaKind(m) })));
      if (kept.length < post.media.length) {
        console.log(
          `[PostManager] ${account.platform} takes ${kept.length} of ${post.media.length} media items for post ${post.id}; the rest are left out.`,
        );
      }
      // Files made for this send only (Instagram's framed copies), removed once it is over.
      const temporaryKeys: string[] = [];
      let result!: PublishResult;
      try {
        const mediaItems = await this.prepareMedia(kept, account.platform, { campaignId: post.campaignId, postId: post.id }, temporaryKeys);
        const publishOptions = { aiGenerated: post.aiGenerated, tags: post.tags };

        try {
          result = await channel.publish(post.textContent || '', mediaItems, { accessToken }, publishOptions);
        } catch (publishErr: any) {
          // Reactive refresh: if auth failed, refresh token and retry once
          const isAuthError = !(publishErr instanceof UncertainPublishError) && publishErr.message && (
            publishErr.message.includes('401') ||
            publishErr.message.includes('403') ||
            publishErr.message.includes('Unauthorized') ||
            publishErr.message.includes('Forbidden')
          );
          if (isAuthError && account.refreshToken) {
            console.log(`[PostManager] Auth error on publish, attempting reactive token refresh for account ${account.id}`);
            const refreshed = await this.refreshAccountToken(account, channel, true);
            if (refreshed) {
              accessToken = refreshed;
              result = await channel.publish(post.textContent || '', mediaItems, { accessToken }, publishOptions);
            } else {
              throw publishErr;
            }
          } else {
            throw publishErr;
          }
        }
      } finally {
        await Promise.all(temporaryKeys.map((key) => this.storage.delete(key).catch(() => {})));
      }

      const externalId = result.externalId;
      // Prefer the canonical URL returned by the channel. Fall back to a
      // platform-specific guess only for providers without a reliable permalink.
      let externalUrl: string | undefined = result.externalUrl;
      if (!externalUrl && externalId) {
        const platform = account.platform.toLowerCase();
        if (platform === 'twitter' || platform === 'x') {
          externalUrl = `https://x.com/i/web/status/${externalId}`;
        } else if (platform === 'linkedin') {
          externalUrl = `https://www.linkedin.com/feed/update/${externalId}`;
        }
      }

      published = { externalId, externalUrl };
    } catch (e: any) {
      // 3.6 Retry & Backoff Strategy
      console.error(`[PostManager] Error executing post ${exec.id}:`, e);

      const maxRetries = 3;
      if (exec.attempts < maxRetries && !(e instanceof UncertainPublishError)) {
        const backoffMs = [1000, 2500, 5000][exec.attempts] || 5000;
        await this.prisma.postExecution.updateMany({
          where: claim,
          data: {
            status: 'pending',
            nextAttemptAt: new Date(Date.now() + backoffMs)
          }
        });
      } else {
        await this.prisma.postExecution.updateMany({
          where: claim,
          data: {
            status: 'failed',
            errorMsg: e.message
          }
        });
      }
      return true;
    }

    // Outside the block above: the post is live, so a failure to save that
    // must never put it back in the queue.
    await this.recordPublished(exec.id, published);
    return true;
  }

  private async recordPublished(executionId: string, published: { externalId?: string; externalUrl?: string }) {
    for (const delayMs of [500, 2000, 5000, null]) {
      try {
        await this.prisma.postExecution.update({
          where: { id: executionId },
          data: { status: 'posted', ...published, errorMsg: null, publishedAt: new Date() },
        });
        return;
      } catch (e) {
        console.error(`[PostManager] Execution ${executionId} was published as ${published.externalId} but could not be saved:`, e);
        if (delayMs !== null) await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  /**
   * Build provider-neutral media payloads. URL-based platforms (e.g. Threads)
   * get presigned public URLs and skip the cost of reading bytes into memory;
   * buffer-based platforms (e.g. X) get the raw buffer. Presigned URLs are
   * minted per attempt so retries after expiry remain valid.
   *
   * Images go out as the post's full-size stored image, not the 2048 px
   * preview, and never over the platform's size budget: one that would be is
   * re-encoded for this send only, and the stored file is left as it is.
   */
  private async prepareMedia(
    media: any[],
    platform: string,
    post?: { campaignId: string; postId: string },
    temporaryKeys: string[] = [],
  ): Promise<PreparedSocialMedia[]> {
    const normalizedPlatform = platform.toLowerCase();
    if (normalizedPlatform === 'instagram' && post) return this.prepareInstagramMedia(media, post, temporaryKeys);
    const useUrls = URL_BASED_PLATFORMS.has(normalizedPlatform);
    const imageBudget = IMAGE_BYTE_BUDGETS[normalizedPlatform];
    return Promise.all(
      media.map(async (m) => {
        const mimeType = m.mimeType || 'image/jpeg';
        const type = mediaKind(m);

        let key = selectPublishKey(m, type);
        if (useUrls) {
          // The platform fetches the file itself, so it cannot be shrunk on the
          // way out: fall back to the preview copy if the full one is too big.
          if (type === 'image' && imageBudget && key !== (m.processedUrl || m.sourceUrl)) {
            const size = await this.storage.getSize(key);
            if (!size || size > imageBudget) key = m.processedUrl || m.sourceUrl;
          }
          const prepared: PreparedSocialMedia = { type, mimeType, storageKey: key };
          prepared.publicUrl = await this.storage.getPresignedUrl(key, MEDIA_URL_TTL_SECONDS);
          return prepared;
        }

        let buffer: Buffer = await this.storage.read(key);
        let sentMimeType = mimeType;
        if (type === 'image' && imageBudget) {
          const fit = await fitImageToBudget(buffer, mimeType, imageBudget);
          buffer = fit.buffer;
          sentMimeType = fit.mimeType;
          console.log(
            `[PostManager] ${normalizedPlatform} image ${m.id ?? key}: ${fit.originalBytes} bytes` +
            (fit.reencoded
              ? ` -> ${fit.finalBytes} bytes (re-encoded at q${fit.step?.quality} ${fit.step?.chromaSubsampling}` +
                `${fit.step?.maxDimension ? `, max ${fit.step.maxDimension}px` : ''}; budget ${imageBudget})`
              : `, sent unchanged (budget ${imageBudget})`),
          );
        }
        return { type, mimeType: sentMimeType, storageKey: key, buffer };
      })
    );
  }

  /**
   * Instagram fetches each file from a URL and takes only JPEGs in a 4:5 to
   * 1.91:1 frame, cropping every carousel image to the first one's shape. Each
   * image is framed for this send (see fitInstagramImage), all to the first
   * image's frame, and stored next to the post's media until the send is over.
   * Videos go as they are.
   */
  private async prepareInstagramMedia(
    media: any[],
    post: { campaignId: string; postId: string },
    temporaryKeys: string[],
  ): Promise<PreparedSocialMedia[]> {
    let frameRatio: number | undefined;
    const prepared: PreparedSocialMedia[] = [];
    for (const m of media) {
      const type = mediaKind(m);
      const key = selectPublishKey(m, type);
      if (type === 'video') {
        prepared.push({
          type,
          mimeType: m.mimeType || 'video/mp4',
          storageKey: key,
          publicUrl: await this.storage.getPresignedUrl(key, MEDIA_URL_TTL_SECONDS),
        });
        continue;
      }
      const source = await this.storage.read(key);
      if (frameRatio === undefined) {
        const meta = await sharp(source).metadata();
        const width = meta.autoOrient?.width || meta.width || 1;
        const height = meta.autoOrient?.height || meta.height || 1;
        frameRatio = instagramFrameRatio(width, height);
      }
      const fitted = await fitInstagramImage(source, frameRatio);
      const framedKey = instagramImageKey(post.campaignId, post.postId, m.id);
      temporaryKeys.push(framedKey);
      await this.storage.save(framedKey, fitted.buffer, 'image/jpeg');
      console.log(
        `[PostManager] instagram image ${m.id}: ${fitted.width}x${fitted.height}, ${fitted.buffer.length} bytes` +
        (fitted.padded ? ', padded into the frame' : ''),
      );
      prepared.push({
        type: 'image',
        mimeType: 'image/jpeg',
        storageKey: framedKey,
        publicUrl: await this.storage.getPresignedUrl(framedKey, MEDIA_URL_TTL_SECONDS),
        ...(m.altText ? { altText: m.altText } : {}),
      });
    }
    return prepared;
  }

  /** Other executions already publishing are left to report their own result. */
  private async failPostForInactiveCampaign(postId: string, claimedExecutionId: string) {
    await this.prisma.$transaction(async (tx) => {
      await tx.post.update({
        where: { id: postId },
        data: { status: 'failed' },
      });
      await tx.postExecution.updateMany({
        where: {
          postId,
          OR: [{ status: 'pending' }, { id: claimedExecutionId, status: 'publishing' }],
        },
        data: {
          status: 'failed',
          errorMsg: 'Campaign is inactive',
        },
      });
    });
  }

  /**
   * Refresh an account's access token. Uses an in-process lock to prevent
   * concurrent refresh races (thundering herd protection, matching pilot-banana).
   * Preserves the old refresh token if X doesn't return a new one.
   */
  private async refreshAccountToken(account: any, channel: any, force = false): Promise<string | null> {
    // If a refresh is already in flight for this account, wait for it
    const existing = this.refreshLocks.get(account.id);
    if (existing) {
      console.log(`[PostManager] Refresh already in flight for account ${account.id}, waiting...`);
      return existing;
    }

    const refreshPromise = (async (): Promise<string | null> => {
      try {
        let rt = account.refreshToken;
        if (!rt) return null;
        try { rt = decrypt(rt); } catch(e) {}

        const tokens = await channel.refreshTokens(rt);

        const encryptedAccessToken = encrypt(tokens.accessToken);
        // Preserve old refresh token if X didn't return a new one (pilot-banana pattern)
        const newRt = tokens.refreshToken ?? rt;
        const encryptedRefreshToken = encrypt(newRt);

        await this.prisma.socialAccount.update({
          where: { id: account.id },
          data: {
            accessToken: encryptedAccessToken,
            refreshToken: encryptedRefreshToken,
            expiresAt: tokens.expiresAt,
          },
        });

        console.log(`[PostManager] Token refreshed successfully for account ${account.id}`);
        return tokens.accessToken;
      } catch (err: any) {
        console.error(`[PostManager] Token refresh failed for account ${account.id}:`, err.message);
        return null;
      } finally {
        this.refreshLocks.delete(account.id);
      }
    })();

    this.refreshLocks.set(account.id, refreshPromise);
    return refreshPromise;
  }
}
