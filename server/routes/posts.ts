import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { authMiddleware, JwtPayload } from '../auth/auth';
import { PostAlreadySendingError, PostManager } from '../queue/post-manager';
import { ProviderRepository } from '../db/provider-repository';
import { resolveChatProvider } from '../assistant/chat-provider-factory';
import { S3Storage } from '../storage/s3-storage';
import { IRepository } from '../db/repository';
import { UserRepository } from '../auth/user-repository';
import { collectPostMediaStorageKeys, deleteStorageKeys } from '../utils/post-media-cleanup';
import { normalizePostTags, postTagsInput } from '../utils/post-tags';
import { assertOwnFiles, ForeignFileError } from '../utils/storage-ownership';
import type { LiveEventPublisher } from '../live/user-live-hub';
import { getProviderRecordModels } from '../../src/types';
import {
  bufferFromDataUrl,
  createCampaignMediaService,
  StorageLimitError,
  stripToStorageKey,
} from '../services/campaign-media';
import {
  CampaignPostBatchQueue,
  serializeCampaignPostBatch,
  type CampaignPostBatchJob,
} from '../services/campaign-post-batch';
import {
  DEFAULT_POST_WATERMARK_SETTING,
  normalizePostWatermarkPayload,
  postWatermarkSettingSchema,
  serializePostWatermarkSetting,
} from '../utils/watermark';

const CAMPAIGN_MEDIA_UPLOAD_LIMIT_BYTES = 500 * 1024 * 1024;
const POST_AI_CONTEXT_IMAGE_MAX_DIMENSION = 1024;
const POST_AI_CONTEXT_IMAGE_QUALITY = 82;

type BatchGenerateTextStatus = 'queued' | 'running' | 'completed' | 'failed';

type BatchGenerateTextItem = {
  postId: string;
  status: BatchGenerateTextStatus;
  ok: boolean;
  text?: string;
  error?: string;
};

type BatchGenerateTextTask = {
  id: string;
  userId: string;
  postIds: string[];
  promptText: string;
  includeImages: boolean;
  providerId: string;
  modelId: string;
  status: BatchGenerateTextStatus;
  total: number;
  completed: number;
  results: BatchGenerateTextItem[];
  error?: string;
  createdAt: number;
  updatedAt: number;
};

async function presignStorageValue(storage: S3Storage, value?: string | null): Promise<string | null | undefined> {
  if (!value) return value;
  if (/^https?:\/\//i.test(value) || value.startsWith('/') || value.startsWith('data:')) return value;
  try {
    return await storage.getPresignedUrl(value);
  } catch {
    return value;
  }
}

async function signPostMediaUrls(storage: S3Storage, post: any) {
  if (!post?.media) return post;
  return {
    ...post,
    media: await Promise.all(post.media.map(async (media: any) => ({
      ...media,
      size: media.size == null ? media.size : Number(media.size),
      sourceUrl: await presignStorageValue(storage, media.sourceUrl),
      processedUrl: await presignStorageValue(storage, media.processedUrl),
      thumbnailUrl: await presignStorageValue(storage, media.thumbnailUrl),
    }))),
  };
}

function cleanGeneratedPostText(value: string): string {
  return value
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/gi, '')
    .replace(/<\/?think>/gi, '')
    .trim();
}




