import { randomBytes } from 'node:crypto';
import type { S3Storage } from '../storage/s3-storage';

/** `name.thumb.jpg` → `name_1f0c2b7a9d3e.thumb.jpg`. A tag left by an earlier copy is replaced, so names do not grow. */
function taggedName(sourceKey: string, tag: string): string {
  const base = sourceKey.split('/').pop() || 'file';
  const dot = base.indexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const suffix = dot > 0 ? base.slice(dot) : '';
  return `${stem.replace(/_[0-9a-f]{12}$/, '')}_${tag}${suffix}`;
}

/**
 * Copies one item's files into a library's folder. Items from different places
 * can share a file name, so each copy gets a name of its own; an item's
 * original, thumbnail and optimized file keep a common one. Values that are not
 * storage keys (links, data URLs) are returned as they are.
 */
export async function copyFilesToLibrary<T extends Record<string, string | undefined>>(
  storage: Pick<S3Storage, 'copy'>,
  userId: string,
  libraryId: string,
  files: T,
): Promise<T> {
  const folder = `${userId}/${libraryId.replace(/[^a-zA-Z0-9-_]/g, '_')}`;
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
