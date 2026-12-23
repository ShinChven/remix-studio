import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import type { S3Storage } from '../storage/s3-storage';
import type { IRepository } from '../db/repository';
import type { UserRepository } from '../auth/user-repository';
import { generateOptimized, generateThumbnail } from '../utils/image-utils';
import { extractFirstFramePng } from '../utils/video-utils';
import { checkStorageLimit } from '../utils/storage-check';
import { assertOwnFiles } from '../utils/storage-ownership';
import {
  normalizePostWatermarkPayload,
  postWatermarkSettingSchema,
  serializePostWatermarkSetting,
  type PostWatermarkConfig,
} from '../utils/watermark';
import { VISUAL_PROJECT_TYPES } from '../../src/lib/project-media';
import { encodePostImage } from '../utils/post-image-encoding';

/**
 * Turning an existing stored file into a campaign draft post: the post gets its
 * own watermarked copy of the media under campaigns/{id}/posts/. Used by the
 * campaign import, upload and batch routes, and by the MCP campaign tools.
 */

export type ImportSource =
  | { kind: 'library'; libraryId: string; itemId: string }
  | { kind: 'album'; projectId: string; itemId: string };

/** A stored file to copy into a post, wherever it came from. */
export type ImportMediaInput = {
  mediaType: 'image' | 'video';
  rawValue?: string | null;
  thumbnailValue?: string | null;
  optimizedValue?: string | null;
  rawSize?: number | null;
};

export type ResolvedImportMedia = ImportMediaInput & { source: ImportSource };

