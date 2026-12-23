import sharp from 'sharp';
import type { AlbumItem, AlbumTagMatch, Job } from '../../src/types';
import type { IRepository } from '../db/repository';
import { isMissingObjectError, type S3Storage } from '../storage/s3-storage';
import { mapWithConcurrency } from '../utils/concurrency';
import { generateOptimized } from '../utils/image-utils';
import { stripToKey } from '../utils/storage-keys';
import { isOwnStorageKey } from '../utils/storage-ownership';

const PURGE_CONCURRENCY = 4;
const PROBE_CONCURRENCY = 16;

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp']);
const JPEG_EXTENSIONS = new Set(['jpg', 'jpeg']);

/** Why an item in scope keeps its original. */
export type RawPurgeSkipReason =
  /** Not a stored image: video, audio, text, or a file held elsewhere. */
  | 'not_image'
  | 'already_purged'
  /** A draft, queued or running job still reads the original. */
  | 'in_use'
  /** The JPEG it would become is a file something else already has. */
  | 'name_taken'
  /** It has see-through pixels, which a JPEG cannot keep. */
  | 'transparent';

export type RawPurgeErrorCode = 'invalid_input' | 'project_not_found' | 'item_not_found' | 'export_in_progress';

export class RawPurgeError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409, readonly code: RawPurgeErrorCode) {
    super(message);
    this.name = 'RawPurgeError';
  }
}

export interface RawPurgeScope {
  itemIds?: string[];
  /** Every item, or every item the filters match. */
  all?: boolean;
  aspectRatios?: string[];
  tags?: string[];
  tagMatch?: AlbumTagMatch;
  q?: string;
}

export interface RawPurgePreview {
  /** Items whose original would go. */
  eligible: number;
  /** Bytes the purge frees, as far as is known before it runs. */
  savedBytes: number;
  skipped: Partial<Record<RawPurgeSkipReason, number>>;
  /** An export of this project is still being built, so nothing can go now. */
  exportInProgress: boolean;
  /** The latest finished bundle of the whole project, if there is one. */
  latestBundle: { createdAt: number; savedToDrive: boolean } | null;
}

export interface RawPurgeResult {
  purged: number;
  savedBytes: number;
  skipped: Partial<Record<RawPurgeSkipReason, number>>;
  failed: Array<{ id: string; error: string }>;
  updatedAlbumItems: AlbumItem[];
}

interface Deps {
  repository: IRepository;
  storage: S3Storage;
}

interface Candidate {
  item: AlbumItem;
  rawKey: string;
  optimizedKey?: string;
  /** Where the kept JPEG lives: the original's own key when it already was a JPEG. */
  targetKey: string;
  rawExt: string;
}

