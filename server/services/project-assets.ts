import type { PrismaClient } from '@prisma/client';
import type {
  ProjectAssetEntry,
  ProjectAssetKind,
  ProjectAssetSort,
  ProjectAssetSource,
  ProjectAssetsResponse,
  ProjectAssetsSummary,
  ProjectAssetVariant,
  ProjectAssetVariantRole,
} from '../../src/types';
import type { IRepository } from '../db/repository';
import type { S3Storage } from '../storage/s3-storage';
import { stripToKey } from '../utils/storage-keys';

const CACHE_TTL_MS = 30_000;

const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'heic', 'heif', 'bmp', 'svg']);
const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'mkv', 'm4v', 'avi']);
const AUDIO_EXTS = new Set(['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac', 'opus']);

export function inferAssetKind(key: string): ProjectAssetKind {
  const base = (key.split('?')[0].split('/').pop() || '').toLowerCase();
  const dot = base.lastIndexOf('.');
  const ext = dot >= 0 ? base.slice(dot + 1) : '';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  return 'other';
}

function projectStoragePrefix(userId: string, projectId: string): string {
  const safeProjectId = projectId.replace(/[^a-zA-Z0-9-_]/g, '_');
  return `${userId}/${safeProjectId}/`;
}

function basename(key: string): string {
  return key.split('/').pop() || key;
}

interface AssetSnapshot {
  scannedAt: number;
  summary: ProjectAssetsSummary;
  entries: ProjectAssetEntry[];
  referencedKeys: Set<string>;
  objectSizes: Map<string, number>;
  objectModified: Map<string, number | undefined>;
}

const snapshotCache = new Map<string, AssetSnapshot>();
/** Snapshots hold every object key of a project, so only a few recent ones are kept. */
const MAX_CACHED_SNAPSHOTS = 20;

function cacheSnapshot(key: string, snap: AssetSnapshot): void {
  const now = Date.now();
  for (const [cachedKey, cached] of snapshotCache) {
    if (now - cached.scannedAt >= CACHE_TTL_MS) snapshotCache.delete(cachedKey);
  }
  // Re-inserting moves the key to the end, so the oldest scans are dropped first.
  snapshotCache.delete(key);
  snapshotCache.set(key, snap);
  while (snapshotCache.size > MAX_CACHED_SNAPSHOTS) {
    const oldest = snapshotCache.keys().next().value;
    if (oldest === undefined) break;
    snapshotCache.delete(oldest);
  }
}
const inflightScans = new Map<string, Promise<AssetSnapshot>>();

function cacheKey(userId: string, projectId: string): string {
  return `${userId}\x00${projectId}`;
}

export function invalidateProjectAssetsCache(userId: string, projectId: string): void {
  snapshotCache.delete(cacheKey(userId, projectId));
}

/** `name.thumb.jpg` and `name.opt.jpg` are the copies stored beside `name.png`. */
const COPY_NAME = /^(.+)\.(thumb|opt)\.[^./]+$/;

/**
 * The entries a workflow item can take. Files a recycle bin item holds are left
 * out, since deleting that item for good deletes them. An unused thumbnail or
 * optimized copy joins the file it was made from instead of standing beside it.
 */
function pickableEntries(entries: ProjectAssetEntry[]): ProjectAssetEntry[] {
  const originals = new Set(entries.filter((entry) => !COPY_NAME.test(entry.primaryKey)).map((entry) => entry.primaryKey.replace(/\.[^./]+$/, '')));
  const copies = new Map<string, ProjectAssetVariant[]>();
  const kept: ProjectAssetEntry[] = [];
  for (const entry of entries) {
    const match = entry.status === 'unused' ? COPY_NAME.exec(entry.primaryKey) : null;
    if (match && originals.has(match[1])) {
      const role = match[2] === 'thumb' ? 'thumbnail' : 'optimized';
      copies.set(match[1], [...(copies.get(match[1]) ?? []), { key: entry.primaryKey, role, size: entry.totalSize }]);
    } else if (!entry.sources.includes('trash')) {
      kept.push(entry);
    }
  }
  return kept.map((entry) => {
    const own = copies.get(entry.primaryKey.replace(/\.[^./]+$/, ''));
    if (!own || entry.previewKey !== entry.primaryKey) return entry;
    const preview = own.find((copy) => copy.role === 'thumbnail') ?? own[0];
    return { ...entry, previewKey: preview.key, variantKeys: [...entry.variantKeys, ...own] };
  });
}

