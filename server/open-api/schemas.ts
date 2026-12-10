import { z } from 'zod';
import { SCOPES } from '../auth/scopes';

/**
 * Request and response types of the external API at /api/open. These schemas
 * are the single definition: the routes validate input with them, the
 * serializers are typed by them, and the OpenAPI document is generated from
 * them. Every field is always present; a value that does not exist is null,
 * never left out.
 *
 * The API only ever adds: new fields and new endpoints may appear, existing
 * ones keep their name, type and meaning.
 */

/** Every named type of the API, for the OpenAPI document's components. */
export const openApiRegistry = z.registry<{ id: string }>();

export const PAGE_LIMIT_DEFAULT = 50;
export const PAGE_LIMIT_MAX = 100;
export const NAME_MAX = 256;
export const DESCRIPTION_MAX = 2000;
export const TITLE_MAX = 500;
export const TEXT_MAX = 100_000;
export const PROMPT_MAX = 20_000;
export const TAG_MAX_LENGTH = 64;
export const TAG_MAX_COUNT = 30;

const Timestamp = z.string().datetime({ offset: true }).describe('ISO 8601 date and time, in UTC');
const Id = z.string().min(1).max(128);

export const LibraryTypeSchema = z.enum(['text', 'image', 'video', 'audio']).describe('What a library holds');
export const AlbumTypeSchema = z.enum(['image', 'text', 'video', 'audio', 'comfyui', 'civitai']).describe('The kind of project the album belongs to');
export const AlbumStatusSchema = z.enum(['active', 'archived']);
export const MediaKindSchema = z.enum(['image', 'video', 'audio']);
export const VariantSchema = z.enum(['raw', 'opt', 'thumb']).describe('raw: the original file. opt: a JPEG at most 2048 px on its longer side. thumb: a small JPEG preview. For video, opt and thumb are stills of the first frame; audio has neither.');