export function stripToStorageKey(value: string | null | undefined, bucket: string): string | undefined {
  if (!value || value.startsWith('data:')) return value || undefined;
  if (!/^https?:\/\//i.test(value)) return value;

  try {
    const url = new URL(value);
    const pathStylePrefix = `/${bucket}/`;
    if (url.pathname.startsWith(pathStylePrefix)) {
      return decodeURIComponent(url.pathname.slice(pathStylePrefix.length));
    }
    if (url.hostname.startsWith(`${bucket}.`)) {
      return decodeURIComponent(url.pathname.slice(1));
    }
  } catch {
    return value;
  }

  return value;
}

function storageKeyExt(key: string | undefined, fallback: string): string {
  if (!key) return fallback;
  const ext = path.extname(key.split('?')[0]).replace('.', '').toLowerCase();
  return ext || fallback;
}

function videoMimeFromExt(ext: string): string {
  switch (ext.toLowerCase()) {
    case 'webm':
      return 'video/webm';
    case 'mov':
      return 'video/quicktime';
    case 'mkv':
      return 'video/x-matroska';
    case 'mp4':
    default:
      return 'video/mp4';
  }
}

export function bufferFromDataUrl(value: string, expectedPrefix: 'image' | 'video'): Buffer | null {
  const match = value.match(new RegExp(`^data:${expectedPrefix}/[\\w+.-]+;base64,(.+)$`));
  if (!match) return null;
  return Buffer.from(match[1], 'base64');
}

async function readMediaBuffer(storage: S3Storage, value: string | undefined, bucket: string, expectedPrefix: 'image' | 'video'): Promise<Buffer> {
  if (!value) throw new Error('Media source is missing');
  if (value.startsWith('data:')) {
    const buffer = bufferFromDataUrl(value, expectedPrefix);
    if (!buffer) throw new Error('Unsupported data URL media source');
    return buffer;
  }

  const key = stripToStorageKey(value, bucket);
  if (!key || /^https?:\/\//i.test(key)) {
    throw new Error('External media URLs cannot be imported');
  }
  return storage.read(key);
}

/**
 * A post's stored image, the file that is published: see encodePostImage.
 * The watermark is drawn in the same pass, so the image is compressed once.
 */
export async function processPostRawImage(
  buffer: Buffer,
  watermarkSetting?: PostWatermarkConfig | null,
): Promise<Buffer> {
  return encodePostImage(buffer, watermarkSetting);
}

async function copyIfStorageKey(
  storage: S3Storage,
  sourceValue: string | null | undefined,
  destinationKey: string,
  bucket: string,
): Promise<boolean> {
  const sourceKey = stripToStorageKey(sourceValue, bucket);
  if (!sourceKey || sourceKey.startsWith('data:') || /^https?:\/\//i.test(sourceKey)) return false;
  await storage.copy(sourceKey, destinationKey);
  return true;
}

async function getStorageValueSize(storage: S3Storage, value: string | null | undefined, bucket: string): Promise<number> {
  if (!value) return 0;
  if (value.startsWith('data:')) {
    const comma = value.indexOf(',');
    return comma >= 0 ? Buffer.byteLength(value.slice(comma + 1), 'base64') : 0;
  }
  const key = stripToStorageKey(value, bucket);
  if (!key || /^https?:\/\//i.test(key)) return 0;
  return (await storage.getSize(key)) || 0;
}

export class StorageLimitError extends Error {
  constructor(remainingMB: number, requiredMB: number) {
    super(`Storage limit exceeded. Remaining: ${remainingMB.toFixed(1)}MB. Required: ~${requiredMB.toFixed(1)}MB.`);
    this.name = 'StorageLimitError';
  }
}

export interface CampaignMediaDependencies {
  prisma: PrismaClient;
  storage: S3Storage;
  exportStorage: S3Storage;
  repository: IRepository;
  userRepository: UserRepository;
}

/** One piece of media for a post: a stored file, or an uploaded data URL. */
export type PostMediaInput =
  | { kind: 'stored'; item: ImportMediaInput }
  | { kind: 'data'; base64: string; name?: string };

/**
 * Which watermark a caller asks for: the user's saved post watermark or none,
 * or `settings` for this one call (the same fields the web sends as
 * `watermarkSettings`), which win over the mode.
 */
export const watermarkModeSchema = z.enum(['saved', 'none']);
export type WatermarkOption = {
  mode?: z.infer<typeof watermarkModeSchema>;
  settings?: z.infer<typeof postWatermarkSettingSchema>;
};

/** A stored PostMedia row, before it is tied to a post and a position. */
type StoredPostMedia = {
  id: string;
  sourceUrl: string;
  processedUrl: string;
  thumbnailUrl: string;
  type: 'image' | 'video';
  mimeType: string;
  size: number;
  /** Whether a watermark was drawn on this item (videos never are). */
  watermarked: boolean;
};

function dataUrlMimeType(value: string): string | null {
  const match = value.match(/^data:([\w/+.-]+);base64,/);
  return match?.[1] || null;
}

function videoMimeExt(mimeType: string): string {
  switch (mimeType) {
    case 'video/webm':
      return 'webm';
    case 'video/quicktime':
      return 'mov';
    case 'video/x-matroska':
      return 'mkv';
    case 'video/mp4':
    default:
      return 'mp4';
  }
}

export const safeCampaignStorageId = (campaignId: string) => campaignId.replace(/[^a-zA-Z0-9-_]/g, '_');

export function createCampaignMediaService(deps: CampaignMediaDependencies) {
  const { prisma, storage, exportStorage, repository, userRepository } = deps;

  const findPostWatermarkSetting = async (userId: string): Promise<PostWatermarkConfig | null> => {
    const setting = await prisma.postWatermarkSetting.findUnique({ where: { userId } });
    if (!setting) return null;
    return serializePostWatermarkSetting(setting);
  };

  /**
   * The watermark to draw for a caller's option, or null for none. One-off
   * settings are switched on: asking for them means drawing them.
   */
  const resolveWatermarkOption = async (userId: string, option: WatermarkOption | undefined, fallback: 'saved' | 'none'): Promise<PostWatermarkConfig | null> => {
    if (option?.settings) {
      const setting = normalizePostWatermarkPayload({ ...option.settings, enabled: true });
      if (!setting.text.trim()) throw new Error('watermarkSettings.text is required');
      return setting;
    }
    const mode = option?.mode ?? fallback;
    if (mode === 'none') return null;
    return findPostWatermarkSetting(userId);
  };

  const assertStorageAllowed = async (userId: string, storedSize: number) => {
    const { allowed, currentUsage, limit } = await checkStorageLimit(
      userId,
      storedSize,
      userRepository,
      storage,
      exportStorage,
      repository,
    );
    if (!allowed) {
      throw new StorageLimitError((limit - currentUsage) / (1024 * 1024), storedSize / (1024 * 1024));
    }
  };

  /** Album and library items as the files to copy, in the order given. Refused if one names a file outside the account. */
  const resolveImportSources = async (userId: string, sources: ImportSource[]): Promise<ResolvedImportMedia[]> => {
    const resolved = new Map<string, ResolvedImportMedia>();
    const librarySourceGroups = new Map<string, ImportSource[]>();
    const albumSourceGroups = new Map<string, ImportSource[]>();

    for (const source of sources) {
      if (source.kind === 'library') {
        const group = librarySourceGroups.get(source.libraryId) || [];
        group.push(source);
        librarySourceGroups.set(source.libraryId, group);
      } else {
        const group = albumSourceGroups.get(source.projectId) || [];
        group.push(source);
        albumSourceGroups.set(source.projectId, group);
      }
    }

    for (const [libraryId, group] of librarySourceGroups) {
      const itemIds = group.map((source) => source.itemId);
      const items = await prisma.libraryItem.findMany({
        where: {
          id: { in: itemIds },
          libraryId,
          library: {
            userId,
            type: { in: ['image', 'video'] },
          },
        },
        include: {
          library: {
            select: { type: true },
          },
        },
      });

      for (const item of items) {
        resolved.set(`library:${libraryId}:${item.id}`, {
          source: { kind: 'library', libraryId, itemId: item.id },
          mediaType: item.library.type === 'video' ? 'video' : 'image',
          rawValue: item.content,
          thumbnailValue: item.thumbnailUrl,
          optimizedValue: item.optimizedUrl,
          rawSize: item.size == null ? undefined : Number(item.size),
        });
      }
    }

    for (const [projectId, group] of albumSourceGroups) {
      const itemIds = group.map((source) => source.itemId);
      const items = await prisma.albumItem.findMany({
        where: {
          id: { in: itemIds },
          projectId,
          userId,
          project: {
            userId,
            // ComfyUI and Civitai projects make images or videos too.
            type: { in: [...VISUAL_PROJECT_TYPES] },
          },
        },
        include: {
          project: {
            select: { type: true },
          },
        },
      });

      for (const item of items) {
        resolved.set(`album:${projectId}:${item.id}`, {
          source: { kind: 'album', projectId, itemId: item.id },
          mediaType: item.project.type === 'video' || item.format === 'mp4' ? 'video' : 'image',
          rawValue: item.imageUrl,
          thumbnailValue: item.thumbnailUrl,
          optimizedValue: item.optimizedUrl,
          rawSize: item.size == null ? undefined : Number(item.size),
        });
      }
    }

    const media = sources.map((source) => {
      const key = source.kind === 'library'
        ? `library:${source.libraryId}:${source.itemId}`
        : `album:${source.projectId}:${source.itemId}`;
      const item = resolved.get(key);
      if (!item) {
        throw new Error(`Media item not found or unsupported: ${key}`);
      }
      return item;
    });
    await assertOwnFiles(repository, userId, media.flatMap((item) => [item.rawValue, item.thumbnailValue, item.optimizedValue]));
    return media;
  };

  /**
   * Store one piece of media as a post's own copy under
   * campaigns/{campaign}/posts/{post}/media/: an image is encoded once with the
   * watermark drawn in, a video is copied as it is. Keys written are pushed to
   * `written` so a caller can remove them if the post is not created.
   */
  const storePostMedia = async (
    userId: string,
    safeCampaignId: string,
    postId: string,
    input: PostMediaInput,
    watermarkSetting: PostWatermarkConfig | null,
    written: string[],
  ): Promise<StoredPostMedia> => {
    const bucket = storage.getBucketName();
    const mediaId = randomUUID();
    const baseKey = `campaigns/${safeCampaignId}/posts/${postId}/media/${mediaId}`;
    const watermarked = Boolean(watermarkSetting?.enabled && watermarkSetting.text.trim());

    const saveImage = async (sourceBuffer: Buffer): Promise<StoredPostMedia> => {
      const rawBuffer = await processPostRawImage(sourceBuffer, watermarkSetting);
      const optBuffer = await generateOptimized(rawBuffer);
      const thumbBuffer = await generateThumbnail(rawBuffer);
      const size = rawBuffer.length + optBuffer.length + thumbBuffer.length;
      await assertStorageAllowed(userId, size);

      const rawKey = `${baseKey}.raw.jpg`;
      const optimizedKey = `${baseKey}.opt.jpg`;
      const thumbKey = `${baseKey}.thumb.jpg`;
      written.push(rawKey, optimizedKey, thumbKey);
      await Promise.all([
        storage.save(rawKey, rawBuffer, 'image/jpeg'),
        storage.save(optimizedKey, optBuffer, 'image/jpeg'),
        storage.save(thumbKey, thumbBuffer, 'image/jpeg'),
      ]);
      return { id: mediaId, sourceUrl: rawKey, processedUrl: optimizedKey, thumbnailUrl: thumbKey, type: 'image', mimeType: 'image/jpeg', size, watermarked };
    };

    if (input.kind === 'data') {
      const mimeType = dataUrlMimeType(input.base64);
      const isImage = Boolean(mimeType?.startsWith('image/'));
      const isVideo = Boolean(mimeType?.startsWith('video/'));
      if (!mimeType || (!isImage && !isVideo)) {
        throw new Error(`Unsupported media type${input.name ? ` for ${input.name}` : ''}`);
      }
      const sourceBuffer = bufferFromDataUrl(input.base64, isImage ? 'image' : 'video');
      if (!sourceBuffer) throw new Error(`Invalid ${isImage ? 'image' : 'video'} data URL`);
      if (isImage) return saveImage(sourceBuffer);

      const ext = videoMimeExt(mimeType);
      const posterPng = await extractFirstFramePng(sourceBuffer);
      const optBuffer = await generateOptimized(posterPng);
      const thumbBuffer = await generateThumbnail(posterPng);
      const size = sourceBuffer.length + optBuffer.length + thumbBuffer.length;
      await assertStorageAllowed(userId, size);

      const rawKey = `${baseKey}.raw.${ext}`;
      const thumbKey = `${baseKey}.thumb.jpg`;
      const optKey = `${baseKey}.opt.jpg`;
      written.push(rawKey, optKey, thumbKey);
      await Promise.all([
        storage.save(rawKey, sourceBuffer, mimeType),
        storage.save(optKey, optBuffer, 'image/jpeg'),
        storage.save(thumbKey, thumbBuffer, 'image/jpeg'),
      ]);
      return { id: mediaId, sourceUrl: rawKey, processedUrl: rawKey, thumbnailUrl: thumbKey, type: 'video', mimeType, size, watermarked: false };
    }

    const item = input.item;
    if (item.mediaType === 'image') {
      return saveImage(await readMediaBuffer(storage, item.rawValue || undefined, bucket, 'image'));
    }

    const sourceRawKey = stripToStorageKey(item.rawValue, bucket);
    if (!sourceRawKey || sourceRawKey.startsWith('data:') || /^https?:\/\//i.test(sourceRawKey)) {
      throw new Error('Video import requires an internal storage object');
    }

    const ext = storageKeyExt(sourceRawKey, 'mp4');
    const mimeType = videoMimeFromExt(ext);
    const rawKey = `${baseKey}.raw.${ext}`;
    const optimizedKey = `${baseKey}.opt.jpg`;
    const thumbKey = `${baseKey}.thumb.jpg`;

    const rawSize = item.rawSize || (await storage.getSize(sourceRawKey)) || 0;
    let optSize = await getStorageValueSize(storage, item.optimizedValue, bucket);
    let thumbSize = await getStorageValueSize(storage, item.thumbnailValue, bucket);

    let generatedOpt: Buffer | null = null;
    let generatedThumb: Buffer | null = null;
    const hasCopiedOpt = optSize > 0;
    const hasCopiedThumb = thumbSize > 0;

    if (!hasCopiedOpt || !hasCopiedThumb) {
      const rawBuffer = await storage.read(sourceRawKey);
      const posterPng = await extractFirstFramePng(rawBuffer);
      if (!hasCopiedOpt) {
        generatedOpt = await generateOptimized(posterPng);
        optSize = generatedOpt.length;
      }
      if (!hasCopiedThumb) {
        generatedThumb = await generateThumbnail(posterPng);
        thumbSize = generatedThumb.length;
      }
    }

    const size = rawSize + optSize + thumbSize;
    await assertStorageAllowed(userId, size);

    written.push(rawKey, optimizedKey, thumbKey);
    await storage.copy(sourceRawKey, rawKey);

    if (!(await copyIfStorageKey(storage, item.optimizedValue, optimizedKey, bucket)) && generatedOpt) {
      await storage.save(optimizedKey, generatedOpt, 'image/jpeg');
    }

    if (!(await copyIfStorageKey(storage, item.thumbnailValue, thumbKey, bucket)) && generatedThumb) {
      await storage.save(thumbKey, generatedThumb, 'image/jpeg');
    }

    return { id: mediaId, sourceUrl: rawKey, processedUrl: rawKey, thumbnailUrl: thumbKey, type: 'video', mimeType, size, watermarked: false };
  };

  const removeWritten = async (written: string[]) => {
    await Promise.all(written.map((key) => storage.delete(key).catch(() => {})));
  };

  const postMediaRow = (postId: string, media: StoredPostMedia, position: number) => ({
    id: media.id,
    postId,
    sourceUrl: media.sourceUrl,
    processedUrl: media.processedUrl,
    thumbnailUrl: media.thumbnailUrl,
    type: media.type,
    status: 'ready',
    quality: 'high',
    mimeType: media.mimeType,
    size: media.size,
    position,
  });

  /**
   * Create a draft post holding the given media, in order. Every file is
   * stored before the post is written; if any fails, the files already stored
   * are removed and no post is created.
   */
  const createMediaPost = async (
    userId: string,
    campaignId: string,
    post: { content?: string; aiGenerated?: boolean; media: PostMediaInput[] },
    watermarkSetting: PostWatermarkConfig | null,
  ): Promise<{ postId: string; media: StoredPostMedia[] }> => {
    const safeCampaignId = safeCampaignStorageId(campaignId);
    const postId = randomUUID();
    const written: string[] = [];
    const stored: StoredPostMedia[] = [];
    try {
      for (const input of post.media) {
        stored.push(await storePostMedia(userId, safeCampaignId, postId, input, watermarkSetting, written));
      }
      await prisma.$transaction([
        prisma.post.create({
          data: {
            id: postId,
            userId,
            campaignId,
            textContent: post.content?.trim() || '',
            ...(post.aiGenerated !== undefined && { aiGenerated: post.aiGenerated }),
            status: 'draft',
          },
        }),
        ...stored.map((media, position) => prisma.postMedia.create({ data: postMediaRow(postId, media, position) })),
      ]);
    } catch (error) {
      await removeWritten(written);
      throw error;
    }
    return { postId, media: stored };
  };

  /** Add media to the end of an existing post, stored and watermarked like createMediaPost. */
  const addMediaToPost = async (
    userId: string,
    post: { id: string; campaignId: string },
    media: PostMediaInput[],
    watermarkSetting: PostWatermarkConfig | null,
  ): Promise<StoredPostMedia[]> => {
    const safeCampaignId = safeCampaignStorageId(post.campaignId);
    const written: string[] = [];
    const stored: StoredPostMedia[] = [];
    try {
      for (const input of media) {
        stored.push(await storePostMedia(userId, safeCampaignId, post.id, input, watermarkSetting, written));
      }
      const max = await prisma.postMedia.aggregate({ where: { postId: post.id }, _max: { position: true } });
      const start = (max._max.position ?? -1) + 1;
      await prisma.$transaction(stored.map((item, index) => prisma.postMedia.create({ data: postMediaRow(post.id, item, start + index) })));
    } catch (error) {
      await removeWritten(written);
      throw error;
    }
    return stored;
  };

  /** A single-media draft post from a stored file: the campaign import routes and staged uploads. */
  const createImportMediaPost = async (
    userId: string,
    campaignId: string,
    _safeCampaignId: string,
    item: ImportMediaInput,
    watermarkSetting: PostWatermarkConfig | null,
    content?: string,
  ): Promise<{ postId: string; mediaId: string }> => {
    const created = await createMediaPost(userId, campaignId, { content, media: [{ kind: 'stored', item }] }, watermarkSetting);
    return { postId: created.postId, mediaId: created.media[0].id };
  };

  /** A single-media draft post from an uploaded data URL. */
  const createUploadMediaPost = async (
    userId: string,
    campaignId: string,
    file: { base64: string; name?: string },
    watermarkSetting: PostWatermarkConfig | null,
    content?: string,
  ): Promise<{ postId: string; mediaId: string }> => {
    const created = await createMediaPost(userId, campaignId, { content, media: [{ kind: 'data', base64: file.base64, name: file.name }] }, watermarkSetting);
    return { postId: created.postId, mediaId: created.media[0].id };
  };

  /**
   * A stored image's bytes, for previews: the full-size file, or the smaller
   * optimized or thumbnail copy when there is one.
   */
  const readSourceImage = async (item: ImportMediaInput, version: 'raw' | 'optimized' | 'thumbnail' = 'raw'): Promise<Buffer> => {
    const bucket = storage.getBucketName();
    const value = version === 'thumbnail'
      ? item.thumbnailValue || item.optimizedValue || item.rawValue
      : version === 'optimized'
        ? item.optimizedValue || item.rawValue
        : item.rawValue;
    return readMediaBuffer(storage, value || undefined, bucket, 'image');
  };

  return {
    findPostWatermarkSetting,
    resolveWatermarkOption,
    readSourceImage,
    assertStorageAllowed,
    resolveImportSources,
    createMediaPost,
    addMediaToPost,
    createImportMediaPost,
    createUploadMediaPost,
  };
}

export type CampaignMediaService = ReturnType<typeof createCampaignMediaService>;