interface PendingAssetRef {
  source: ProjectAssetSource;
  role: ProjectAssetVariantRole;
  key: string;
}

function collectWorkflowSnapshotRefs(snapshot: unknown, add: (value: unknown, role: ProjectAssetVariantRole) => void): void {
  if (!Array.isArray(snapshot)) return;
  for (const raw of snapshot) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    if (item.type === 'image' || item.type === 'video' || item.type === 'audio') {
      add(item.value, 'original');
      add(item.thumbnailUrl, 'thumbnail');
      add(item.optimizedUrl, 'optimized');
    }
  }
}

export class ProjectAssetsService {
  constructor(
    private readonly repository: IRepository,
    private readonly storage: S3Storage,
    private readonly prisma: PrismaClient,
  ) {}

  private normalizeKey(value: unknown, bucket: string): string | null {
    if (typeof value !== 'string' || !value.trim()) return null;
    const trimmed = value.trim();
    if (trimmed.startsWith('data:')) return null;
    const key = stripToKey(trimmed, bucket);
    if (!key || key.startsWith('http://') || key.startsWith('https://') || key.startsWith('data:')) return null;
    return key;
  }

  private async computeSnapshot(userId: string, projectId: string): Promise<AssetSnapshot> {
    const projectPrefix = projectStoragePrefix(userId, projectId);
    const bucket = this.storage.getBucketName();

    const [objects, workflow, jobs, albumPage, allTrash, hdrRows] = await Promise.all([
      this.storage.listObjectsWithMetadata(projectPrefix),
      this.repository.getProjectWorkflow(userId, projectId),
      // Must include workflowSnapshot so "Reuse workflow" media is never flagged as unused.
      this.repository.getProjectJobs(userId, projectId, { includeWorkflowSnapshot: true }),
      this.repository.getProjectAlbum(userId, projectId, { limit: 999999 }),
      this.repository.getTrashItems(userId),
      this.prisma.albumItemHdr.findMany({
        where: { userId, projectId },
        select: { albumItemId: true, gainMapKey: true, optGainMapKey: true, gainMapSize: true, optGainMapSize: true },
      }),
    ]);

    const objectSizes = new Map<string, number>();
    const objectModified = new Map<string, number | undefined>();
    for (const obj of objects) {
      objectSizes.set(obj.key, obj.size ?? 0);
      objectModified.set(obj.key, obj.lastModified?.getTime());
    }

    const hdrByAlbumItem = new Map<string, { gainMapKey?: string | null; optGainMapKey?: string | null; gainMapSize: number; optGainMapSize: number }>();
    const hdrKeySet = new Set<string>();
    const hdrSizeByKey = new Map<string, number>();
    for (const row of hdrRows) {
      const gmSize = Number(row.gainMapSize ?? 0);
      const optGmSize = Number(row.optGainMapSize ?? 0);
      hdrByAlbumItem.set(row.albumItemId, {
        gainMapKey: row.gainMapKey,
        optGainMapKey: row.optGainMapKey,
        gainMapSize: gmSize,
        optGainMapSize: optGmSize,
      });
      if (row.gainMapKey) {
        hdrKeySet.add(row.gainMapKey);
        hdrSizeByKey.set(row.gainMapKey, gmSize);
      }
      if (row.optGainMapKey) {
        hdrKeySet.add(row.optGainMapKey);
        hdrSizeByKey.set(row.optGainMapKey, optGmSize);
      }
    }

    const referencedKeys = new Set<string>();
    const logicalMap = new Map<string, {
      id: string;
      primaryKey: string;
      previewKey: string;
      sources: Set<ProjectAssetSource>;
      refCounts: Record<ProjectAssetSource, number>;
      variants: Map<string, ProjectAssetVariantRole>;
      links: { albumItemId?: string; workflowItemId?: string; trashItemId?: string };
    }>();
    // Every key any entry lists as a variant, so a key's membership is one lookup.
    const allVariantKeys = new Set<string>();

    const recordEntity = (
      entityId: string,
      primaryKey: string,
      previewKey: string,
      refs: PendingAssetRef[],
      links: { albumItemId?: string; workflowItemId?: string; trashItemId?: string },
    ) => {
      const existing = logicalMap.get(entityId);
      const entry = existing ?? {
        id: entityId,
        primaryKey,
        previewKey,
        sources: new Set<ProjectAssetSource>(),
        refCounts: { workflow: 0, album: 0, jobs: 0, trash: 0 },
        variants: new Map<string, ProjectAssetVariantRole>(),
        links: {},
      };
      for (const ref of refs) {
        referencedKeys.add(ref.key);
        entry.sources.add(ref.source);
        entry.refCounts[ref.source] += 1;
        if (!entry.variants.has(ref.key) || ref.role === 'original') {
          entry.variants.set(ref.key, ref.role);
        }
        allVariantKeys.add(ref.key);
      }
      if (links.albumItemId && !entry.links.albumItemId) entry.links.albumItemId = links.albumItemId;
      if (links.workflowItemId && !entry.links.workflowItemId) entry.links.workflowItemId = links.workflowItemId;
      if (links.trashItemId && !entry.links.trashItemId) entry.links.trashItemId = links.trashItemId;
      logicalMap.set(entityId, entry);
    };

    // Map primaryKey -> logical entityId so shared references collapse cleanly into one entry.
    const entityByPrimaryKey = new Map<string, string>();
    const registerRefs = (
      preferredId: string,
      primaryRaw: unknown,
      previewRaw: unknown,
      extra: Array<{ value: unknown; role: ProjectAssetVariantRole }>,
      source: ProjectAssetSource,
      links: { albumItemId?: string; workflowItemId?: string; trashItemId?: string },
    ) => {
      const primaryKey = this.normalizeKey(primaryRaw, bucket);
      const refs: PendingAssetRef[] = [];
      const add = (value: unknown, role: ProjectAssetVariantRole) => {
        const key = this.normalizeKey(value, bucket);
        if (key) refs.push({ source, role, key });
      };
      if (primaryKey) refs.push({ source, role: 'original', key: primaryKey });
      for (const item of extra) add(item.value, item.role);
      if (refs.length === 0) return;
      const rootKey = primaryKey ?? refs[0].key;
      const previewKey = this.normalizeKey(previewRaw, bucket) ?? rootKey;
      const entityId = entityByPrimaryKey.get(rootKey) ?? preferredId;
      entityByPrimaryKey.set(rootKey, entityId);
      recordEntity(entityId, rootKey, previewKey, refs, links);
    };

    // 1. Album items (+ HDR gain maps)
    for (const item of albumPage.items) {
      const hdr = hdrByAlbumItem.get(item.id);
      const extra: Array<{ value: unknown; role: ProjectAssetVariantRole }> = [
        { value: item.thumbnailUrl, role: 'thumbnail' },
        { value: item.optimizedUrl, role: 'optimized' },
      ];
      if (hdr?.gainMapKey) extra.push({ value: hdr.gainMapKey, role: 'hdr_gainmap' });
      if (hdr?.optGainMapKey) extra.push({ value: hdr.optGainMapKey, role: 'hdr_gainmap' });
      registerRefs(
        `album:${item.id}`,
        item.imageUrl,
        item.thumbnailUrl || item.optimizedUrl || item.imageUrl,
        extra,
        'album',
        { albumItemId: item.id },
      );
      for (const ctx of [...(item.imageContexts ?? []), ...(item.videoContexts ?? []), ...(item.audioContexts ?? [])]) {
        const key = this.normalizeKey(ctx, bucket);
        if (key) referencedKeys.add(key);
      }
    }

    // 2. Workflow items
    for (const item of workflow) {
      if (item.type !== 'image' && item.type !== 'video' && item.type !== 'audio') continue;
      registerRefs(
        `workflow:${item.id}`,
        item.value,
        item.thumbnailUrl || item.optimizedUrl || item.value,
        [
          { value: item.thumbnailUrl, role: 'thumbnail' },
          { value: item.optimizedUrl, role: 'optimized' },
        ],
        'workflow',
        { workflowItemId: item.id },
      );
    }

    // 3. Trash items belonging to this project (+ trash hdr gain maps)
    for (const item of allTrash) {
      if (item.projectId !== projectId) continue;
      const trashHdr = (item as any).hdr as { gainMapKey?: string | null; optGainMapKey?: string | null; gainMapSize?: number; optGainMapSize?: number } | undefined;
      const extra: Array<{ value: unknown; role: ProjectAssetVariantRole }> = [
        { value: item.thumbnailUrl, role: 'thumbnail' },
        { value: item.optimizedUrl, role: 'optimized' },
      ];
      if (trashHdr?.gainMapKey) {
        extra.push({ value: trashHdr.gainMapKey, role: 'hdr_gainmap' });
        hdrKeySet.add(trashHdr.gainMapKey);
        if (!hdrSizeByKey.has(trashHdr.gainMapKey)) hdrSizeByKey.set(trashHdr.gainMapKey, Number(trashHdr.gainMapSize ?? 0));
      }
      if (trashHdr?.optGainMapKey) {
        extra.push({ value: trashHdr.optGainMapKey, role: 'hdr_gainmap' });
        hdrKeySet.add(trashHdr.optGainMapKey);
        if (!hdrSizeByKey.has(trashHdr.optGainMapKey)) hdrSizeByKey.set(trashHdr.optGainMapKey, Number(trashHdr.optGainMapSize ?? 0));
      }
      registerRefs(
        `trash:${item.id}`,
        item.imageUrl,
        item.thumbnailUrl || item.optimizedUrl || item.imageUrl,
        extra,
        'trash',
        { trashItemId: item.id },
      );
    }

    // 4. Jobs (including workflowSnapshot and comfyInputs)
    for (const job of jobs) {
      registerRefs(
        `job:${job.id}`,
        job.imageUrl,
        job.thumbnailUrl || job.optimizedUrl || job.imageUrl,
        [
          { value: job.thumbnailUrl, role: 'thumbnail' },
          { value: job.optimizedUrl, role: 'optimized' },
        ],
        'jobs',
        {},
      );
      for (const ctx of [...(job.imageContexts ?? []), ...(job.videoContexts ?? []), ...(job.audioContexts ?? [])]) {
        const key = this.normalizeKey(ctx, bucket);
        if (key) referencedKeys.add(key);
      }
      collectWorkflowSnapshotRefs(job.workflowSnapshot, (value) => {
        const key = this.normalizeKey(value, bucket);
        if (key) referencedKeys.add(key);
      });
      if (Array.isArray(job.comfyInputs)) {
        for (const input of job.comfyInputs) {
          if (input && input.kind !== 'text') {
            const key = this.normalizeKey(input.value, bucket);
            if (key) referencedKeys.add(key);
          }
        }
      }
    }

    // Include context-only keys that exist inside projectPrefix so they never falsely appear unused.
    for (const key of referencedKeys) {
      if (!key.startsWith(projectPrefix)) continue;
      if (!objectSizes.has(key)) continue;
      if (entityByPrimaryKey.has(key)) continue;
      if (allVariantKeys.has(key)) continue;
      recordEntity(`ref:${key}`, key, key, [{ source: 'jobs', role: 'other', key }], {});
    }

    const entries: ProjectAssetEntry[] = [];
    const bySourceBytes = { album: 0, workflowAndJobs: 0, trash: 0, hdr: 0 };
    const countedBytesKeys = new Set<string>();
    let inUseBytes = 0;

    for (const item of logicalMap.values()) {
      const variantKeys: ProjectAssetVariant[] = [];
      let totalSize = 0;
      let hasLocal = false;
      let lastModified: number | undefined;

      for (const [key, role] of item.variants.entries()) {
        const isLocal = key.startsWith(projectPrefix);
        const isHdr = hdrKeySet.has(key);
        if (isLocal || isHdr) hasLocal = true;
        const size = isLocal ? (objectSizes.get(key) ?? 0) : isHdr ? (hdrSizeByKey.get(key) ?? 0) : 0;
        if (isLocal || isHdr) {
          variantKeys.push({ key, role, size });
          if (!countedBytesKeys.has(key)) {
            countedBytesKeys.add(key);
            inUseBytes += size;
            if (isHdr) bySourceBytes.hdr += size;
            else if (item.sources.has('album')) bySourceBytes.album += size;
            else if (item.sources.has('trash')) bySourceBytes.trash += size;
            else bySourceBytes.workflowAndJobs += size;
          }
          totalSize += size;
        } else {
          variantKeys.push({ key, role, size: 0 });
        }
        const lm = objectModified.get(key);
        if (lm !== undefined && (lastModified === undefined || lm > lastModified)) lastModified = lm;
      }

      entries.push({
        id: item.id,
        status: 'in_use',
        sources: [...item.sources],
        refCounts: item.refCounts,
        kind: inferAssetKind(item.primaryKey),
        name: basename(item.primaryKey),
        primaryKey: item.primaryKey,
        previewKey: item.previewKey,
        variantKeys,
        totalSize,
        lastModified,
        external: !hasLocal,
        links: Object.keys(item.links).length > 0 ? item.links : undefined,
      });
    }

    // 5. Unused: exact single S3 object keys under projectPrefix not in referencedKeys.
    let unusedBytes = 0;
    let unusedCount = 0;
    for (const obj of objects) {
      if (referencedKeys.has(obj.key)) continue;
      const size = obj.size ?? 0;
      unusedBytes += size;
      unusedCount += 1;
      entries.push({
        id: `unused:${obj.key}`,
        status: 'unused',
        sources: [],
        refCounts: { workflow: 0, album: 0, jobs: 0, trash: 0 },
        kind: inferAssetKind(obj.key),
        name: basename(obj.key),
        primaryKey: obj.key,
        previewKey: obj.key,
        variantKeys: [{ key: obj.key, role: 'original', size }],
        totalSize: size,
        lastModified: obj.lastModified?.getTime(),
      });
    }

    const inUseCount = entries.length - unusedCount;
    const summary: ProjectAssetsSummary = {
      totalAssets: entries.length,
      inUseCount,
      unusedCount,
      totalBytes: inUseBytes + unusedBytes,
      inUseBytes,
      unusedBytes,
      bySourceBytes,
    };

    return {
      scannedAt: Date.now(),
      summary,
      entries,
      referencedKeys,
      objectSizes,
      objectModified,
    };
  }

