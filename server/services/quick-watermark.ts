import crypto from 'node:crypto';
import { z } from 'zod';
import type { IRepository } from '../db/repository';
import type { S3Storage } from '../storage/s3-storage';
import { basenameFromKey } from './album-rename';
import { isWatermarkableAlbumItem } from '../../src/lib/project-media';
import { stripToKey } from '../utils/storage-keys';
import {
  applyPostWatermark,
  exportMaxDimensionSchema,
  normalizePostWatermarkPayload,
  postWatermarkSettingSchema,
  watermarkExportFileName,
  type PostWatermarkConfig,
} from '../utils/watermark';

/**
 * Quick watermark: stamp a single stored image and hand the result straight
 * back to the browser. The output is rendered in memory and never written to
 * storage, so it costs no quota and leaves nothing behind — fetching it again
 * means rendering it again.
 */

/** One stored image, resolved from an album item or a library item. */
export type QuickWatermarkSource = {
  /** Name of the project or library the image belongs to. */
  containerName: string;
  /** Display name of the image; the download name is derived from it. */
  filename: string;
  rawKey?: string;
  optimizedKey?: string;
  size?: number;
  optimizedSize?: number;
};

export class QuickWatermarkError extends Error {
  constructor(message: string, readonly status: 400 | 401 | 403 | 404) {
    super(message);
  }
}

export const WATERMARK_DOWNLOAD_DEFAULT_TTL_SECONDS = 900;
export const WATERMARK_DOWNLOAD_MIN_TTL_SECONDS = 60;
export const WATERMARK_DOWNLOAD_MAX_TTL_SECONDS = 3600;

const watermarkDownloadTargetSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('album'),
    projectId: z.string().min(1),
    itemId: z.string().min(1),
  }),
  z.object({
    kind: z.literal('library'),
    libraryId: z.string().min(1),
    itemId: z.string().min(1),
  }),
]);

export type WatermarkDownloadTarget = z.infer<typeof watermarkDownloadTargetSchema>;

const watermarkDownloadTokenSchema = z.object({
  v: z.literal(1),
  userId: z.string().min(1),
  target: watermarkDownloadTargetSchema,
  version: z.enum(['raw', 'optimized']),
  watermarkSettings: postWatermarkSettingSchema,
  maxDimension: exportMaxDimensionSchema.optional(),
  exp: z.number().int().positive(),
});

export type WatermarkDownloadTokenPayload = Omit<z.infer<typeof watermarkDownloadTokenSchema>, 'watermarkSettings'> & {
  watermarkSettings: PostWatermarkConfig;
};

const quickWatermarkRequestSchema = z.object({
  version: z.enum(['raw', 'optimized']).optional(),
  maxDimension: exportMaxDimensionSchema.optional(),
  watermarkSettings: postWatermarkSettingSchema,
});

function getWatermarkDownloadSigningKey(): Buffer {
  const secret = process.env.JWT_SECRET;
  if (!secret && process.env.NODE_ENV !== 'test') {
    throw new Error('JWT_SECRET is required');
  }
  // Domain-separated from session JWTs so a download link can never act as a login token.
  return crypto.createHmac('sha256', secret || 'test-jwt-secret').update('watermark-download:v1').digest();
}

function signPayloadSegment(encodedPayload: string): string {
  return crypto
    .createHmac('sha256', getWatermarkDownloadSigningKey())
    .update(encodedPayload)
    .digest('base64url');
}

/**
 * Mint a short-lived signed token for `GET /api/watermarked-download?token=...`.
 * Nothing is written to storage; the image is rendered when the link is fetched.
 */
