import type { PrismaClient } from '@prisma/client';
import type { S3Storage } from '../storage/s3-storage';
import { mapWithConcurrency } from '../utils/concurrency';
import { stripToKey } from '../utils/storage-keys';
import { isOwnStorageKey } from '../utils/storage-ownership';

/** Storage listings kept in flight at once. */
const LIST_CONCURRENCY = 16;
const THUMBNAIL_TTL_MS = 10 * 60 * 1000;
const MAX_CACHED_THUMBNAILS = 20_000;

/** The storage keys of the small copies kept next to an image or a video. */
export interface MediaVariants {
  thumbnailUrl?: string;
  optimizedUrl?: string;
}

/**
 * The copies stored beside a file. Uploads and results write `name.thumb.*` and
 * `name.opt.*` next to `name.ext`, and copies, moves and renames keep the three
 * together. The copies are JPEGs, but an uploaded image's keep its extension.
 */
export async function findSiblingVariants(storage: Pick<S3Storage, 'listObjects'>, key: string): Promise<MediaVariants> {
  const dot = key.lastIndexOf('.');
  if (dot <= key.lastIndexOf('/') + 1) return {};
  const base = key.slice(0, dot);
  const siblings = new Set(await storage.listObjects(`${base}.`));
  const pick = (variant: string) =>
    [`${base}.${variant}${key.slice(dot)}`, `${base}.${variant}.jpg`].find((candidate) => siblings.has(candidate));
  return { thumbnailUrl: pick('thumb'), optimizedUrl: pick('opt') };
}

/**
 * The thumbnail and optimized copy of each of the account's own files, by key.
 * The records that hold a file name its copies; a file no record holds any more,
 * such as a reference image since replaced in the workflow, is looked up in
 * storage. Keys outside the account, and files whose copies are missing or
 * cannot be looked up, are left out.
 */
export async function findMediaVariants(
  deps: { prisma: PrismaClient; storage: Pick<S3Storage, 'listObjects' | 'getBucketName'> },
  userId: string,
  keys: readonly string[],
): Promise<Map<string, MediaVariants>> {
  const found = new Map<string, MediaVariants>();
  const own = [...new Set(keys)].filter((key) => isOwnStorageKey(userId, key));
  if (own.length === 0) return found;

  const { prisma, storage } = deps;
  const bucket = storage.getBucketName();
  const copies = { thumbnailUrl: true, optimizedUrl: true } as const;
  const [steps, libraryItems, albumItems] = await Promise.all([
    prisma.workflowItem.findMany({
      where: { project: { userId }, type: { in: ['image', 'video'] }, value: { in: own }, thumbnailUrl: { not: null } },
      select: { value: true, ...copies },
    }),
    prisma.libraryItem.findMany({
      where: { library: { userId, type: { in: ['image', 'video'] } }, content: { in: own }, thumbnailUrl: { not: null } },
      select: { content: true, ...copies },
    }),
    prisma.albumItem.findMany({
      where: { userId, imageUrl: { in: own }, thumbnailUrl: { not: null } },
      select: { imageUrl: true, ...copies },
    }),
  ]);

  const ownCopy = (value: string | null) => {
    const key = stripToKey(value ?? undefined, bucket);
    return key && isOwnStorageKey(userId, key) ? key : undefined;
  };
  const record = (key: string | null, row: { thumbnailUrl: string | null; optimizedUrl: string | null }) => {
    const thumbnailUrl = ownCopy(row.thumbnailUrl);
    if (key && thumbnailUrl && !found.has(key)) found.set(key, { thumbnailUrl, optimizedUrl: ownCopy(row.optimizedUrl) });
  };
  for (const step of steps) record(step.value, step);
  for (const item of libraryItems) record(item.content, item);
  for (const item of albumItems) record(item.imageUrl, item);

  let failure: unknown;
  await mapWithConcurrency(own.filter((key) => !found.has(key)), LIST_CONCURRENCY, async (key) => {
    try {
      const variants = await findSiblingVariants(storage, key);
      if (variants.thumbnailUrl || variants.optimizedUrl) found.set(key, variants);
    } catch (e) {
      failure = e;
    }
  });
  // The copies only save bandwidth; callers show the original without them.
  if (failure) console.warn('Failed to list the copies stored next to a file:', failure);
  return found;
}

/**
 * Thumbnails of the images jobs refer to. An open project reads its job list up
 * to once a second while jobs run, so answers are remembered for a while. A
 * file's thumbnail is written before anything refers to the file and never
 * changes, so an answer that a file has none holds just as long.
 */
export class ReferenceThumbnails {
  private readonly known = new Map<string, { thumbnail: string | null; expiresAt: number }>();

  constructor(private readonly deps: Parameters<typeof findMediaVariants>[0]) {}

  /** The thumbnail key of each file that has one. A failed lookup leaves files out rather than failing the list. */
  async find(userId: string, keys: readonly string[]): Promise<Map<string, string>> {
    const now = Date.now();
    const wanted = [...new Set(keys)].filter((key) => isOwnStorageKey(userId, key));
    const missing = wanted.filter((key) => !((this.known.get(key)?.expiresAt ?? 0) > now));
    if (missing.length > 0) {
      try {
        const variants = await findMediaVariants(this.deps, userId, missing);
        for (const key of missing) {
          // Re-inserting moves a key to the end, so the oldest answers are dropped first.
          this.known.delete(key);
          this.known.set(key, { thumbnail: variants.get(key)?.thumbnailUrl ?? null, expiresAt: now + THUMBNAIL_TTL_MS });
        }
      } catch (e) {
        console.warn('Failed to look up reference thumbnails:', e);
      }
    }

    const thumbnails = new Map<string, string>();
    for (const key of wanted) {
      const thumbnail = this.known.get(key)?.thumbnail;
      if (thumbnail) thumbnails.set(key, thumbnail);
    }
    for (const key of this.known.keys()) {
      if (this.known.size <= MAX_CACHED_THUMBNAILS) break;
      this.known.delete(key);
    }
    return thumbnails;
  }
}
