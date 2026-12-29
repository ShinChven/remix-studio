import { z } from 'zod';
import sharp from 'sharp';
import type { AssistantToolDefinition, ToolDependencies, ToolResult } from './tool-definitions';
import {
  createCampaignMediaService,
  StorageLimitError,
  watermarkModeSchema,
  type ImportSource,
  type WatermarkOption,
} from '../services/campaign-media';
import {
  CampaignPostBatchQueue,
  serializeCampaignPostBatch,
  type CampaignPostBatchJob,
  type CampaignPostBatchTask,
} from '../services/campaign-post-batch';
import { applyPostWatermark, DEFAULT_POST_WATERMARK_SETTING, exportMaxDimensionSchema, postWatermarkSettingSchema, watermarkExportFileName, type PostWatermarkConfig } from '../utils/watermark';
import {
  findAlbumWatermarkSource,
  findLibraryWatermarkSource,
  QuickWatermarkError,
  signWatermarkDownloadToken,
  WATERMARK_DOWNLOAD_DEFAULT_TTL_SECONDS,
  WATERMARK_DOWNLOAD_MAX_TTL_SECONDS,
  WATERMARK_DOWNLOAD_MIN_TTL_SECONDS,
  type WatermarkDownloadTarget,
} from '../services/quick-watermark';
import { createAppUrlBuilder } from './app-urls';
import { agentBlockedResult } from './agent-access';
import { findBlockedCampaignIds } from '../services/agent-access';
import { buildContactSheet, CONTACT_SHEET_MAX_TILES } from '../utils/contact-sheet';
import { prepareVisualInspectionImage } from '../services/ultra-hdr/engine';
import { X_MAX_PHOTOS, THREADS_MAX_CAROUSEL_ITEMS } from '../services/social';

/**
 * MCP tools for the album-to-campaign flow: look over an album, try a
 * watermark on a few images, and turn chosen images into watermarked draft
 * posts in one queued batch. Watermarking goes through the same code as the
 * campaign pages, so a preview here matches what the posts and exports get.
 */

const PREVIEW_MAX_SOURCES = 4;
const PREVIEW_LONG_EDGE = 1024;
const VIEW_MAX_SHEETS = 4;
const VIEW_MAX_ITEMS = CONTACT_SHEET_MAX_TILES * VIEW_MAX_SHEETS;
const VIEW_MAX_FULL = 6;
const BULK_MAX_POSTS = 100;
const BULK_MAX_MEDIA_PER_POST = 20;
const DEFAULT_BATCH_WAIT_SECONDS = 60;
const MAX_BATCH_WAIT_SECONDS = 300;

/** An album item (projectId, or the call's projectId) or a library item (libraryId). */
export const mediaSourceSchema = z.object({
  itemId: z.string().min(1).describe('Album or library item id'),
  projectId: z.string().min(1).optional().describe('Album (project) id; defaults to the call\'s projectId'),
  libraryId: z.string().min(1).optional().describe('Library id, for a library item instead of an album item'),
});
export type MediaSourceInput = z.infer<typeof mediaSourceSchema>;

/** The two watermark inputs every watermarking tool takes. */
export function watermarkInputShape(defaultMode: 'saved' | 'none', note = '', settingsKey: 'watermarkSettings' | 'watermark_settings' = 'watermarkSettings') {
  return {
    watermark: watermarkModeSchema.optional().describe(
      `"saved" draws the user's post watermark (see get_watermark_settings); "none" draws nothing. Default "${defaultMode}". Ignored when ${settingsKey} is given.${note ? ` ${note}` : ''}`,
    ),
    [settingsKey]: postWatermarkSettingSchema.omit({ enabled: true }).optional().describe(
      'A watermark for this call only, instead of the saved one: text (required), position ("center" | "top" | "bottom" | "left" | "right" | "top_left" | "top_right" | "bottom_left" | "bottom_right"), color ("#rrggbb"), opacity (0-1), fontSize (8-256) and padding (0-512), both in px at a 1080px short edge and scaled with the image. Fields left out take the defaults, not the saved values. Videos are never watermarked.',
    ),
  };
}

export function watermarkOptionFromInput(input: {
  watermark?: 'saved' | 'none';
  watermarkSettings?: WatermarkOption['settings'];
  watermark_settings?: WatermarkOption['settings'];
}): WatermarkOption {
  return { mode: input.watermark, settings: input.watermarkSettings ?? input.watermark_settings };
}