export function signWatermarkDownloadToken(
  payload: Omit<WatermarkDownloadTokenPayload, 'v' | 'exp'>,
  expiresInSeconds = WATERMARK_DOWNLOAD_DEFAULT_TTL_SECONDS,
): { token: string; expiresIn: number; expiresAt: string } {
  const expiresIn = Math.max(
    WATERMARK_DOWNLOAD_MIN_TTL_SECONDS,
    Math.min(WATERMARK_DOWNLOAD_MAX_TTL_SECONDS, Math.floor(expiresInSeconds)),
  );
  const now = Math.floor(Date.now() / 1000);
  const exp = now + expiresIn;
  const fullPayload = {
    v: 1 as const,
    userId: payload.userId,
    target: payload.target,
    version: payload.version,
    watermarkSettings: normalizePostWatermarkPayload({ ...payload.watermarkSettings, enabled: true }),
    ...(payload.maxDimension !== undefined ? { maxDimension: payload.maxDimension } : {}),
    exp,
  };
  const encoded = Buffer.from(JSON.stringify(fullPayload), 'utf-8').toString('base64url');
  return {
    token: `${encoded}.${signPayloadSegment(encoded)}`,
    expiresIn,
    expiresAt: new Date(exp * 1000).toISOString(),
  };
}

/** Verify signature, structure, and expiration of a watermark download token. */
export function verifyWatermarkDownloadToken(token: string | undefined): WatermarkDownloadTokenPayload {
  if (!token) throw new QuickWatermarkError('Missing download token', 401);
  const dot = token.indexOf('.');
  if (dot <= 0 || token.indexOf('.', dot + 1) !== -1) {
    throw new QuickWatermarkError('Invalid download token', 401);
  }
  const encoded = token.slice(0, dot);
  const providedSig = token.slice(dot + 1);
  const expectedSig = signPayloadSegment(encoded);
  const providedBuf = Buffer.from(providedSig, 'utf-8');
  const expectedBuf = Buffer.from(expectedSig, 'utf-8');
  if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
    throw new QuickWatermarkError('Invalid download token', 401);
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf-8'));
  } catch {
    throw new QuickWatermarkError('Invalid download token', 401);
  }

  const parsed = watermarkDownloadTokenSchema.safeParse(decoded);
  if (!parsed.success) throw new QuickWatermarkError('Invalid download token', 401);
  if (parsed.data.exp <= Math.floor(Date.now() / 1000)) {
    throw new QuickWatermarkError('Download link has expired', 401);
  }
  const watermarkSettings = normalizePostWatermarkPayload({ ...parsed.data.watermarkSettings, enabled: true });
  if (!watermarkSettings.text.trim()) {
    throw new QuickWatermarkError('Invalid download token', 401);
  }
  return { ...parsed.data, watermarkSettings };
}

/** Look up an album image owned by `userId` and validate it can be watermarked. */
export async function findAlbumWatermarkSource(
  repository: IRepository,
  storage: S3Storage,
  userId: string,
  projectId: string,
  itemId: string,
): Promise<QuickWatermarkSource> {
  const project = await repository.getProject(userId, projectId);
  if (!project) throw new QuickWatermarkError('Project not found', 404);
  const item = await repository.getAlbumItem(userId, projectId, itemId);
  if (!item) throw new QuickWatermarkError('Album item not found', 404);
  // ComfyUI projects can hold images and videos side by side, so the item's
  // own format and original key decide (shared with album export).
  const isImage = ['image', 'comfyui', 'civitai'].includes(project.type ?? 'image')
    && isWatermarkableAlbumItem(item);
  if (!isImage) throw new QuickWatermarkError('Only images can be watermarked', 400);
  return {
    containerName: project.name,
    filename: basenameFromKey(stripToKey(item.imageUrl, storage.getBucketName())) || item.id,
    rawKey: toStorageKey(item.imageUrl, storage),
    optimizedKey: toStorageKey(item.optimizedUrl, storage),
    size: item.size,
    optimizedSize: item.optimizedSize,
  };
}

