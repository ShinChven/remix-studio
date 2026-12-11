import type { S3Storage } from '../storage/s3-storage';
import type { Album, AlbumItem, Library, LibraryItem, MediaFiles } from './schemas';

/**
 * Turns database rows into the API's types. Storage keys never leave the
 * server: each file becomes a download URL with its mime type.
 */

/** How long a signed download URL in a response stays valid. */
export const SIGNED_URL_TTL_SECONDS = 3600;

type MediaKind = 'image' | 'video' | 'audio';

const MIME_BY_EXTENSION: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
};

function extensionOf(key: string): string {
  const name = key.split('/').pop() ?? '';
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/** The mime type of an original file, from its extension and the kind it holds. */
export function mimeTypeForKey(key: string, kind: MediaKind): string {
  const ext = extensionOf(key);
  if (ext === 'webm') return kind === 'audio' ? 'audio/webm' : 'video/webm';
  return MIME_BY_EXTENSION[ext] ?? (kind === 'image' ? 'image/png' : kind === 'video' ? 'video/mp4' : 'audio/mpeg');
}

const VIDEO_EXTENSIONS = new Set(['mp4', 'mov', 'mkv', 'webm']);
const AUDIO_EXTENSIONS = new Set(['mp3', 'wav', 'm4a', 'aac', 'ogg']);

/**
 * The kind of an album file. Projects of one type can hold several kinds (a
 * workflow project can make stills or clips), so the file itself decides; an
 * audio project's webm is audio, anyone else's is video.
 */
export function albumMediaKind(key: string, format: string | null, projectType: string): MediaKind {
  const ext = (format ?? extensionOf(key)).toLowerCase();
  if (ext === 'webm') return projectType === 'audio' ? 'audio' : 'video';
  if (VIDEO_EXTENSIONS.has(ext)) return 'video';
  if (AUDIO_EXTENSIONS.has(ext)) return 'audio';
  if (projectType === 'audio') return 'audio';
  if (projectType === 'video') return 'video';
  return 'image';
}

export interface Signer {
  storage: S3Storage;
  /** Whether the storage hands out unsigned public URLs that do not expire. */
  publicUrls: boolean;
}

async function mediaFile(signer: Signer, key: string, mimeType: string) {
  const url = await signer.storage.getPresignedUrl(key, SIGNED_URL_TTL_SECONDS);
  return {
    url,
    mimeType,
    expiresAt: signer.publicUrls ? null : new Date(Date.now() + SIGNED_URL_TTL_SECONDS * 1000).toISOString(),
  };
}

/** Variants are JPEGs whatever the original was; audio has none. */
export async function mediaFiles(
  signer: Signer,
  kind: MediaKind,
  keys: { raw: string; opt: string | null; thumb: string | null },
): Promise<MediaFiles> {
  const [raw, opt, thumb] = await Promise.all([
    mediaFile(signer, keys.raw, mimeTypeForKey(keys.raw, kind)),
    kind !== 'audio' && keys.opt ? mediaFile(signer, keys.opt, 'image/jpeg') : null,
    kind !== 'audio' && keys.thumb ? mediaFile(signer, keys.thumb, 'image/jpeg') : null,
  ]);
  return { raw, opt, thumb };
}

export function tagsOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((tag): tag is string => typeof tag === 'string') : [];
}

const LIBRARY_TYPES = new Set(['text', 'image', 'video', 'audio']);
const ALBUM_TYPES = new Set(['image', 'text', 'video', 'audio', 'comfyui', 'civitai']);

export function libraryType(value: string): Library['type'] {
  return (LIBRARY_TYPES.has(value) ? value : 'text') as Library['type'];
}

export function albumType(value: string): Album['type'] {
  return (ALBUM_TYPES.has(value) ? value : 'image') as Album['type'];
}

export function serializeLibrary(row: {
  id: string;
  name: string;
  description: string | null;
  type: string;
  createdAt: Date;
  updatedAt: Date;
  _count: { items: number };
}): Library {
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? null,
    type: libraryType(row.type),
    itemCount: row._count.items,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export interface LibraryItemRow {
  id: string;
  libraryId: string;
  content: string;
  title: string | null;
  tags: unknown;
  thumbnailUrl: string | null;
  optimizedUrl: string | null;
  size: bigint | null;
  createdAt: Date;
  updatedAt: Date;
}

export async function serializeLibraryItem(signer: Signer, libraryTypeValue: string, row: LibraryItemRow): Promise<LibraryItem> {
  const base = {
    id: row.id,
    libraryId: row.libraryId,
    title: row.title ?? null,
    tags: tagsOf(row.tags),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
  const type = libraryType(libraryTypeValue);
  if (type === 'text') return { ...base, kind: 'text', text: row.content };
  return {
    ...base,
    kind: type,
    size: row.size != null ? Number(row.size) : null,
    files: await mediaFiles(signer, type, { raw: row.content, opt: row.optimizedUrl, thumb: row.thumbnailUrl }),
  };
}

export function serializeAlbum(row: {
  id: string;
  name: string;
  description: string | null;
  type: string;
  status: string;
  createdAt: Date;
  _count: { albumItems: number };
}): Album {
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? null,
    type: albumType(row.type),
    status: row.status === 'archived' ? 'archived' : 'active',
    itemCount: row._count.albumItems,
    createdAt: row.createdAt.toISOString(),
  };
}

export interface AlbumItemRow {
  id: string;
  projectId: string;
  prompt: string | null;
  textContent: string | null;
  imageUrl: string | null;
  thumbnailUrl: string | null;
  optimizedUrl: string | null;
  format: string | null;
  size: bigint | null;
  aspectRatio: string | null;
  resolution: string | null;
  duration: number | null;
  tags: unknown;
  rawPurgedAt: Date | null;
  createdAt: Date;
}

export async function serializeAlbumItem(signer: Signer, projectType: string, row: AlbumItemRow): Promise<AlbumItem> {
  const base = {
    id: row.id,
    albumId: row.projectId,
    prompt: row.prompt || null,
    tags: tagsOf(row.tags),
    createdAt: row.createdAt.toISOString(),
  };
  if (!row.imageUrl) return { ...base, kind: 'text', text: row.textContent ?? '' };
  const kind = albumMediaKind(row.imageUrl, row.format, projectType);
  return {
    ...base,
    kind,
    size: row.size != null ? Number(row.size) : null,
    aspectRatio: row.aspectRatio ?? null,
    resolution: row.resolution ?? null,
    duration: row.duration ?? null,
    rawPurged: row.rawPurgedAt != null,
    files: await mediaFiles(signer, kind, { raw: row.imageUrl, opt: row.optimizedUrl, thumb: row.thumbnailUrl }),
  };
}