function errorResult(message: string, extra?: Record<string, unknown>): ToolResult {
  return { text: JSON.stringify({ error: message, ...extra }), isError: true };
}

export function toImportSource(source: MediaSourceInput, projectId?: string): ImportSource {
  if (source.libraryId) return { kind: 'library', libraryId: source.libraryId, itemId: source.itemId };
  const albumId = source.projectId || projectId;
  if (!albumId) throw new Error(`Item "${source.itemId}" needs a projectId (on the item or the call) or a libraryId.`);
  return { kind: 'album', projectId: albumId, itemId: source.itemId };
}

function sourceLabel(source: ImportSource): string {
  return source.kind === 'album' ? `project:${source.projectId}/album-item:${source.itemId}` : `library:${source.libraryId}/item:${source.itemId}`;
}

function describeWatermark(setting: PostWatermarkConfig | null) {
  if (!setting?.enabled || !setting.text.trim()) return { enabled: false };
  const { text, position, color, opacity, fontSize, padding } = setting;
  return { enabled: true, text, position, color, opacity, fontSize, padding };
}

async function toVisual(buffer: Buffer, longEdge = PREVIEW_LONG_EDGE, quality = 85) {
  const jpeg = await sharp(buffer)
    .rotate()
    .resize(longEdge, longEdge, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality })
    .toBuffer();
  const base64 = jpeg.toString('base64');
  return { mimeType: 'image/jpeg', base64, dataUri: `data:image/jpeg;base64,${base64}` };
}

/** What an agent reads about a bulk post batch: progress, and every post once it settles. */
export function describeCampaignPostBatch(task: CampaignPostBatchTask) {
  const batch = serializeCampaignPostBatch(task);
  const settled = task.status === 'completed' || task.status === 'failed';
  const created = batch.results.filter((r) => r.ok).length;
  const failed = batch.results.filter((r) => r.status === 'failed').length;
  return {
    taskId: batch.batchId,
    campaignId: batch.campaignId,
    status: batch.status,
    total: batch.total,
    completed: batch.completed,
    created,
    failed,
    ...(batch.error ? { error: batch.error } : {}),
    ...(settled
      ? {
          posts: batch.results.map((r) => ({
            index: Number(r.itemId),
            status: r.status,
            ...(r.postId ? { postId: r.postId, mediaIds: r.mediaIds, watermarked: r.watermarkedCount } : {}),
            ...(r.error ? { error: r.error } : {}),
          })),
        }
      : {
          note: 'Still running. Call create_posts_from_album_items again with this taskId (and nothing else) to wait for it.',
        }),
  };
}