function extensionOf(key: string): string {
  const name = key.slice(key.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

function isStoredKey(key: string | undefined): key is string {
  return !!key && !key.startsWith('http') && !key.startsWith('data:');
}

function directoryOf(key: string): string {
  return key.slice(0, key.lastIndexOf('/') + 1);
}

function count(skipped: Partial<Record<RawPurgeSkipReason, number>>, reason: RawPurgeSkipReason) {
  skipped[reason] = (skipped[reason] ?? 0) + 1;
}

/** True when an image has pixels that are not fully opaque. */
async function hasTransparency(buffer: Buffer): Promise<boolean> {
  const image = sharp(buffer);
  const metadata = await image.metadata();
  if (!metadata.hasAlpha) return false;
  const stats = await image.stats();
  return !stats.isOpaque;
}

async function resolveScope(deps: Deps, userId: string, projectId: string, scope: RawPurgeScope): Promise<AlbumItem[]> {
  const { repository } = deps;
  const project = await repository.getProject(userId, projectId);
  if (!project) throw new RawPurgeError('Project not found', 404, 'project_not_found');

  if (scope.all) {
    const hasFilters = Boolean(
      (scope.aspectRatios && scope.aspectRatios.length > 0) ||
      (scope.tags && scope.tags.length > 0) ||
      (scope.q && scope.q.trim()),
    );
    if (!hasFilters) return repository.getAllProjectAlbumItems(userId, projectId);
    const scoped = await repository.getProjectAlbum(userId, projectId, {
      limit: 999999,
      aspectRatios: scope.aspectRatios,
      tags: scope.tags,
      tagMatch: scope.tagMatch,
      q: scope.q,
    });
    // The page query hands back presigned URLs; the purge works on stored keys.
    const ids = new Set(scoped.items.map((item) => item.id));
    return (await repository.getAllProjectAlbumItems(userId, projectId)).filter((item) => ids.has(item.id));
  }

  const ids = Array.from(new Set((scope.itemIds ?? []).map((id) => id.trim()).filter(Boolean)));
  if (ids.length === 0) throw new RawPurgeError('Provide item ids or set all to true', 400, 'invalid_input');
  const all = await repository.getAllProjectAlbumItems(userId, projectId);
  const byId = new Map(all.map((item) => [item.id, item]));
  return ids.map((id) => {
    const item = byId.get(id);
    if (!item) throw new RawPurgeError(`Album item "${id}" not found`, 404, 'item_not_found');
    return item;
  });
}

/** Sort items in scope into those that can lose their original and those that keep it, without touching storage. */
async function planCandidates(deps: Deps, userId: string, items: AlbumItem[]) {
  const bucket = deps.storage.getBucketName();
  const unsettled = await deps.repository.getUnsettledJobMediaText(userId);
  const usedByUnsettledJob = (key: string) => unsettled.some((text) => text.includes(key));

  const skipped: Partial<Record<RawPurgeSkipReason, number>> = {};
  const candidates: Candidate[] = [];
  for (const item of items) {
    if (item.rawPurgedAt) {
      count(skipped, 'already_purged');
      continue;
    }
    const rawKey = stripToKey(item.imageUrl, bucket);
    const rawExt = rawKey ? extensionOf(rawKey) : '';
    // Originals are replaced and deleted, so only the account's own files qualify.
    if (!rawKey || !isOwnStorageKey(userId, rawKey) || !IMAGE_EXTENSIONS.has(rawExt) || item.textContent) {
      count(skipped, 'not_image');
      continue;
    }
    const optimizedValue = stripToKey(item.optimizedUrl, bucket);
    const optimizedKey = optimizedValue && isOwnStorageKey(userId, optimizedValue) ? optimizedValue : undefined;
    if (usedByUnsettledJob(rawKey) || (optimizedKey && usedByUnsettledJob(optimizedKey))) {
      count(skipped, 'in_use');
      continue;
    }
    const targetKey = JPEG_EXTENSIONS.has(rawExt) ? rawKey : `${rawKey.slice(0, -(rawExt.length + 1))}.jpg`;
    candidates.push({
      item,
      rawKey,
      optimizedKey: optimizedKey !== rawKey ? optimizedKey : undefined,
      targetKey,
      rawExt,
    });
  }
  return { candidates, skipped };
}

export async function previewRawPurge(deps: Deps, userId: string, projectId: string, scope: RawPurgeScope): Promise<RawPurgePreview> {
  const items = await resolveScope(deps, userId, projectId, scope);
  const { candidates, skipped } = await planCandidates(deps, userId, items);
  const [exportInProgress, latestBundle] = await Promise.all([
    deps.repository.hasActiveProjectExport(userId, projectId),
    deps.repository.getLatestProjectBundle(userId, projectId),
  ]);
  return {
    eligible: candidates.length,
    // With an optimized copy the original's whole size goes; without one, a
    // copy is made first, so this is an upper bound.
    savedBytes: candidates.reduce((sum, candidate) => sum + (candidate.item.size ?? 0), 0),
    skipped,
    exportInProgress,
    latestBundle,
  };
}

/**
 * Delete the full-size originals of image items, keeping each one's optimized
 * copy as its only file. The copy is written as `<name>.jpg` (over the
 * original when that already was a JPEG), the row and its job are repointed
 * there, every stored reference to the old keys is rewritten, and only then
 * are the original and the `.opt.jpg` removed.
 */
export async function purgeRawImages(deps: Deps, userId: string, projectId: string, scope: RawPurgeScope): Promise<RawPurgeResult> {
  const { repository, storage } = deps;
  const bucket = storage.getBucketName();

  const items = await resolveScope(deps, userId, projectId, scope);
  if (await repository.hasActiveProjectExport(userId, projectId)) {
    throw new RawPurgeError('An export of this project is still running. Try again once it finishes.', 409, 'export_in_progress');
  }

  const planned = await planCandidates(deps, userId, items);
  const skipped = planned.skipped;

  // A PNG or WebP original becomes `<name>.jpg`, which must be free: not a
  // file another item uses, not claimed twice here, not already stored.
  const allItems = await repository.getAllProjectAlbumItems(userId, projectId);
  const keyOwners = new Map<string, string>();
  for (const item of allItems) {
    for (const value of [item.imageUrl, item.thumbnailUrl, item.optimizedUrl]) {
      const key = stripToKey(value, bucket);
      if (isStoredKey(key)) keyOwners.set(key.toLowerCase(), item.id);
    }
  }
  const claimed = new Set<string>();
  const renaming: Candidate[] = [];
  let candidates: Candidate[] = [];
  for (const candidate of planned.candidates) {
    if (candidate.targetKey === candidate.rawKey) {
      candidates.push(candidate);
      continue;
    }
    const lower = candidate.targetKey.toLowerCase();
    const owner = keyOwners.get(lower);
    if ((owner && owner !== candidate.item.id) || claimed.has(lower)) {
      count(skipped, 'name_taken');
      continue;
    }
    claimed.add(lower);
    renaming.push(candidate);
  }
  const stored = await mapWithConcurrency(renaming, PROBE_CONCURRENCY, (candidate) => storage.exists(candidate.targetKey));
  renaming.forEach((candidate, index) => {
    if (stored[index]) count(skipped, 'name_taken');
    else candidates.push(candidate);
  });
  candidates = candidates.sort((a, b) => a.item.createdAt - b.item.createdAt);

  const jobIds = Array.from(new Set(candidates.map((candidate) => candidate.item.jobId).filter(Boolean)));
  const jobs = jobIds.length > 0 ? await repository.getProjectJobsByIds(userId, projectId, jobIds) : [];
  const jobById = new Map<string, Job>(jobs.map((job) => [job.id, job]));

  const failed: RawPurgeResult['failed'] = [];
  const updatedById = new Map<string, AlbumItem>();
  /** Old key → the JPEG that replaces it, for every reference rewrite. */
  const replacedKeys = new Map<string, string>();
  /** Old objects to remove once nothing points at them. */
  const leftovers: string[] = [];
  let savedBytes = 0;

  const purgeOne = async (candidate: Candidate) => {
    const { item, rawKey, optimizedKey, targetKey, rawExt } = candidate;

    let rawBuffer: Buffer | undefined;
    const readRaw = async () => (rawBuffer ??= await storage.read(rawKey));
    if (!JPEG_EXTENSIONS.has(rawExt) && (await hasTransparency(await readRaw()))) {
      count(skipped, 'transparent');
      return;
    }

    // Put the optimized copy where the item's file will be.
    let newSize: number | undefined;
    let copied = false;
    if (optimizedKey) {
      try {
        await storage.copy(optimizedKey, targetKey);
        copied = true;
        newSize = item.optimizedSize ?? (await storage.getSize(targetKey));
      } catch (e) {
        if (!isMissingObjectError(e)) throw e;
      }
    }
    if (!copied) {
      const optimized = await generateOptimized(await readRaw());
      await storage.save(targetKey, optimized, 'image/jpeg');
      newSize = optimized.length;
    }
    if (newSize == null) throw new Error('Could not read the size of the kept copy');

    const saved = await repository.markAlbumItemRawPurged(userId, projectId, item.id, {
      imageUrl: targetKey,
      size: newSize,
      ifImageUrl: item.imageUrl,
    });
    if (saved === null) {
      if (targetKey !== rawKey) await storage.delete(targetKey).catch(() => undefined);
      throw new Error('The item changed or was removed during the purge');
    }
    // The full-size Ultra HDR gain map went with the original. It is named
    // only by the item's HDR row, so it can go now.
    for (const key of saved) await storage.delete(key).catch(() => undefined);

    const job = item.jobId ? jobById.get(item.jobId) : undefined;
    if (job && job.status !== 'processing' && stripToKey(job.imageUrl, bucket) === rawKey) {
      try {
        await repository.updateJob(userId, projectId, job.id, {
          imageUrl: targetKey,
          optimizedUrl: targetKey,
          size: newSize,
          optimizedSize: newSize,
        } as Partial<Job>);
      } catch (e) {
        console.warn(`[album-raw-purge] Could not repoint job ${job.id} after purging album item ${item.id}:`, e);
      }
    }

    if (targetKey !== rawKey) {
      replacedKeys.set(rawKey, targetKey);
      leftovers.push(rawKey);
    }
    if (optimizedKey && optimizedKey !== targetKey) {
      replacedKeys.set(optimizedKey, targetKey);
      leftovers.push(optimizedKey);
    }
    savedBytes += (item.size ?? 0) + (item.optimizedSize ?? 0) - newSize;
    updatedById.set(item.id, {
      ...item,
      imageUrl: targetKey,
      optimizedUrl: undefined,
      size: newSize,
      optimizedSize: undefined,
      format: 'jpeg',
      rawPurgedAt: Date.now(),
    });
  };

  await mapWithConcurrency(candidates, PURGE_CONCURRENCY, async (candidate) => {
    try {
      await purgeOne(candidate);
    } catch (e) {
      failed.push({ id: candidate.item.id, error: e instanceof Error ? e.message : String(e) });
    }
  });

  if (replacedKeys.size > 0) {
    let rewritten = true;
    const replace = (value: string) => {
      const key = stripToKey(value, bucket);
      return key ? replacedKeys.get(key) : undefined;
    };
    const directories = new Set(Array.from(replacedKeys.keys(), directoryOf));
    for (const directory of directories) {
      try {
        await repository.rewriteMediaReferences(userId, directory, replace);
      } catch (e) {
        rewritten = false;
        console.warn(`[album-raw-purge] Could not rewrite references under ${directory}; keeping the old files:`, e);
      }
    }
    if (rewritten) await removeUnreferenced(deps, userId, projectId, leftovers);
  }

  return {
    purged: updatedById.size,
    savedBytes: Math.max(0, savedBytes),
    skipped,
    failed,
    updatedAlbumItems: Array.from(updatedById.values()),
  };
}

/** Delete the old objects that nothing in the project, its jobs or its trash still names. */
async function removeUnreferenced(deps: Deps, userId: string, projectId: string, keys: string[]) {
  const { repository, storage } = deps;
  const bucket = storage.getBucketName();
  const [workflow, jobs, album, trash] = await Promise.all([
    repository.getProjectWorkflow(userId, projectId),
    repository.getProjectJobs(userId, projectId, { includeWorkflowSnapshot: true }),
    repository.getAllProjectAlbumItems(userId, projectId),
    repository.getTrashItems(userId),
  ]);
  const referenced = new Set<string>();
  const keep = (value?: string) => {
    const key = stripToKey(value, bucket);
    if (key) referenced.add(key);
  };
  const keepAll = (values?: string[]) => (values || []).forEach(keep);
  for (const item of workflow) {
    keep(item.value);
    keep(item.thumbnailUrl);
    keep(item.optimizedUrl);
  }
  for (const job of jobs) {
    keep(job.imageUrl);
    keep(job.thumbnailUrl);
    keep(job.optimizedUrl);
    keepAll(job.imageContexts);
    for (const step of job.workflowSnapshot || []) {
      keep(step.value);
      keep(step.thumbnailUrl);
      keep(step.optimizedUrl);
    }
  }
  for (const item of [...album, ...trash]) {
    keep(item.imageUrl);
    keep(item.thumbnailUrl);
    keep(item.optimizedUrl);
    keepAll(item.imageContexts);
  }
  const deletable = Array.from(new Set(keys)).filter((key) => !referenced.has(key));
  await mapWithConcurrency(deletable, PROBE_CONCURRENCY, (key) => storage.delete(key).catch((e) => {
    console.warn(`[album-raw-purge] Could not delete ${key}:`, e);
  }));
}