  async getSnapshot(userId: string, projectId: string, forceRefresh = false): Promise<AssetSnapshot> {
    const key = cacheKey(userId, projectId);
    if (!forceRefresh) {
      const cached = snapshotCache.get(key);
      if (cached && Date.now() - cached.scannedAt < CACHE_TTL_MS) {
        return cached;
      }
    }
    const existing = inflightScans.get(key);
    if (existing && !forceRefresh) return existing;

    const promise = this.computeSnapshot(userId, projectId)
      .then((snap) => {
        cacheSnapshot(key, snap);
        return snap;
      })
      .finally(() => {
        if (inflightScans.get(key) === promise) inflightScans.delete(key);
      });
    inflightScans.set(key, promise);
    return promise;
  }

  async listAssets(
    userId: string,
    projectId: string,
    options: {
      tab?: 'all' | 'in_use' | 'unused';
      source?: ProjectAssetSource;
      kind?: ProjectAssetKind;
      q?: string;
      sort?: ProjectAssetSort;
      /** Lists what a workflow item can take: see `pickableEntries`. */
      pickable?: boolean;
      page?: number;
      limit?: number;
      refresh?: boolean;
    } = {},
  ): Promise<ProjectAssetsResponse> {
    const snap = await this.getSnapshot(userId, projectId, Boolean(options.refresh));
    const q = options.q?.trim().toLowerCase();

    let filtered = (options.pickable ? pickableEntries(snap.entries) : snap.entries).filter((entry) => {
      if (options.tab === 'in_use' && entry.status !== 'in_use') return false;
      if (options.tab === 'unused' && entry.status !== 'unused') return false;
      if (options.source && !entry.sources.includes(options.source)) return false;
      if (options.kind && entry.kind !== options.kind) return false;
      if (q && !entry.name.toLowerCase().includes(q) && !entry.primaryKey.toLowerCase().includes(q)) return false;
      return true;
    });

    const sort = options.sort ?? 'size';
    filtered = [...filtered].sort((a, b) => {
      if (sort === 'newest') return (b.lastModified ?? 0) - (a.lastModified ?? 0);
      if (sort === 'oldest') return (a.lastModified ?? 0) - (b.lastModified ?? 0);
      if (sort === 'name') return a.name.localeCompare(b.name);
      if (sort === 'name-desc') return b.name.localeCompare(a.name);
      return b.totalSize - a.totalSize;
    });

    const page = Math.max(1, Math.floor(options.page ?? 1));
    const limit = Math.min(200, Math.max(1, Math.floor(options.limit ?? 48)));
    const total = filtered.length;
    const pages = Math.max(1, Math.ceil(total / limit));
    const slice = filtered.slice((page - 1) * limit, page * limit);

    // Only sign URLs for the visible page slice.
    const items = await Promise.all(
      slice.map(async (entry) => {
        const signable = (key: string) => key && !key.startsWith('http') && !key.startsWith('data:');
        const [previewUrl, primaryUrl] = await Promise.all([
          signable(entry.previewKey) ? this.storage.getPresignedUrl(entry.previewKey) : Promise.resolve(entry.previewKey),
          entry.primaryKey === entry.previewKey
            ? Promise.resolve(undefined)
            : signable(entry.primaryKey)
              ? this.storage.getPresignedUrl(entry.primaryKey)
              : Promise.resolve(entry.primaryKey),
        ]);
        return {
          ...entry,
          previewUrl,
          primaryUrl: primaryUrl ?? previewUrl,
        };
      }),
    );

    return {
      summary: snap.summary,
      items,
      total,
      page,
      pages,
      scannedAt: snap.scannedAt,
    };
  }