export const ErrorCodeSchema = z.enum([
  'unauthorized',
  'insufficient_scope',
  'invalid_request',
  'not_found',
  'conflict',
  'payload_too_large',
  'unsupported_media_type',
  'quota_exceeded',
  'rate_limited',
  'server_error',
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const ErrorSchema = z.object({
  error: z.object({
    code: ErrorCodeSchema,
    message: z.string(),
  }),
}).register(openApiRegistry, { id: 'Error' });

export const MediaFileSchema = z.object({
  url: z.string().url().describe('Where to download the file. A signed URL stops working at expiresAt; fetch the item again, or use the media endpoint, for a fresh one.'),
  mimeType: z.string(),
  expiresAt: Timestamp.nullable().describe('When url stops working; null when it does not expire'),
}).register(openApiRegistry, { id: 'MediaFile' });

export const MediaFilesSchema = z.object({
  raw: MediaFileSchema,
  opt: MediaFileSchema.nullable(),
  thumb: MediaFileSchema.nullable(),
}).register(openApiRegistry, { id: 'MediaFiles' });

// ─── Libraries ───

export const LibrarySchema = z.object({
  id: Id,
  name: z.string(),
  description: z.string().nullable(),
  type: LibraryTypeSchema,
  itemCount: z.number().int().nonnegative(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
}).register(openApiRegistry, { id: 'Library' });

const libraryItemBase = {
  id: Id,
  libraryId: Id,
  title: z.string().nullable(),
  tags: z.array(z.string()),
  createdAt: Timestamp,
  updatedAt: Timestamp,
};

export const LibraryTextItemSchema = z.object({
  ...libraryItemBase,
  kind: z.literal('text'),
  text: z.string(),
}).register(openApiRegistry, { id: 'LibraryTextItem' });

export const LibraryMediaItemSchema = z.object({
  ...libraryItemBase,
  kind: MediaKindSchema,
  size: z.number().int().nonnegative().nullable().describe('Bytes of the original file'),
  files: MediaFilesSchema,
}).register(openApiRegistry, { id: 'LibraryMediaItem' });

export const LibraryItemSchema = z.discriminatedUnion('kind', [LibraryTextItemSchema, LibraryMediaItemSchema]).register(openApiRegistry, { id: 'LibraryItem' });

// ─── Albums ───

export const AlbumSchema = z.object({
  id: Id,
  name: z.string(),
  description: z.string().nullable(),
  type: AlbumTypeSchema,
  status: AlbumStatusSchema,
  itemCount: z.number().int().nonnegative(),
  createdAt: Timestamp,
}).register(openApiRegistry, { id: 'Album' });

const albumItemBase = {
  id: Id,
  albumId: Id,
  prompt: z.string().nullable().describe('The prompt the item was generated or uploaded with'),
  tags: z.array(z.string()),
  createdAt: Timestamp,
};

export const AlbumTextItemSchema = z.object({
  ...albumItemBase,
  kind: z.literal('text'),
  text: z.string(),
}).register(openApiRegistry, { id: 'AlbumTextItem' });

export const AlbumMediaItemSchema = z.object({
  ...albumItemBase,
  kind: MediaKindSchema,
  size: z.number().int().nonnegative().nullable().describe('Bytes of the original file'),
  aspectRatio: z.string().nullable().describe('For example "16:9"'),
  resolution: z.string().nullable().describe('For example "1080p"'),
  duration: z.number().nonnegative().nullable().describe('Seconds, for video and audio'),
  rawPurged: z.boolean().describe('True once the full-size original was deleted: files.raw is then the optimized copy (at most 2048px), and files.opt is null'),
  files: MediaFilesSchema,
}).register(openApiRegistry, { id: 'AlbumMediaItem' });

export const AlbumItemSchema = z.discriminatedUnion('kind', [AlbumTextItemSchema, AlbumMediaItemSchema]).register(openApiRegistry, { id: 'AlbumItem' });

// ─── Uploads ───

export const UploadStatusSchema = z.enum(['awaiting_upload', 'processing', 'ready', 'failed']);

export const UploadSchema = z.object({
  id: Id,
  status: UploadStatusSchema,
  filename: z.string(),
  kind: MediaKindSchema.nullable(),
  mimeType: z.string(),
  size: z.number().int().nonnegative(),
  uploadUrl: z.string().url().nullable().describe('PUT the raw file bytes here, once. Present only in the response that created the upload.'),
  uploadUrlExpiresAt: Timestamp.nullable(),
  expiresAt: Timestamp.describe('After this the uploaded file is deleted unless it was added to a library or album'),
  error: z.string().nullable(),
}).register(openApiRegistry, { id: 'Upload' });

// ─── Token ───

export const TokenInfoSchema = z.object({
  scopes: z.array(z.enum(SCOPES)),
  tokenType: z.enum(['oauth', 'personal']),
}).register(openApiRegistry, { id: 'TokenInfo' });

// ─── Lists ───

export function pageOf<T extends z.ZodType>(item: T, id: string) {
  return z.object({
    data: z.array(item),
    nextCursor: z.string().nullable().describe('Pass as cursor for the next page; null on the last page'),
  }).register(openApiRegistry, { id });
}

export const LibraryPageSchema = pageOf(LibrarySchema, 'LibraryPage');
export const LibraryItemPageSchema = pageOf(LibraryItemSchema, 'LibraryItemPage');
export const AlbumPageSchema = pageOf(AlbumSchema, 'AlbumPage');
export const AlbumItemPageSchema = pageOf(AlbumItemSchema, 'AlbumItemPage');

// ─── Query strings ───

export const ListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(PAGE_LIMIT_MAX).default(PAGE_LIMIT_DEFAULT),
  cursor: z.string().max(512).optional(),
  order: z.enum(['desc', 'asc']).default('desc').describe('By creation time; desc is newest first'),
  createdAfter: Timestamp.optional().describe('Only records created after this time'),
  createdBefore: Timestamp.optional().describe('Only records created before this time'),
});

export const LibraryListQuerySchema = ListQuerySchema.extend({
  type: LibraryTypeSchema.optional(),
});

export const AlbumListQuerySchema = ListQuerySchema.extend({
  type: AlbumTypeSchema.optional(),
  status: AlbumStatusSchema.optional(),
});

export const ItemListQuerySchema = ListQuerySchema.extend({
  tag: z.array(z.string().min(1).max(TAG_MAX_LENGTH)).max(TAG_MAX_COUNT).optional().describe('Repeat to require several tags; an item must have all of them'),
});

// ─── Request bodies ───

const Tags = z.array(z.string().trim().min(1).max(TAG_MAX_LENGTH)).max(TAG_MAX_COUNT);

export const CreateLibraryBodySchema = z.object({
  name: z.string().trim().min(1).max(NAME_MAX),
  description: z.string().trim().max(DESCRIPTION_MAX).nullable().optional(),
  type: LibraryTypeSchema,
}).strict().register(openApiRegistry, { id: 'CreateLibrary' });

export const CreateLibraryTextItemBodySchema = z.object({
  text: z.string().min(1).max(TEXT_MAX),
  title: z.string().trim().max(TITLE_MAX).nullable().optional(),
  tags: Tags.optional(),
}).strict().register(openApiRegistry, { id: 'CreateLibraryTextItem' });

export const CreateLibraryFileItemBodySchema = z.object({
  uploadId: Id,
  title: z.string().trim().max(TITLE_MAX).nullable().optional().describe('Defaults to the uploaded file name'),
  tags: Tags.optional(),
}).strict().register(openApiRegistry, { id: 'CreateLibraryFileItem' });

export const CreateLibraryItemBodySchema = z.union([CreateLibraryTextItemBodySchema, CreateLibraryFileItemBodySchema]).register(openApiRegistry, { id: 'CreateLibraryItem' });

export const CreateAlbumBodySchema = z.object({
  name: z.string().trim().min(1).max(NAME_MAX),
  description: z.string().trim().max(DESCRIPTION_MAX).nullable().optional(),
  type: z.enum(['image', 'text', 'video', 'audio']),
}).strict().register(openApiRegistry, { id: 'CreateAlbum' });

export const CreateAlbumTextItemBodySchema = z.object({
  text: z.string().min(1).max(TEXT_MAX),
  prompt: z.string().max(PROMPT_MAX).nullable().optional(),
  tags: Tags.optional(),
}).strict().register(openApiRegistry, { id: 'CreateAlbumTextItem' });

export const CreateAlbumFileItemBodySchema = z.object({
  uploadId: Id,
  prompt: z.string().max(PROMPT_MAX).nullable().optional(),
  tags: Tags.optional(),
}).strict().register(openApiRegistry, { id: 'CreateAlbumFileItem' });

export const CreateAlbumItemBodySchema = z.union([CreateAlbumTextItemBodySchema, CreateAlbumFileItemBodySchema]).register(openApiRegistry, { id: 'CreateAlbumItem' });

export const CreateUploadBodySchema = z.object({
  filename: z.string().trim().min(1).max(200),
  mimeType: z.string().trim().min(1).max(100).describe('For example image/png, video/mp4 or audio/mpeg'),
  size: z.number().int().positive().describe('Exact length of the file in bytes'),
}).strict().register(openApiRegistry, { id: 'CreateUpload' });

export type Library = z.infer<typeof LibrarySchema>;
export type LibraryItem = z.infer<typeof LibraryItemSchema>;
export type Album = z.infer<typeof AlbumSchema>;
export type AlbumItem = z.infer<typeof AlbumItemSchema>;
export type MediaFiles = z.infer<typeof MediaFilesSchema>;
export type Upload = z.infer<typeof UploadSchema>;