/** Look up a library image owned by `userId` and validate it can be watermarked. */
export async function findLibraryWatermarkSource(
  repository: IRepository,
  storage: S3Storage,
  userId: string,
  libraryId: string,
  itemId: string,
): Promise<QuickWatermarkSource> {
  const library = await repository.getLibrarySummary(userId, libraryId);
  if (!library) throw new QuickWatermarkError('Library not found', 404);
  if (library.type !== 'image') {
    throw new QuickWatermarkError('Watermarking is only available for image libraries', 400);
  }
  const [item] = await repository.getLibraryItemsByIds(userId, libraryId, [itemId]);
  if (!item) throw new QuickWatermarkError('Library item not found', 404);
  const rawKey = toStorageKey(item.content, storage);
  return {
    containerName: library.name,
    filename: item.title?.trim() || (rawKey ? basenameFromKey(rawKey) : item.id),
    rawKey,
    optimizedKey: toStorageKey(item.optimizedUrl, storage),
    size: item.size,
  };
}

/** The storage key behind a stored value, or undefined for anything outside the bucket. */
export function toStorageKey(value: string | undefined, storage: S3Storage): string | undefined {
  const key = stripToKey(value, storage.getBucketName());
  if (!key || key.startsWith('http') || key.startsWith('data:')) return undefined;
  return key;
}

/** Download name for a watermarked copy. The output is always a JPEG. */
export function getQuickWatermarkDownloadName(filename: string): string {
  return watermarkExportFileName(filename);
}

/**
 * What the watermark page needs to show the image before it is rendered. Both
 * versions are signed so the page can preview the one it will render: an
 * optimized copy can differ from the raw file in more than size (it carries
 * no EXIF orientation, for one).
 */
export async function describeQuickWatermarkSource(source: QuickWatermarkSource, storage: S3Storage) {
  return {
    containerName: source.containerName,
    filename: source.filename,
    downloadName: getQuickWatermarkDownloadName(source.filename),
    rawUrl: source.rawKey ? await storage.getPresignedUrl(source.rawKey) : undefined,
    optimizedUrl: source.optimizedKey ? await storage.getPresignedUrl(source.optimizedKey) : undefined,
    size: source.size,
    optimizedSize: source.optimizedSize,
  };
}

/**
 * Render the watermarked JPEG for a request body of
 * `{ watermarkSettings, version? }` and return it as a one-off download.
 */
export async function renderQuickWatermark(
  source: QuickWatermarkSource,
  body: unknown,
  storage: S3Storage,
): Promise<Response> {
  const parsed = quickWatermarkRequestSchema.safeParse(body);
  if (!parsed.success) throw new QuickWatermarkError('Invalid watermark settings', 400);

  const settings = normalizePostWatermarkPayload({ ...parsed.data.watermarkSettings, enabled: true });
  if (!settings.text.trim()) throw new QuickWatermarkError('Watermark text is required', 400);
  if (settings.opacity <= 0) throw new QuickWatermarkError('Watermark opacity must be greater than 0', 400);

  const key = parsed.data.version === 'optimized'
    ? source.optimizedKey || source.rawKey
    : source.rawKey || source.optimizedKey;
  if (!key) throw new QuickWatermarkError('This image has no stored file to watermark', 404);

  let sourceBuffer: Buffer;
  try {
    sourceBuffer = await storage.read(key);
  } catch (error: any) {
    if (error?.name === 'NoSuchKey' || error?.$metadata?.httpStatusCode === 404) {
      throw new QuickWatermarkError('Image file not found in storage', 404);
    }
    throw error;
  }

  const output = await applyPostWatermark(
    sourceBuffer,
    settings,
    parsed.data.maxDimension !== undefined ? { maxDimension: parsed.data.maxDimension } : undefined,
  );
  const downloadName = getQuickWatermarkDownloadName(source.filename);
  const asciiName = downloadName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return new Response(new Uint8Array(output), {
    headers: {
      'Content-Type': 'image/jpeg',
      'Content-Length': String(output.length),
      'Content-Disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(downloadName)}`,
      'Cache-Control': 'no-store',
    },
  });
}