async function imageValueToModelDataUri(storage: S3Storage, value: string | null | undefined, bucket: string): Promise<string | null> {
  if (!value) return null;
  let buffer: Buffer;

  if (value.startsWith('data:image/')) {
    const parsed = bufferFromDataUrl(value, 'image');
    if (!parsed) return null;
    buffer = parsed;
  } else {
    if (/^https?:\/\//i.test(value)) return null;

    const key = stripToStorageKey(value, bucket);
    if (!key || key.startsWith('data:') || /^https?:\/\//i.test(key)) return null;

    buffer = await storage.read(key);
  }

  const resized = await sharp(buffer)
    .rotate()
    .resize(POST_AI_CONTEXT_IMAGE_MAX_DIMENSION, POST_AI_CONTEXT_IMAGE_MAX_DIMENSION, {
      fit: 'inside',
      withoutEnlargement: true,
    })
    .jpeg({ quality: POST_AI_CONTEXT_IMAGE_QUALITY })
    .toBuffer();

  return `data:image/jpeg;base64,${resized.toString('base64')}`;
}

export function createPostsRouter(
  prisma: PrismaClient,
  postManager: PostManager,
  providerRepository: ProviderRepository,
  storage: S3Storage,
  exportStorage: S3Storage,
  repository: IRepository,
  userRepository: UserRepository,
  liveEvents?: LiveEventPublisher,
  /** Shared with the MCP tools; created here when not given. */
  campaignPostBatches?: CampaignPostBatchQueue,
) {
  const postsRouter = new Hono<{ Variables: { user: JwtPayload } }>();

  /** Tell the user's open pages that posts changed. */
  const publishPostChange = (
    userId: string,
    change: { action?: 'created' | 'updated' | 'deleted'; id?: string; campaignId?: string } = {},
  ) => {
    liveEvents?.publishChange(userId, { resource: 'post', action: 'updated', ...change });
  };
  const batchGenerateTextTasks = new Map<string, BatchGenerateTextTask>();
  const pendingBatchGenerateTextTaskIds: string[] = [];
  let activeBatchGenerateTextTasks = 0;
  const maxActiveBatchGenerateTextTasks = 2;
  const maxBatchGenerateTextItemConcurrency = 3;
  const batchGenerateTextRetentionMs = 30 * 60 * 1000;


  const ensurePostWatermarkSetting = async (userId: string) => {
    const setting = await prisma.postWatermarkSetting.upsert({
      where: { userId },
      update: {},
      create: { userId, ...DEFAULT_POST_WATERMARK_SETTING },
    });
    return serializePostWatermarkSetting(setting);
  };

  const campaignMedia = createCampaignMediaService({
    prisma,
    storage,
    exportStorage,
    repository,
    userRepository,
  });
  const { findPostWatermarkSetting, createImportMediaPost, createUploadMediaPost, resolveImportSources } = campaignMedia;
  const postBatches = campaignPostBatches ?? new CampaignPostBatchQueue({
    campaignMedia,
    onPostCreated: (userId, campaignId, postId) => publishPostChange(userId, { action: 'created', id: postId, campaignId }),
  });

  const cleanupBatchGenerateTextTasks = () => {
    const now = Date.now();
    for (const [id, task] of batchGenerateTextTasks) {
      if ((task.status === 'completed' || task.status === 'failed') && now - task.updatedAt > batchGenerateTextRetentionMs) {
        batchGenerateTextTasks.delete(id);
      }
    }
  };

  const serializeBatchGenerateTextTask = (task: BatchGenerateTextTask) => ({
    batchId: task.id,
    status: task.status,
    total: task.total,
    completed: task.completed,
    results: task.results,
    error: task.error,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  });

  const processBatchGenerateTextTask = async (task: BatchGenerateTextTask) => {
    task.status = 'running';
    task.updatedAt = Date.now();

    try {
      const { provider } = await resolveChatProvider(providerRepository, task.userId, task.providerId);
      const providerRecord = await providerRepository.getProvider(task.userId, task.providerId);
      // Older clients sent the local ModelConfig id rather than the model id
      // understood by the upstream provider. Accept both so queued/restored
      // selections do not turn into opaque upstream "model not found" errors.
      const configuredModel = (providerRecord ? getProviderRecordModels(providerRecord) : [])
        .filter((m) => m.category === 'text')
        .find((model) => model.id === task.modelId || model.modelId === task.modelId);
      const providerModelId = configuredModel?.modelId || task.modelId;
      const pendingPostIds = [...task.postIds];

      const runOne = async (postId: string) => {
        const result = task.results.find((item) => item.postId === postId);
        if (!result) return;

        result.status = 'running';
        task.updatedAt = Date.now();

        try {
          const post = await prisma.post.findFirst({
            where: { id: postId, userId: task.userId },
            include: { media: { orderBy: { position: 'asc' } } },
          });
          if (!post) {
            result.status = 'failed';
            result.error = 'Not found';
            console.error('[Campaign batch text generation] Post not found', {
              batchId: task.id,
              postId,
              providerId: task.providerId,
              modelId: providerModelId,
            });
            return;
          }

          const userMessage: any = {
            role: 'user',
            content: task.promptText,
          };

          if (task.includeImages) {
            const firstImage = post.media.find(
              (m) => m.type === 'image' && (m.thumbnailUrl || m.processedUrl || m.sourceUrl),
            );
            if (firstImage) {
              const dataUri = await imageValueToModelDataUri(
                storage,
                firstImage.processedUrl || firstImage.sourceUrl || firstImage.thumbnailUrl,
                storage.getBucketName(),
              );
              if (dataUri) userMessage.images = [dataUri];
            }
          }

          const response = await provider.chat({
            modelId: providerModelId,
            modelVariant: configuredModel?.modelVariant,
            messages: [
              { role: 'system', content: 'You write short social media posts for an automated generation job. Reply with only the final post text. Do not include reasoning, analysis, <think> tags, quotes, prefaces, markdown, or explanations.' },
              userMessage,
            ],
            tools: [],
            temperature: 0.8,
            includeThoughts: false,
          });

          const text = cleanGeneratedPostText(response.text || '');
          if (!text) {
            result.status = 'failed';
            result.error = 'Empty response';
            console.error('[Campaign batch text generation] Empty model response', {
              batchId: task.id,
              postId,
              providerId: task.providerId,
              modelId: providerModelId,
            });
            return;
          }

          await prisma.post.update({
            where: { id: post.id },
            data: { textContent: text },
          });
          publishPostChange(task.userId, { id: post.id, campaignId: post.campaignId });
          result.status = 'completed';
          result.ok = true;
          result.text = text;
        } catch (err: any) {
          result.status = 'failed';
          result.error = err?.message || 'Generation failed';
          console.error('[Campaign batch text generation] Post generation failed', {
            batchId: task.id,
            postId,
            providerId: task.providerId,
            modelId: providerModelId,
            error: result.error,
          }, err);
        } finally {
          task.completed = task.results.filter((item) => item.status === 'completed' || item.status === 'failed').length;
          task.updatedAt = Date.now();
        }
      };

      const worker = async () => {
        while (pendingPostIds.length > 0) {
          const next = pendingPostIds.shift();
          if (!next) break;
          await runOne(next);
        }
      };

      const workerCount = Math.min(maxBatchGenerateTextItemConcurrency, pendingPostIds.length);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));

      const failedResults = task.results.filter((result) => !result.ok);
      task.status = failedResults.length === task.total ? 'failed' : 'completed';
      task.error = failedResults[0]?.error;
      task.completed = task.total;
      task.updatedAt = Date.now();
    } catch (error: any) {
      task.status = 'failed';
      task.error = error?.message || 'Failed to batch-generate text';
      console.error('[Campaign batch text generation] Batch failed', {
        batchId: task.id,
        providerId: task.providerId,
        modelId: task.modelId,
        error: task.error,
      }, error);
      task.results = task.results.map((result) => (
        result.status === 'queued' || result.status === 'running'
          ? { ...result, status: 'failed', ok: false, error: task.error }
          : result
      ));
      task.completed = task.total;
      task.updatedAt = Date.now();
    } finally {
      activeBatchGenerateTextTasks = Math.max(0, activeBatchGenerateTextTasks - 1);
      cleanupBatchGenerateTextTasks();
      void startNextBatchGenerateTextTask();
    }
  };

  const startNextBatchGenerateTextTask = async () => {
    while (activeBatchGenerateTextTasks < maxActiveBatchGenerateTextTasks && pendingBatchGenerateTextTaskIds.length > 0) {
      const nextId = pendingBatchGenerateTextTaskIds.shift();
      if (!nextId) return;
      const task = batchGenerateTextTasks.get(nextId);
      if (!task || task.status !== 'queued') continue;
      activeBatchGenerateTextTasks++;
      void processBatchGenerateTextTask(task);
    }
  };

  const createPostSchema = z.object({
    campaignId: z.string().min(1),
    textContent: z.string().optional(),
    aiGenerated: z.boolean().optional(),
    tags: postTagsInput.optional(),
    scheduledAt: z.string().optional().nullable(),
    status: z.string().optional().default('draft'),
  });

  const buildCampaignPostWhere = (userId: string, campaignId: string, q?: string | null, status?: string | null) => ({
    userId,
    campaignId,
    ...(status && status !== 'all' ? { status } : {}),
    ...(q?.trim() ? { textContent: { contains: q.trim(), mode: 'insensitive' as const } } : {}),
  });

  const campaignPostOrderBy = (sort = 'scheduled_desc') => {
    if (sort === 'scheduled_asc') return [{ scheduledAt: 'asc' as const }, { createdAt: 'desc' as const }];
    if (sort === 'created_asc') return [{ createdAt: 'asc' as const }];
    if (sort === 'created_desc') return [{ createdAt: 'desc' as const }];
    return [{ scheduledAt: 'desc' as const }, { createdAt: 'desc' as const }];
  };

  postsRouter.get('/api/campaigns/:campaignId/posts', authMiddleware, async (c) => {
    const user = c.get('user') as JwtPayload;
    const campaignId = c.req.param('campaignId');
    const page = Math.max(1, Number(c.req.query('page') || 1));
    const pageSize = Math.max(1, Math.min(1000, Number(c.req.query('pageSize') || 50)));
    const skip = (page - 1) * pageSize;
    const q = c.req.query('q');
    const status = c.req.query('status');
    const sort = c.req.query('sort') || 'scheduled_desc';

    try {
      const campaign = await prisma.campaign.findFirst({
        where: { id: campaignId, userId: user.userId },
        select: { id: true },
      });
      if (!campaign) return c.json({ error: 'Campaign not found' }, 404);

      const where = buildCampaignPostWhere(user.userId, campaignId, q, status);
      const countWhere = buildCampaignPostWhere(user.userId, campaignId, null, null);
      const [total, posts, statusTotals, mediaTotals, scheduledRange] = await Promise.all([
        prisma.post.count({ where }),
        prisma.post.findMany({
          where,
          include: {
            media: { orderBy: { position: 'asc' } },
            executions: { include: { socialAccount: true } },
          },
          orderBy: campaignPostOrderBy(sort),
          skip,
          take: pageSize,
        }),
        prisma.post.groupBy({
          by: ['status'],
          where: countWhere,
          _count: { id: true },
        }),
        prisma.postMedia.aggregate({
          where: {
            post: {
              campaignId,
              userId: user.userId,
            },
          },
          _count: { id: true },
          _sum: { size: true },
        }),
        prisma.post.aggregate({
          where: {
            campaignId,
            userId: user.userId,
            scheduledAt: { not: null },
          },
          _min: { scheduledAt: true },
          _max: { scheduledAt: true },
        }),
      ]);
      const statusCounts = statusTotals.reduce<Record<string, number>>((acc, item) => {
        acc[item.status] = item._count.id;
        acc.all += item._count.id;
        return acc;
      }, { all: 0, draft: 0, scheduled: 0, queued: 0, completed: 0, failed: 0 });

      return c.json({
        items: await Promise.all(posts.map((post) => signPostMediaUrls(storage, post))),
        total,
        page,
        pageSize,
        totalPages: Math.ceil(total / pageSize),
        statusCounts,
        summary: {
          mediaSize: Number(mediaTotals._sum.size || 0),
          mediaCount: mediaTotals._count.id,
          scheduledStart: scheduledRange._min.scheduledAt?.toISOString() || null,
          scheduledEnd: scheduledRange._max.scheduledAt?.toISOString() || null,
        },
      });
    } catch (error) {
      console.error('Failed to fetch campaign posts:', error);
      return c.json({ error: 'Failed to fetch campaign posts' }, 500);
    }
  });

  postsRouter.get('/api/campaigns/:campaignId/posts/ids', authMiddleware, async (c) => {
    const user = c.get('user') as JwtPayload;
    const campaignId = c.req.param('campaignId');
    const q = c.req.query('q');
    const status = c.req.query('status');
    const sort = c.req.query('sort') || 'scheduled_desc';

    try {
      const campaign = await prisma.campaign.findFirst({
        where: { id: campaignId, userId: user.userId },
        select: { id: true },
      });
      if (!campaign) return c.json({ error: 'Campaign not found' }, 404);

      const where = buildCampaignPostWhere(user.userId, campaignId, q, status);
      const posts = await prisma.post.findMany({
        where,
        select: { id: true },
        orderBy: campaignPostOrderBy(sort),
      });

      return c.json({ ids: posts.map((post) => post.id), total: posts.length });
    } catch (error) {
      console.error('Failed to fetch campaign post ids:', error);
      return c.json({ error: 'Failed to fetch campaign post ids' }, 500);
    }
  });

  postsRouter.post('/api/posts', authMiddleware, async (c) => {
    const user = c.get('user') as JwtPayload;
    try {
      const body = await c.req.json();
      const data = createPostSchema.parse(body);

      // Verify campaign belongs to user
      const campaign = await prisma.campaign.findFirst({
        where: { id: data.campaignId, userId: user.userId },
      });
      if (!campaign) {
        return c.json({ error: 'Campaign not found' }, 404);
      }

      const post = await prisma.post.create({
        data: {
          userId: user.userId,
          campaignId: data.campaignId,
          textContent: data.textContent,
          ...(data.aiGenerated !== undefined && { aiGenerated: data.aiGenerated }),
          ...(data.tags !== undefined && { tags: normalizePostTags(data.tags) }),
          scheduledAt: data.scheduledAt ? new Date(data.scheduledAt) : null,
          status: data.status,
        },
      });
      publishPostChange(user.userId, { action: 'created', id: post.id, campaignId: post.campaignId });
      return c.json(await signPostMediaUrls(storage, post));
    } catch (error) {
      console.error('Failed to create post:', error);
      return c.json({ error: 'Failed to create post' }, 400);
    }
  });

  const importSourceSchema = z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('library'),
      libraryId: z.string().min(1),
      itemId: z.string().min(1),
    }),
    z.object({
      kind: z.literal('album'),
      projectId: z.string().min(1),
      itemId: z.string().min(1),
    }),
  ]);

  const importMediaPostsSchema = z.object({
    sources: z.array(importSourceSchema).min(1).max(100),
    watermarkSettings: postWatermarkSettingSchema.optional(),
  });

  postsRouter.post('/api/campaigns/:campaignId/posts/import-media', authMiddleware, async (c) => {
    const user = c.get('user') as JwtPayload;
    const campaignId = c.req.param('campaignId');

    try {
      const body = await c.req.json();
      const data = importMediaPostsSchema.parse(body);

      const campaign = await prisma.campaign.findFirst({
        where: { id: campaignId, userId: user.userId },
        select: { id: true },
      });
      if (!campaign) return c.json({ error: 'Campaign not found' }, 404);

      const safeCampaignId = campaignId.replace(/[^a-zA-Z0-9-_]/g, '_');
      const watermarkSetting = data.watermarkSettings
        ? normalizePostWatermarkPayload(data.watermarkSettings)
        : await findPostWatermarkSetting(user.userId);
      const sources = await resolveImportSources(user.userId, data.sources);
      const created: Array<{ postId: string; mediaId: string }> = [];

      try {
        for (const item of sources) {
          try {
            created.push(await createImportMediaPost(user.userId, campaignId, safeCampaignId, item, watermarkSetting));
          } catch (error: any) {
            if (error instanceof StorageLimitError) return c.json({ error: error.message }, 403);
            throw error;
          }
        }
      } finally {
        if (created.length > 0) publishPostChange(user.userId, { action: 'created', campaignId });
      }

      return c.json({ created, count: created.length });
    } catch (error: any) {
      if (error instanceof ForeignFileError) return c.json({ error: error.message, code: error.code }, error.status);
      console.error('Failed to import campaign media posts:', error);
      return c.json({ error: error?.message || 'Failed to import media posts' }, 400);
    }
  });

  const uploadMediaPostsSchema = z.object({
    files: z.array(z.object({
      base64: z.string().min(1),
      name: z.string().optional(),
    })).min(1).max(100),
    watermarkSettings: postWatermarkSettingSchema.optional(),
  });

  postsRouter.post(
    '/api/campaigns/:campaignId/posts/upload-media',
    authMiddleware,
    bodyLimit({
      maxSize: CAMPAIGN_MEDIA_UPLOAD_LIMIT_BYTES,
      onError: (c) => c.json({ error: 'Upload too large (max 500MB per batch)' }, 413),
    }),
    async (c) => {
      const user = c.get('user') as JwtPayload;
      const campaignId = c.req.param('campaignId');

      try {
        const body = await c.req.json();
        const data = uploadMediaPostsSchema.parse(body);

        const campaign = await prisma.campaign.findFirst({
          where: { id: campaignId, userId: user.userId },
          select: { id: true },
        });
        if (!campaign) return c.json({ error: 'Campaign not found' }, 404);

        const watermarkSetting = data.watermarkSettings
          ? normalizePostWatermarkPayload(data.watermarkSettings)
          : await findPostWatermarkSetting(user.userId);
        const created: Array<{ postId: string; mediaId: string }> = [];

        try {
          for (const file of data.files) {
            try {
              created.push(await createUploadMediaPost(user.userId, campaignId, file, watermarkSetting));
            } catch (error: any) {
              if (error instanceof StorageLimitError) return c.json({ error: error.message }, 403);
              throw error;
            }
          }
        } finally {
          if (created.length > 0) publishPostChange(user.userId, { action: 'created', campaignId });
        }

        return c.json({ created, count: created.length });
      } catch (error: any) {
        console.error('Failed to upload campaign media posts:', error);
        return c.json({ error: error?.message || 'Failed to upload media posts' }, 400);
      }
    },
  );

  const batchCreateMediaSchema = z.object({
    items: z.array(z.discriminatedUnion('kind', [
      z.object({
        kind: z.literal('upload'),
        itemId: z.string().min(1),
        label: z.string().optional(),
        base64: z.string().min(1),
        content: z.string().optional(),
      }),
      z.object({
        kind: z.literal('import'),
        itemId: z.string().min(1),
        label: z.string().optional(),
        source: importSourceSchema,
        content: z.string().optional(),
      }),
    ])).min(1).max(500),
    watermarkSettings: postWatermarkSettingSchema.optional(),
  });

  postsRouter.post(
    '/api/campaigns/:campaignId/posts/batch-create',
    authMiddleware,
    bodyLimit({
      maxSize: CAMPAIGN_MEDIA_UPLOAD_LIMIT_BYTES,
      onError: (c) => c.json({ error: 'Upload too large (max 500MB per batch)' }, 413),
    }),
    async (c) => {
      const user = c.get('user') as JwtPayload;
      const campaignId = c.req.param('campaignId');

      try {
        const body = await c.req.json();
        const data = batchCreateMediaSchema.parse(body);

        const campaign = await prisma.campaign.findFirst({
          where: { id: campaignId, userId: user.userId },
          select: { id: true },
        });
        if (!campaign) return c.json({ error: 'Campaign not found' }, 404);

        const watermarkSetting = data.watermarkSettings
          ? normalizePostWatermarkPayload(data.watermarkSettings)
          : await findPostWatermarkSetting(user.userId);

        const jobs: CampaignPostBatchJob[] = data.items.map((item) => ({
          itemId: item.itemId,
          label: item.label || item.itemId,
          content: item.content,
          media: [item.kind === 'upload'
            ? { kind: 'upload' as const, base64: item.base64, name: item.label || item.itemId }
            : { kind: 'import' as const, source: item.source }],
        }));

        const task = postBatches.enqueue({ userId: user.userId, campaignId, jobs, watermarkSetting });

        return c.json(serializeCampaignPostBatch(task), 202);
      } catch (error: any) {
        console.error('Failed to queue batch media creation:', error);
        return c.json({ error: error?.message || 'Failed to queue batch media creation' }, 400);
      }
    },
  );

  postsRouter.get('/api/campaigns/:campaignId/posts/batch-create/:batchId', authMiddleware, async (c) => {
    const user = c.get('user') as JwtPayload;
    const campaignId = c.req.param('campaignId');
    const batchId = c.req.param('batchId');
    const task = postBatches.get(user.userId, batchId);

    if (!task || task.campaignId !== campaignId) {
      return c.json({ error: 'Batch not found' }, 404);
    }

    return c.json(serializeCampaignPostBatch(task));
  });

  // ========== Scheduled Posts ==========

  postsRouter.get('/api/posts/scheduled', authMiddleware, async (c) => {
    const user = c.get('user') as JwtPayload;
    const page = Math.max(1, Number(c.req.query('page') || 1));
    const pageSize = Math.max(1, Math.min(100, Number(c.req.query('pageSize') || 25)));
    const skip = (page - 1) * pageSize;
    const q = c.req.query('q');
    const sortBy = c.req.query('sortBy') || 'scheduledAt';
    const sortOrder = (c.req.query('sortOrder') || 'asc') as 'asc' | 'desc';

    const whereClause: any = {
      userId: user.userId,
      status: 'scheduled',
    };

    if (q) {
      whereClause.OR = [
        { textContent: { contains: q, mode: 'insensitive' } },
        { campaign: { name: { contains: q, mode: 'insensitive' } } }
      ];
    }

    try {
      const [total, items] = await Promise.all([
        prisma.post.count({ where: whereClause }),
        prisma.post.findMany({
          where: whereClause,
          include: {
            campaign: { select: { id: true, name: true } },
            media: { orderBy: { position: 'asc' } },
          },
          orderBy: { [sortBy]: sortOrder },
          skip,
          take: pageSize,
        }),
      ]);

      const signedItems = await Promise.all(items.map((item) => signPostMediaUrls(storage, item)));

      return c.json({
        items: signedItems,
        total,
        page,
        pageSize,
        totalPages: Math.ceil(total / pageSize),
      });
    } catch (error) {
      console.error('Failed to get scheduled posts:', error);
      return c.json({ error: 'Failed to fetch scheduled posts' }, 500);
    }
  });

  postsRouter.get('/api/posts/scheduled-counts', authMiddleware, async (c) => {
    const user = c.get('user') as JwtPayload;
    const from = c.req.query('from'); // ISO date string
    const to = c.req.query('to');     // ISO date string
    const timezoneOffsetMinutes = Number(c.req.query('timezoneOffsetMinutes') || 0);

    if (!from || !to) {
      return c.json({ error: 'Missing from or to parameters' }, 400);
    }

    try {
      const posts = await prisma.post.findMany({
        where: {
          userId: user.userId,
          status: 'scheduled',
          scheduledAt: {
            gte: new Date(from),
            lte: new Date(to),
          },
        },
        select: {
          scheduledAt: true,
          executions: { select: { id: true } },
        },
      });

      // Group by local date
      const counts: Record<string, { date: string; postCount: number; sendCount: number }> = {};

      posts.forEach((post) => {
        if (!post.scheduledAt) return;
        
        // Adjust for timezone offset if needed, or just use the local date representation
        // The frontend sends from/to in local date start/end ISOs usually.
        // Let's use simple YYYY-MM-DD in user's presumed local time.
        // Actually, let's just use the Date object and adjust by offset.
        const localDate = new Date(post.scheduledAt.getTime() - timezoneOffsetMinutes * 60000);
        const dateKey = localDate.toISOString().split('T')[0];

        if (!counts[dateKey]) {
          counts[dateKey] = { date: dateKey, postCount: 0, sendCount: 0 };
        }
        counts[dateKey].postCount++;
        counts[dateKey].sendCount += post.executions.length || 1; // Assuming at least 1 send if it's a post
      });

      return c.json(Object.values(counts));
    } catch (error) {
      console.error('Failed to get scheduled counts:', error);
      return c.json({ error: 'Failed to fetch scheduled counts' }, 500);
    }
  });

  postsRouter.get('/api/posts/watermark-settings', authMiddleware, async (c) => {
    const user = c.get('user') as JwtPayload;

    try {
      return c.json(await ensurePostWatermarkSetting(user.userId));
    } catch (error) {
      console.error('Failed to get watermark settings:', error);
      return c.json({ error: 'Failed to get watermark settings' }, 500);
    }
  });

  postsRouter.put('/api/posts/watermark-settings', authMiddleware, async (c) => {
    const user = c.get('user') as JwtPayload;

    try {
      const body = await c.req.json();
      const data = postWatermarkSettingSchema.parse(body);
      const updated = await prisma.postWatermarkSetting.upsert({
        where: { userId: user.userId },
        update: data,
        create: {
          userId: user.userId,
          ...DEFAULT_POST_WATERMARK_SETTING,
          ...data,
        },
      });

      return c.json(serializePostWatermarkSetting(updated));
    } catch (error: any) {
      console.error('Failed to update watermark settings:', error);
      return c.json({ error: error?.message || 'Failed to update watermark settings' }, 400);
    }
  });

  postsRouter.get('/api/posts/:id', authMiddleware, async (c) => {
    const user = c.get('user') as JwtPayload;
    const id = c.req.param('id');

    try {
      const post = await prisma.post.findFirst({
        where: { id, userId: user.userId },
        include: {
          media: { orderBy: { position: 'asc' } },
          executions: { include: { socialAccount: true } },
          campaign: { include: { socialAccounts: true } },
        },
      });

      if (!post) {
        return c.json({ error: 'Post not found' }, 404);
      }

      return c.json(await signPostMediaUrls(storage, post));
    } catch (error) {
      console.error('Failed to get post:', error);
      return c.json({ error: 'Failed to get post' }, 500);
    }
  });

  postsRouter.delete('/api/posts/:id', authMiddleware, async (c) => {
    const user = c.get('user') as JwtPayload;
    const id = c.req.param('id');

    try {
      const post = await prisma.post.findFirst({
        where: { id, userId: user.userId },
        include: { media: true },
      });

      if (!post) {
        return c.json({ error: 'Post not found' }, 404);
      }

      const keys = collectPostMediaStorageKeys(post.media, storage, {
        userId: user.userId,
        campaignId: post.campaignId,
        postId: post.id,
      });
      await deleteStorageKeys(storage, keys, `[PostDelete:${post.id}]`);

      await prisma.post.delete({ where: { id: post.id } });
      publishPostChange(user.userId, { action: 'deleted', id: post.id, campaignId: post.campaignId });
      return c.json({ success: true });
    } catch (error) {
      console.error('Failed to delete post:', error);
      return c.json({ error: 'Failed to delete post' }, 500);
    }
  });

  const updatePostSchema = z.object({
    textContent: z.string().optional(),
    aiGenerated: z.boolean().optional(),
    tags: postTagsInput.optional(),
    scheduledAt: z.string().optional().nullable(),
    status: z.string().optional(),
  });

  postsRouter.put('/api/posts/:id', authMiddleware, async (c) => {
    const user = c.get('user') as JwtPayload;
    const id = c.req.param('id');

    try {
      const body = await c.req.json();
      const data = updatePostSchema.parse(body);

      const post = await prisma.post.findFirst({
        where: { id, userId: user.userId },
      });

      if (!post) {
        return c.json({ error: 'Post not found' }, 404);
      }

      const updated = await prisma.post.update({
        where: { id },
        data: {
          ...(data.textContent !== undefined && { textContent: data.textContent }),
          ...(data.aiGenerated !== undefined && { aiGenerated: data.aiGenerated }),
          ...(data.tags !== undefined && { tags: normalizePostTags(data.tags) }),
          ...(data.scheduledAt !== undefined && { scheduledAt: data.scheduledAt ? new Date(data.scheduledAt) : null }),
          ...(data.status !== undefined && { status: data.status }),
        }
      });
      publishPostChange(user.userId, { id, campaignId: updated.campaignId });

      return c.json(updated);
    } catch (error) {
      console.error('Failed to update post:', error);
      return c.json({ error: 'Failed to update post' }, 400);
    }
  });

  const addMediaSchema = z.object({
    sourceUrl: z.string().min(1),
    type: z.enum(['image', 'video', 'gif']),
    mimeType: z.string().optional(),
    width: z.number().optional(),
    height: z.number().optional(),
    size: z.number().optional()
  });

  postsRouter.post('/api/posts/:id/media', authMiddleware, async (c) => {
    const user = c.get('user') as JwtPayload;
    const postId = c.req.param('id');

    try {
      const body = await c.req.json();
      const data = addMediaSchema.parse(body);

      const post = await prisma.post.findFirst({
        where: { id: postId, userId: user.userId },
      });

      if (!post) {
        return c.json({ error: 'Post not found' }, 404);
      }

      await assertOwnFiles(repository, user.userId, [data.sourceUrl]);

      const maxPosition = await prisma.postMedia.aggregate({
        where: { postId },
        _max: { position: true },
      });
      const nextPosition = (maxPosition._max.position ?? -1) + 1;

      const media = await prisma.postMedia.create({
        data: {
          postId,
          sourceUrl: data.sourceUrl,
          type: data.type,
          mimeType: data.mimeType,
          width: data.width,
          height: data.height,
          size: data.size,
          position: nextPosition,
          status: 'pending' // MediaProcessingPoller will pick this up
        }
      });
      publishPostChange(user.userId, { id: postId, campaignId: post.campaignId });

      return c.json(media);
    } catch (error) {
      if (error instanceof ForeignFileError) return c.json({ error: error.message, code: error.code }, error.status);
      console.error('Failed to add media to post:', error);
      return c.json({ error: 'Failed to add media' }, 400);
    }
  });

  postsRouter.delete('/api/posts/media/:mediaId', authMiddleware, async (c) => {
    const user = c.get('user') as JwtPayload;
    const mediaId = c.req.param('mediaId');

    try {
      const media = await prisma.postMedia.findUnique({
        where: { id: mediaId },
        include: { post: true }
      });

      if (!media || media.post.userId !== user.userId) {
        return c.json({ error: 'Media not found' }, 404);
      }

      const keys = collectPostMediaStorageKeys([media], storage, {
        userId: user.userId,
        campaignId: media.post.campaignId,
        postId: media.postId,
      });
      await deleteStorageKeys(storage, keys, `[PostMediaDelete:${media.id}]`);

      await prisma.postMedia.delete({
        where: { id: mediaId }
      });
      publishPostChange(user.userId, { id: media.postId, campaignId: media.post.campaignId });

      return c.json({ success: true });
    } catch (error) {
      console.error('Failed to delete media:', error);
      return c.json({ error: 'Failed to delete media' }, 500);
    }
  });

  const reorderMediaSchema = z.object({
    mediaIds: z.array(z.string().min(1)).min(1),
  });

  postsRouter.put('/api/posts/:id/media/reorder', authMiddleware, async (c) => {
    const user = c.get('user') as JwtPayload;
    const postId = c.req.param('id');

    try {
      const body = await c.req.json();
      const { mediaIds } = reorderMediaSchema.parse(body);

      const post = await prisma.post.findFirst({ where: { id: postId, userId: user.userId } });
      if (!post) {
        return c.json({ error: 'Post not found' }, 404);
      }

      const existing = await prisma.postMedia.findMany({
        where: { postId },
        select: { id: true },
      });
      const existingIds = new Set(existing.map((m) => m.id));
      if (mediaIds.length !== existing.length || !mediaIds.every((id) => existingIds.has(id))) {
        return c.json({ error: 'mediaIds must include exactly the post\'s current media' }, 400);
      }

      await prisma.$transaction(
        mediaIds.map((id, index) =>
          prisma.postMedia.update({ where: { id }, data: { position: index } }),
        ),
      );

      publishPostChange(user.userId, { id: postId, campaignId: post.campaignId });

      const updated = await prisma.postMedia.findMany({
        where: { postId },
        orderBy: { position: 'asc' },
      });
      const signed = await signPostMediaUrls(storage, { media: updated });
      return c.json({ media: signed.media });
    } catch (error) {
      console.error('Failed to reorder media:', error);
      return c.json({ error: 'Failed to reorder media' }, 400);
    }
  });

  // ========== Phase 7: Batch & manual operations ==========

  const batchScheduleSchema = z.object({
    items: z.array(z.object({
      postId: z.string().min(1),
      scheduledAt: z.string().min(1), // ISO
    })).min(1),
  });

  postsRouter.post('/api/posts/batch-schedule', authMiddleware, async (c) => {
    const user = c.get('user') as JwtPayload;
    try {
      const body = await c.req.json();
      const data = batchScheduleSchema.parse(body);

      let updated = 0;
      const skipped: Array<{ postId: string; reason: string }> = [];

      for (const item of data.items) {
        const post = await prisma.post.findFirst({
          where: { id: item.postId, userId: user.userId },
          include: { media: true },
        });
        if (!post) {
          skipped.push({ postId: item.postId, reason: 'Not found' });
          continue;
        }
        if (post.status === 'completed') {
          skipped.push({ postId: item.postId, reason: `Already ${post.status}` });
          continue;
        }
        const notReady = post.media.filter((m) => m.status !== 'ready');
        if (post.media.length > 0 && notReady.length > 0) {
          skipped.push({ postId: item.postId, reason: 'Media still processing' });
          continue;
        }
        const scheduledAt = new Date(item.scheduledAt);
        if (Number.isNaN(scheduledAt.getTime())) {
          skipped.push({ postId: item.postId, reason: 'Invalid scheduledAt' });
          continue;
        }

        await prisma.post.update({
          where: { id: post.id },
          data: { status: 'scheduled', scheduledAt },
        });
        updated++;
      }

      if (updated > 0) publishPostChange(user.userId);
      return c.json({ updated, skipped });
    } catch (error) {
      console.error('Failed to batch-schedule posts:', error);
      return c.json({ error: 'Failed to batch-schedule posts' }, 400);
    }
  });

  const batchUnscheduleSchema = z.object({
    postIds: z.array(z.string().min(1)).min(1),
  });

  postsRouter.post('/api/posts/batch-unschedule', authMiddleware, async (c) => {
    const user = c.get('user') as JwtPayload;
    try {
      const body = await c.req.json();
      const data = batchUnscheduleSchema.parse(body);

      let updated = 0;
      const skipped: Array<{ postId: string; reason: string }> = [];

      for (const postId of data.postIds) {
        const post = await prisma.post.findFirst({
          where: { id: postId, userId: user.userId },
        });
        if (!post) {
          skipped.push({ postId, reason: 'Not found' });
          continue;
        }
        if (post.status !== 'scheduled') {
          skipped.push({ postId, reason: `Not scheduled (status=${post.status})` });
          continue;
        }
        await prisma.post.update({
          where: { id: post.id },
          data: { status: 'draft', scheduledAt: null },
        });
        updated++;
      }

      if (updated > 0) publishPostChange(user.userId);
      return c.json({ updated, skipped });
    } catch (error) {
      console.error('Failed to batch-unschedule posts:', error);
      return c.json({ error: 'Failed to batch-unschedule posts' }, 400);
    }
  });

  const batchSetTextSchema = z.object({
    postIds: z.array(z.string().min(1)).min(1),
    textContent: z.string(),
  });

  postsRouter.post('/api/posts/batch-set-text', authMiddleware, async (c) => {
    const user = c.get('user') as JwtPayload;
    try {
      const body = await c.req.json();
      const data = batchSetTextSchema.parse(body);

      const postIds = Array.from(new Set(data.postIds));
      const owned = await prisma.post.findMany({
        where: { id: { in: postIds }, userId: user.userId },
        select: { id: true },
      });
      const ownedIds = new Set(owned.map((post) => post.id));
      const skipped = postIds
        .filter((postId) => !ownedIds.has(postId))
        .map((postId) => ({ postId, reason: 'Not found' }));

      const result = ownedIds.size > 0
        ? await prisma.post.updateMany({
          where: { id: { in: Array.from(ownedIds) }, userId: user.userId },
          data: { textContent: data.textContent },
        })
        : { count: 0 };

      if (result.count > 0) publishPostChange(user.userId);
      return c.json({ updated: result.count, skipped });
    } catch (error) {
      console.error('Failed to batch-set post text:', error);
      return c.json({ error: 'Failed to batch-set post text' }, 400);
    }
  });

  postsRouter.post('/api/posts/:id/send', authMiddleware, async (c) => {
    const user = c.get('user') as JwtPayload;
    const id = c.req.param('id');

    try {
      const post = await prisma.post.findFirst({
        where: { id, userId: user.userId },
      });
      if (!post) {
        return c.json({ error: 'Post not found' }, 404);
      }
      // Synchronously fan out and execute — wait for real results
      const { results } = await postManager.fanOutAndExecute(id);
      publishPostChange(user.userId, { id, campaignId: post.campaignId });

      const allOk = results.every((r) => r.ok);
      const anyOk = results.some((r) => r.ok);

      const updated = await prisma.post.findUnique({
        where: { id },
        include: {
          media: { orderBy: { position: 'asc' } },
          executions: { include: { socialAccount: true } },
        },
      });

      const signedPost = await signPostMediaUrls(storage, updated);

      if (!allOk) {
        // Return 422 so the frontend can show the real error message
        const firstError = results.find((r) => !r.ok)?.error || 'Publish failed';
        return c.json({ error: firstError, partial: anyOk, results, post: signedPost }, 422);
      }

      return c.json({ results, post: signedPost });
    } catch (error: any) {
      if (error instanceof PostAlreadySendingError) return c.json({ error: error.message }, 409);
      console.error('Failed to send post:', error);
      return c.json({ error: error?.message || 'Failed to send post' }, 400);
    }
  });

  const batchGenerateTextSchema = z.object({
    postIds: z.array(z.string().min(1)).min(1),
    promptText: z.string().min(1),
    includeImages: z.boolean().optional(),
    providerId: z.string().min(1),
    modelId: z.string().min(1),
  });

  postsRouter.post('/api/posts/batch-generate-text', authMiddleware, async (c) => {
    const user = c.get('user') as JwtPayload;
    try {
      const body = await c.req.json();
      const data = batchGenerateTextSchema.parse(body);

      const batchId = randomUUID();
      const task: BatchGenerateTextTask = {
        id: batchId,
        userId: user.userId,
        postIds: data.postIds,
        promptText: data.promptText,
        includeImages: data.includeImages ?? false,
        providerId: data.providerId,
        modelId: data.modelId,
        status: 'queued',
        total: data.postIds.length,
        completed: 0,
        results: data.postIds.map((postId) => ({ postId, status: 'queued', ok: false })),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };

      batchGenerateTextTasks.set(batchId, task);
      pendingBatchGenerateTextTaskIds.push(batchId);
      void startNextBatchGenerateTextTask();

      return c.json(serializeBatchGenerateTextTask(task), 202);
    } catch (error: any) {
      console.error('Failed to batch-generate text:', error);
      return c.json({ error: error?.message || 'Failed to batch-generate text' }, 400);
    }
  });

  postsRouter.get('/api/posts/batch-generate-text/:batchId', authMiddleware, async (c) => {
    const user = c.get('user') as JwtPayload;
    const batchId = c.req.param('batchId');
    const task = batchGenerateTextTasks.get(batchId);

    if (!task || task.userId !== user.userId) {
      return c.json({ error: 'Batch not found' }, 404);
    }

    return c.json(serializeBatchGenerateTextTask(task));
  });


  return postsRouter;
}