  /**
   * Permanently delete unreferenced S3 keys ONLY after freshly recomputing
   * referencedKeys from the database (never trusting cache or client state).
   */
  async deleteUnusedKeys(
    userId: string,
    projectId: string,
    rawKeys: string[],
  ): Promise<{ deletedKeys: string[]; skippedReferencedKeys: string[]; freedBytes: number }> {
    const projectPrefix = projectStoragePrefix(userId, projectId);
    const fresh = await this.computeSnapshot(userId, projectId);

    const uniqueKeys = Array.from(new Set(rawKeys.filter((k): k is string => typeof k === 'string' && k.length > 0)));
    const deletedKeys: string[] = [];
    const skippedReferencedKeys: string[] = [];
    let freedBytes = 0;

    for (const key of uniqueKeys) {
      if (!key.startsWith(projectPrefix) || key.includes('..')) {
        console.warn(`[Security] Attempt to delete S3 key outside project folder: ${key}`);
        skippedReferencedKeys.push(key);
        continue;
      }
      if (fresh.referencedKeys.has(key)) {
        skippedReferencedKeys.push(key);
        continue;
      }
      if (!fresh.objectSizes.has(key)) {
        continue;
      }
      await this.storage.delete(key);
      deletedKeys.push(key);
      freedBytes += fresh.objectSizes.get(key) ?? 0;
    }

    invalidateProjectAssetsCache(userId, projectId);
    return { deletedKeys, skippedReferencedKeys, freedBytes };
  }
}