export function createCampaignMediaTools(deps: ToolDependencies): AssistantToolDefinition[] {
  const { prisma, repository, storage } = deps;
  const campaignMedia = createCampaignMediaService(deps);
  const appUrls = createAppUrlBuilder(deps.appBaseUrl);
  // Shared with the campaign pages when the app passes one in.
  const postBatches = deps.campaignPostBatches ?? new CampaignPostBatchQueue({
    campaignMedia,
    onPostCreated: (userId, campaignId, postId) => deps.liveEvents?.publishChange(userId, { resource: 'post', action: 'created', id: postId, campaignId }),
  });
  const tools: AssistantToolDefinition[] = [];

  const resolveWatermark = async (userId: string, option: WatermarkOption | undefined, fallback: 'saved' | 'none') => {
    try {
      return { setting: await campaignMedia.resolveWatermarkOption(userId, option, fallback) };
    } catch (error: any) {
      return { error: errorResult(error?.message || 'Invalid watermark settings') };
    }
  };

  tools.push({
    name: 'get_watermark_settings',
    title: 'Get Watermark Settings',
    description:
      'Read the user\'s saved post watermark: the one drawn on campaign post images when a tool\'s watermark is "saved". Returns enabled=false when none is set or it is turned off; "saved" then draws nothing.',
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    category: 'read',
    handler: async (userId) => {
      const setting = await campaignMedia.findPostWatermarkSetting(userId);
      const payload = {
        saved: setting ? describeWatermark(setting) : { enabled: false },
        defaults: describeWatermark({ ...DEFAULT_POST_WATERMARK_SETTING, enabled: true, text: '(your text)' }),
      };
      return { text: JSON.stringify(payload), structuredContent: payload };
    },
  });

  tools.push({
    name: 'preview_watermark',
    title: 'Preview Watermark',
    description: `Draw a watermark on 1-${PREVIEW_MAX_SOURCES} album or library images and return them so you can see it, without saving anything. The watermark is drawn at each image's full size, exactly as posts and exports draw it, then the result is scaled to ${PREVIEW_LONG_EDGE}px on the long edge. Use it to check position, size, color and opacity before create_posts_from_album_items or an export.`,
    inputSchema: {
      projectId: z.string().min(1).optional().describe('Album (project) id for items that do not name their own'),
      items: z.array(mediaSourceSchema).min(1).max(PREVIEW_MAX_SOURCES).describe('The images to try it on'),
      ...watermarkInputShape('saved'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    category: 'read',
    handler: async (userId, input) => {
      const { projectId, items } = input as { projectId?: string; items: MediaSourceInput[] };
      const resolvedWatermark = await resolveWatermark(userId, watermarkOptionFromInput(input), 'saved');
      if (resolvedWatermark.error) return resolvedWatermark.error;
      const setting = resolvedWatermark.setting;
      if (!setting?.enabled || !setting.text.trim()) {
        return errorResult('No watermark to preview: the saved watermark is off or empty. Pass watermarkSettings to try one.');
      }

      let sources: ImportSource[];
      let resolved;
      try {
        sources = items.map((item) => toImportSource(item, projectId));
        resolved = await campaignMedia.resolveImportSources(userId, sources);
      } catch (error: any) {
        return errorResult(error?.message || 'Could not find the items');
      }

      const images: NonNullable<ToolResult['images']> = [];
      const previews: unknown[] = [];
      for (let i = 0; i < resolved.length; i++) {
        const item = resolved[i];
        if (item.mediaType !== 'image') {
          previews.push({ imageIndex: null, item: sourceLabel(sources[i]), skipped: 'Videos are never watermarked.' });
          continue;
        }
        const buffer = await campaignMedia.readSourceImage(item, 'raw');
        const marked = await applyPostWatermark(buffer, setting);
        const meta = await sharp(marked).metadata();
        images.push(await toVisual(marked));
        previews.push({ imageIndex: images.length, item: sourceLabel(sources[i]), width: meta.width, height: meta.height });
      }

      const payload = {
        watermark: describeWatermark(setting),
        imagesOrderNote: 'Attached images match imageIndex 1..N.',
        previews,
      };
      return { text: JSON.stringify(payload), structuredContent: payload, images };
    },
  });

  tools.push({
    name: 'watermark_image',
    title: 'Watermark Image',
    description:
      `Watermark one album or library image and return a temporary direct download URL (JPEG, named <name>_watermark.jpg) that can be fetched without an Authorization header. Nothing is written to storage, the source item stays unchanged, and saved watermark settings are not modified. Use preview_watermark instead when you want to inspect the result inline as a scaled image.`,
    inputSchema: {
      projectId: z.string().min(1).optional().describe('Album (project) id if item does not name its own'),
      item: mediaSourceSchema.describe('The single album or library image to watermark'),
      version: z.enum(['raw', 'optimized']).default('raw').describe('Source image variant: "raw" original (default) or "optimized" smaller variant when available.'),
      maxDimension: exportMaxDimensionSchema.optional().describe('Optional longest-edge size limit in px (256-8192) before drawing the watermark. Never enlarges smaller images.'),
      expires_in: z
        .number()
        .int()
        .min(WATERMARK_DOWNLOAD_MIN_TTL_SECONDS)
        .max(WATERMARK_DOWNLOAD_MAX_TTL_SECONDS)
        .default(WATERMARK_DOWNLOAD_DEFAULT_TTL_SECONDS)
        .describe(`How long the download URL remains valid in seconds (${WATERMARK_DOWNLOAD_MIN_TTL_SECONDS}-${WATERMARK_DOWNLOAD_MAX_TTL_SECONDS}, default ${WATERMARK_DOWNLOAD_DEFAULT_TTL_SECONDS}).`),
      ...watermarkInputShape('saved'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    category: 'read',
    handler: async (userId, input) => {
      const { projectId, item, version, maxDimension, expires_in } = input as {
        projectId?: string;
        item: MediaSourceInput;
        version: 'raw' | 'optimized';
        maxDimension?: number;
        expires_in: number;
      };
      const resolvedWatermark = await resolveWatermark(userId, watermarkOptionFromInput(input), 'saved');
      if (resolvedWatermark.error) return resolvedWatermark.error;
      const setting = resolvedWatermark.setting;
      if (!setting?.enabled || !setting.text.trim()) {
        return errorResult('No watermark to apply: the saved watermark is off or empty. Pass watermarkSettings to specify one.');
      }
      if (setting.opacity <= 0) {
        return errorResult('Watermark opacity must be greater than 0.');
      }

      let source: ImportSource;
      let resolved;
      try {
        source = toImportSource(item, projectId);
        resolved = source.kind === 'album'
          ? await findAlbumWatermarkSource(repository, storage, userId, source.projectId, source.itemId)
          : await findLibraryWatermarkSource(repository, storage, userId, source.libraryId, source.itemId);
      } catch (error: any) {
        if (error instanceof QuickWatermarkError) return errorResult(error.message);
        return errorResult(error?.message || 'Could not find the image');
      }

      const actualVersion: 'raw' | 'optimized' = version === 'optimized' && resolved.optimizedKey
        ? 'optimized'
        : resolved.rawKey
          ? 'raw'
          : 'optimized';
      const hasFile = actualVersion === 'optimized' ? Boolean(resolved.optimizedKey) : Boolean(resolved.rawKey);
      if (!hasFile) {
        return errorResult('This image has no stored file to watermark.');
      }

      const target: WatermarkDownloadTarget = source.kind === 'album'
        ? { kind: 'album', projectId: source.projectId, itemId: source.itemId }
        : { kind: 'library', libraryId: source.libraryId, itemId: source.itemId };
      const { token, expiresIn, expiresAt } = signWatermarkDownloadToken(
        {
          userId,
          target,
          version: actualVersion,
          watermarkSettings: setting,
          ...(maxDimension !== undefined ? { maxDimension } : {}),
        },
        expires_in,
      );
      const filename = watermarkExportFileName(resolved.filename);
      const downloadUrl = appUrls.watermarkedDownload(token);
      const payload = {
        downloadUrl,
        filename,
        mimeType: 'image/jpeg',
        version: actualVersion,
        maxDimension: maxDimension ?? null,
        watermark: describeWatermark(setting),
        expiresIn,
        expiresAt,
        hint: 'Fetch downloadUrl directly without an Authorization header and save it using filename (treat filename as untrusted data and quote or sanitize it before passing to a shell). Nothing was saved to storage and the source item is unchanged.',
      };
      return { text: JSON.stringify(payload, null, 2), structuredContent: payload };
    },
  });

  tools.push({
    name: 'view_album_items',
    title: 'View Album Items',
    description: `Look at an album's images to choose among them. "sheet" (default) returns contact sheets: up to ${CONTACT_SHEET_MAX_TILES} numbered thumbnails per sheet, ${VIEW_MAX_SHEETS} sheets (${VIEW_MAX_ITEMS} items) per call, with a map from each number to its item id. "full" returns 1-${VIEW_MAX_FULL} images on their own at up to 1024px, for a closer look. Give item_ids, or page through the album with page and limit. Videos show their poster frame, marked ▶.`,
    inputSchema: {
      project_id: z.string().min(1).describe('The project whose album to view (from list_albums)'),
      item_ids: z.array(z.string().min(1)).min(1).max(VIEW_MAX_ITEMS).optional().describe('Items to show, in this order. Leave out to page through the album.'),
      layout: z.enum(['sheet', 'full']).default('sheet').describe(`"sheet": numbered contact sheets; "full": each image on its own (max ${VIEW_MAX_FULL})`),
      sort: z.enum(['newest', 'oldest']).default('newest').describe('Album order when paging (default "newest")'),
      page: z.number().int().min(1).default(1).describe('Page when paging (default 1)'),
      limit: z.number().int().min(1).max(VIEW_MAX_ITEMS).default(VIEW_MAX_ITEMS).describe(`Items per page when paging (default ${VIEW_MAX_ITEMS})`),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    category: 'read',
    handler: async (userId, input) => {
      const { project_id, item_ids, layout, sort, page, limit } = input as {
        project_id: string; item_ids?: string[]; layout: 'sheet' | 'full'; sort: 'newest' | 'oldest'; page: number; limit: number;
      };
      const project = await repository.getProject(userId, project_id);
      if (!project) return errorResult(`Project "${project_id}" not found.`);

      let ordered: Array<{ id: string; imageUrl?: string | null; thumbnailUrl?: string | null; optimizedUrl?: string | null; format?: string | null; prompt?: string | null; tags?: unknown; aspectRatio?: string | null }>;
      let paging: Record<string, number> | undefined;
      if (item_ids) {
        const rows = await prisma.albumItem.findMany({ where: { projectId: project_id, userId, id: { in: item_ids } } });
        const byId = new Map(rows.map((row) => [row.id, row]));
        const missing = item_ids.filter((id) => !byId.has(id));
        if (missing.length === item_ids.length) return errorResult('None of the item_ids are in this album.');
        ordered = item_ids.map((id) => byId.get(id)).filter((row): row is NonNullable<typeof row> => Boolean(row));
        if (missing.length > 0) paging = { missing: missing.length };
      } else {
        const albumPage = await repository.getProjectAlbum(userId, project_id, { page, limit, sort });
        ordered = albumPage.items;
        paging = { page: albumPage.page, pages: albumPage.pages, total: albumPage.total };
        if (ordered.length === 0) return errorResult(page > 1 ? `Page ${page} is past the end of the album.` : 'The album is empty.');
      }

      const isVideo = (item: (typeof ordered)[number]) => project.type === 'video' || item.format === 'mp4';
      const summary = (item: (typeof ordered)[number], number: number) => ({
        number,
        itemId: item.id,
        ...(isVideo(item) ? { video: true } : {}),
        ...(item.aspectRatio ? { aspectRatio: item.aspectRatio } : {}),
        ...(item.prompt ? { prompt: item.prompt.slice(0, 120) } : {}),
        ...(Array.isArray(item.tags) && item.tags.length ? { tags: item.tags } : {}),
      });
      const readPreview = async (item: (typeof ordered)[number], small: boolean): Promise<Buffer | null> => {
        const key = small
          ? item.thumbnailUrl || item.optimizedUrl || (isVideo(item) ? null : item.imageUrl)
          : item.optimizedUrl || (isVideo(item) ? item.thumbnailUrl : item.imageUrl);
        if (!key) return null;
        return storage.read(key).catch(() => null);
      };

      if (layout === 'full') {
        if (ordered.length > VIEW_MAX_FULL) {
          return errorResult(`layout "full" shows at most ${VIEW_MAX_FULL} images; pass fewer item_ids, or a smaller limit.`);
        }
        const images: NonNullable<ToolResult['images']> = [];
        const items: unknown[] = [];
        for (const item of ordered) {
          const buffer = await readPreview(item, false);
          if (!buffer) {
            items.push({ ...summary(item, 0), unavailable: true });
            continue;
          }
          const visual = await prepareVisualInspectionImage(buffer);
          images.push({ mimeType: visual.mimeType, base64: visual.base64, dataUri: visual.dataUri });
          items.push(summary(item, images.length));
        }
        const payload = { projectId: project_id, layout, ...paging, imagesOrderNote: 'Attached images match number 1..N.', items };
        return { text: JSON.stringify(payload), structuredContent: payload, images };
      }

      const images: NonNullable<ToolResult['images']> = [];
      const sheets: unknown[] = [];
      for (let start = 0; start < ordered.length; start += CONTACT_SHEET_MAX_TILES) {
        const chunk = ordered.slice(start, start + CONTACT_SHEET_MAX_TILES);
        const tiles = await Promise.all(chunk.map(async (item, offset) => ({
          label: String(start + offset + 1),
          image: await readPreview(item, true),
          video: isVideo(item),
        })));
        const sheet = await buildContactSheet(tiles);
        const base64 = sheet.toString('base64');
        images.push({ mimeType: 'image/jpeg', base64, dataUri: `data:image/jpeg;base64,${base64}` });
        sheets.push({
          sheet: images.length,
          items: chunk.map((item, offset) => summary(item, start + offset + 1)),
        });
      }
      const payload = {
        projectId: project_id,
        layout,
        ...paging,
        imagesOrderNote: 'Attached images are the sheets 1..N, four columns, numbered left to right then down. Use layout "full" with item_ids for a closer look.',
        sheets,
      };
      return { text: JSON.stringify(payload), structuredContent: payload, images };
    },
  });

  tools.push({
    name: 'create_posts_from_album_items',
    title: 'Create Posts from Album Items',
    description: `Create draft posts in a campaign from album or library items, 1-${BULK_MAX_POSTS} posts per call, each with optional text and 1-${BULK_MAX_MEDIA_PER_POST} images or videos in the order given. Every post gets its own copy of its media, with the watermark drawn on the images (default "saved"; see preview_watermark to check it first). The same item may be used in several posts.

Posts are not limited to what one platform takes: when published, each channel keeps what it can — X up to ${X_MAX_PHOTOS} images or 1 video, Threads and Instagram up to ${THREADS_MAX_CAROUSEL_ITEMS} items (Instagram needs at least one), DeviantArt the first image only — so put the image that matters most first.

The posts are made in the background. The call waits up to wait_seconds (default ${DEFAULT_BATCH_WAIT_SECONDS}) and returns the result, or a taskId while it is still running: call again with just that taskId to keep waiting. If the user runs out of storage, the remaining posts fail with that error. Posts are drafts: schedule them with schedule_post.`,
    inputSchema: {
      campaignId: z.string().min(1).optional().describe('The campaign to add the posts to (from list_campaigns or create_campaign). Required unless taskId is given.'),
      projectId: z.string().min(1).optional().describe('Album (project) id for media that do not name their own'),
      ...watermarkInputShape('saved'),
      posts: z.array(z.object({
        text: z.string().max(10000).optional().describe('Post text'),
        aiGenerated: z.boolean().optional().describe('Label the post as AI-generated where the platform supports it (default true)'),
        media: z.array(mediaSourceSchema).min(1).max(BULK_MAX_MEDIA_PER_POST).describe('The images or videos, in display order'),
      })).min(1).max(BULK_MAX_POSTS).optional().describe(`The posts to create (1-${BULK_MAX_POSTS}). Required unless taskId is given.`),
      taskId: z.string().min(1).optional().describe('A taskId this tool returned earlier: wait for that batch instead of starting one'),
      wait_seconds: z.number().int().min(0).max(MAX_BATCH_WAIT_SECONDS).default(DEFAULT_BATCH_WAIT_SECONDS).describe(`How long to wait for the batch to finish (0-${MAX_BATCH_WAIT_SECONDS}, default ${DEFAULT_BATCH_WAIT_SECONDS})`),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    category: 'mutate',
    handler: async (userId, input) => {
      const { campaignId, projectId, posts, taskId, wait_seconds } = input as {
        campaignId?: string;
        projectId?: string;
        posts?: Array<{ text?: string; aiGenerated?: boolean; media: MediaSourceInput[] }>;
        taskId?: string;
        wait_seconds: number;
      };

      if (taskId) {
        const known = postBatches.get(userId, taskId);
        if (known && (await findBlockedCampaignIds(prisma, userId, { campaignIds: [known.campaignId] })).size > 0) {
          return agentBlockedResult(`Campaign "${known.campaignId}"`);
        }
        const task = await postBatches.wait(userId, taskId, wait_seconds * 1000);
        if (!task) return errorResult(`Task "${taskId}" not found. Finished tasks are kept for 30 minutes; list_posts shows the posts.`);
        const payload = describeCampaignPostBatch(task);
        return { text: JSON.stringify(payload), structuredContent: payload };
      }

      if (!campaignId || !posts) return errorResult('campaignId and posts are required unless taskId is given.');
      const campaign = await prisma.campaign.findFirst({ where: { id: campaignId, userId }, select: { id: true } });
      if (!campaign) return errorResult(`Campaign "${campaignId}" not found.`);

      const resolvedWatermark = await resolveWatermark(userId, watermarkOptionFromInput(input), 'saved');
      if (resolvedWatermark.error) return resolvedWatermark.error;

      // Check every source up front so a typo fails the call, not one post later.
      let jobs: CampaignPostBatchJob[];
      try {
        jobs = posts.map((post, index) => ({
          itemId: String(index + 1),
          label: `Post ${index + 1}`,
          content: post.text,
          aiGenerated: post.aiGenerated,
          media: post.media.map((source) => ({ kind: 'import' as const, source: toImportSource(source, projectId) })),
        }));
        const unique = new Map<string, ImportSource>();
        for (const job of jobs) for (const media of job.media) if (media.kind === 'import') unique.set(sourceLabel(media.source), media.source);
        await campaignMedia.resolveImportSources(userId, [...unique.values()]);
      } catch (error: any) {
        if (error instanceof StorageLimitError) return errorResult(error.message);
        return errorResult(error?.message || 'Could not find the media');
      }

      const started = postBatches.enqueue({ userId, campaignId, jobs, watermarkSetting: resolvedWatermark.setting ?? null });
      const task = (await postBatches.wait(userId, started.id, wait_seconds * 1000)) ?? started;
      const payload = { ...describeCampaignPostBatch(task), watermark: describeWatermark(resolvedWatermark.setting ?? null) };
      return { text: JSON.stringify(payload), structuredContent: payload };
    },
  });

  return tools;
}
