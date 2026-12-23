import { randomBytes } from 'node:crypto';
import type { IRepository } from '../db/repository';
import type { S3Storage } from '../storage/s3-storage';
import { mapWithConcurrency } from '../utils/concurrency';
import { assertOwnFiles } from '../utils/storage-ownership';

const COPY_CONCURRENCY = 8;

type ItemFiles = Record<string, string | undefined>;

/** `name.thumb.jpg` → `name_1f0c2b7a9d3e.thumb.jpg`. A tag left by an earlier copy is replaced, so names do not grow. */
function taggedName(sourceKey: string, tag: string): string {
  const base = sourceKey.split('/').pop() || 'file';
  const dot = base.indexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const suffix = dot > 0 ? base.slice(dot) : '';
  return `${stem.replace(/_[0-9a-f]{12}$/, '')}_${tag}${suffix}`;
}

/**
 * Copies items' files into a library's folder. A copy belongs to the account, so
 * every source is checked first: if one is outside it, nothing is copied. Values
 * that are not storage keys (links, data URLs) are returned as they are.
 */
export async function copyFilesToLibrary<T extends ItemFiles>(
  deps: { repository: Pick<IRepository, 'foreignFiles'>; storage: Pick<S3Storage, 'copy'> },
  userId: string,
  libraryId: string,
  items: T[],
): Promise<T[]> {
  await assertOwnFiles(deps.repository, userId, items.flatMap((files) => Object.values(files)));
  const folder = `${userId}/${libraryId.replace(/[^a-zA-Z0-9-_]/g, '_')}`;
  return mapWithConcurrency(items, COPY_CONCURRENCY, (files) => copyItemFiles(deps.storage, folder, files));
}

/**
 * Items from different places can share a file name, so each copy gets a name of
 * its own; an item's original, thumbnail and optimized file keep a common one.
 */
async function copyItemFiles<T extends ItemFiles>(storage: Pick<S3Storage, 'copy'>, folder: string, files: T): Promise<T> {
  const newTag = () => randomBytes(6).toString('hex');
  const tag = newTag();
  const copies = new Map<string, string>();
  const taken = new Set<string>();

  for (const sourceKey of Object.values(files)) {
    if (!sourceKey || sourceKey.startsWith('http') || sourceKey.startsWith('data:') || copies.has(sourceKey)) continue;
    let key = `${folder}/${taggedName(sourceKey, tag)}`;
    if (taken.has(key)) key = `${folder}/${taggedName(sourceKey, newTag())}`;
    taken.add(key);
    await storage.copy(sourceKey, key);
    copies.set(sourceKey, key);
  }

  return Object.fromEntries(
    Object.entries(files).map(([field, value]) => [field, (value && copies.get(value)) ?? value]),
  ) as T;
}
