import sharp from 'sharp';
import { ZipArchive } from 'archiver';
import { PassThrough } from 'node:stream';
import { once } from 'node:events';
import crypto from 'crypto';
import { S3Storage } from '../storage/s3-storage';
import { AlbumItem } from '../../src/types';
import { IRepository } from '../db/repository';
import { UserRepository } from '../auth/user-repository';
import { getUserStorageUsage } from '../utils/storage-check';
import { isWatermarkableAlbumItem } from '../../src/lib/project-media';
import { applyPostWatermark, applyWatermarkToGainMap, watermarkExportFileName, type PostWatermarkConfig } from '../utils/watermark';
import { PROJECT_BUNDLE_MANIFEST_ENTRY } from '../services/project-bundle';
import type { PrismaClient } from '@prisma/client';
import { generateGainMapFromBuffer, packageUltraHdrBuffer } from '../services/ultra-hdr/engine';
import { hashUltraHdrParams, ultraHdrExportFileName, type UltraHdrGainMapMetadata, type UltraHdrParams } from '../services/ultra-hdr/constants';
import { savedUltraHdrParams } from '../services/ultra-hdr/saved-params';

// TTL helpers (Unix seconds)
const TTL_24H = () => Math.floor(Date.now() / 1000) + 86400;
const TTL_30D = () => Math.floor(Date.now() / 1000) + 30 * 86400;

/** Max concurrent export jobs running at the same time. */
const MAX_CONCURRENT_EXPORTS = 1;

/** Idle timeout per source stream — if no data for this long, abort. */
const IDLE_TIMEOUT_MS = 20_000;

/** Heartbeat interval for in-flight tasks. */
const HEARTBEAT_INTERVAL_MS = 10_000;

/**
 * A build that gets no file into the archive and no part to storage for this
 * long has stalled. Its heartbeat would keep it, and the one export slot,
 * taken forever, so it fails instead.
 */
const EXPORT_STALL_MS = 5 * 60_000;

/** How long a failed build waits for its aborted upload to unwind. */
const UPLOAD_UNWIND_MS = 30_000;

/** Reaper polling interval — how often to check for stuck tasks. */
const REAPER_INTERVAL_MS = 60_000;

/**
 * An archive younger than this is never treated as an orphan: its record is
 * written a moment after the upload finishes.
 */
const ORPHAN_MIN_AGE_MS = 10 * 60_000;

/** Key layouts in the export bucket: `[, owner, taskId?]`. */
const EXPORT_KEY = /^([^/]+)\/exports\/(?:([^/]+)\/)?[^/]+$/;
const IMPORT_KEY = /^([^/]+)\/project-imports\/([^/]+)\/[^/]+$/;
const COVER_KEY = /^([^/]+)\/gumroad-covers\/[^/]+\/[^/]+$/;

/**
 * An Ultra HDR JPEG with the watermark on it: the watermark is drawn on the
 * base image, and the gain map is held at no boost under it, so it looks the
 * same on HDR and SDR screens. When the gain map does not match the image's
 * proportions (an EXIF-rotated photo, say), the image goes out watermarked
 * without HDR rather than with a misplaced boost.
 */
export async function packageWatermarkedUltraHdr(
  source: Buffer,
  gainMap: Buffer,
  metadata: UltraHdrGainMapMetadata,
  watermark: PostWatermarkConfig,
  label: string,
  maxDimension?: number,
): Promise<{ buffer: Buffer; packagedAsHdr: boolean }> {
  const base = await applyPostWatermark(source, watermark, maxDimension ? { maxDimension } : undefined);
  const [baseMeta, gainMeta] = await Promise.all([sharp(base).metadata(), sharp(gainMap).metadata()]);
  const baseRatio = (baseMeta.width || 0) / (baseMeta.height || 1);
  const gainRatio = (gainMeta.width || 0) / (gainMeta.height || 1);
  if (!baseMeta.width || !gainMeta.width || Math.abs(baseRatio - gainRatio) > 0.02 * baseRatio) {
    console.warn(`[ExportManager] ${label}: gain map ${gainMeta.width}x${gainMeta.height} does not match image ${baseMeta.width}x${baseMeta.height}; exporting watermarked without Ultra HDR`);
    return { buffer: base, packagedAsHdr: false };
  }
  let sizedGainMap = gainMap;
  if (maxDimension && gainMeta.width > baseMeta.width && baseMeta.height) {
    sizedGainMap = await sharp(gainMap)
      .resize(baseMeta.width, baseMeta.height, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 100, chromaSubsampling: '4:4:4' })
      .toBuffer();
  }
  return {
    buffer: await packageUltraHdrBuffer(base, await applyWatermarkToGainMap(sizedGainMap, watermark), metadata),
    packagedAsHdr: true,
  };
}

/** Gumroad gets a one-hour link to a watermarked cover; after that the file is never read. */
const COVER_ORPHAN_AGE_MS = 60 * 60_000 + ORPHAN_MIN_AGE_MS;

/**
 * A bundle upload gets its import record only once it completes, so an
 * unfinished one looks the same live or dead: give it a day before calling it dead.
 */
const IMPORT_UPLOAD_ORPHAN_AGE_MS = 24 * 60 * 60_000;

/** Every archive the worker writes lives under this folder of its task. */
export function exportTaskPrefix(userId: string, taskId: string): string {
  return `${userId}/exports/${taskId}/`;
}

export type OrphanKind = 'export' | 'exportUpload' | 'import' | 'importUpload' | 'gumroadCover';

export interface OrphanArchive {
  /** Unique per entry: the key, plus the upload id for an unfinished upload. */
  id: string;
  kind: OrphanKind;
  key: string;
  /**
   * Set for a multipart upload that was never completed or aborted (cut off by
   * a restart): not a file yet, but its uploaded parts take up space.
   */
  uploadId?: string;
  /** The account whose export folder holds it. */
  userId: string;
  /** The archive's file name, the last part of its key. */
  name: string;
  size: number;
  lastModified: string;
}

/** Thrown inside a running export once its task has been deleted. */
class ExportCancelledError extends Error {
  constructor(taskId: string) {
    super(`Export ${taskId} was deleted`);
    this.name = 'ExportCancelledError';
  }
}

/**
 * What a failed export tells its user. Never blank: an unreachable host fails
 * with an AggregateError whose own message is empty.
 */
function failureReason(err: any): string {
  const nested = Array.isArray(err?.errors) ? err.errors.find((e: any) => e?.message)?.message : undefined;
  return err?.message || nested || err?.code || err?.name || 'Unknown error';
}

/** Names the file an error came from, as it is called inside the archive. */
function fileError(fileName: string, err: unknown): Error {
  return new Error(`${fileName}: ${failureReason(err)}`, { cause: err });
}

type ExportAssetVersion = 'raw' | 'optimized';

/**
 * One archive entry. Album exports pass real AlbumItems; project-bundle
 * exports pass synthetic ones whose `exportName` pins the path inside the zip
 * so the manifest and the archive can never disagree.
 */
export type ExportItem = AlbumItem & { exportName?: string };

export interface ExportTask {
  id: string;
  projectId?: string;
  projectName: string;
  packageName?: string;
  status: 'pending' | 'processing' | 'completed' | 'failed';
  current: number;
  total: number;
  size?: number;
  /** S3 key in the export bucket — presigned URL is generated on read */
  s3Key?: string;
  /** Presigned download URL — only populated when returned to the client */
  downloadUrl?: string;
  exportVersion?: ExportAssetVersion;
  includeUltraHdr?: boolean;
  watermarkSettings?: PostWatermarkConfig | null;
  maxDimension?: number;
  watermarked?: boolean;
  watermarkedCount?: number;
  skippedWatermarkCount?: number;
  error?: string;
  createdAt: number;
  ttl?: number;
}

export function resolveExportSource(
  item: AlbumItem,
  version: ExportAssetVersion,
  preserveOriginalForNonImage = false,
) {
  if (preserveOriginalForNonImage && !isWatermarkableAlbumItem(item)) {
    return {
      key: item.imageUrl,
      size: item.size,
    };
  }
  if (version === 'optimized' && item.optimizedUrl) {
    return {
      key: item.optimizedUrl,
      size: item.optimizedSize ?? item.size,
    };
  }

  return {
    key: item.imageUrl,
    size: item.size,
  };
}

/** Only still images get an Ultra HDR gain map; video, audio and GIF pass through unchanged. */
function isHdrStillImage(item: AlbumItem, key: string): boolean {
  const format = typeof item.format === 'string' ? item.format.toLowerCase() : '';
  if (format) return ['jpeg', 'jpg', 'png', 'webp'].includes(format);
  return /\.(jpe?g|png|webp)$/i.test(key.split('?')[0]);
}

/** Characters no common filesystem accepts in a file or folder name. */
const UNSAFE_FILENAME_CHARS = /[\u0000-\u001f\u007f/\\:*?"<>|]/g;
const MAX_ARCHIVE_BASE_LENGTH = 150;

/**
 * The archive's file name exactly as the user typed it, with `.zip`. The
 * media sits at the root of the archive, so this name is also the folder an
 * unzip tool extracts into; only characters a filesystem rejects are removed.
 */
export function archiveFileName(value: string | undefined, fallbackBase = 'Album'): string {
  const base = (value || '')
    .trim()
    .replace(/\.zip$/i, '')
    .replace(UNSAFE_FILENAME_CHARS, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.]+|[\s.]+$/g, '')
    .slice(0, MAX_ARCHIVE_BASE_LENGTH)
    .trim();
  if (base) return `${base}.zip`;
  return fallbackBase ? archiveFileName(fallbackBase, '') : 'Album.zip';
}

/** ASCII-only form of a name, for storage keys and old download clients. */
function asciiFileName(name: string): string {
  const base = name.replace(/\.zip$/i, '').replace(/[^a-zA-Z0-9-_]/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '');
  return `${base || 'Album'}.zip`;
}

/** Content-Disposition that keeps a non-ASCII file name intact (RFC 6266). */
export function attachmentDisposition(name: string): string {
  return `attachment; filename="${asciiFileName(name)}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}

export class ExportManager {
  private readonly workerId = crypto.randomUUID();
  private running = 0;
  private loopTimer: ReturnType<typeof setTimeout> | null = null;
  private reaperTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private repository: IRepository,
    private imageStorage: S3Storage,
    private exportStorage: S3Storage,
    private userRepository: UserRepository,
    private prisma?: PrismaClient
  ) {}

  // ─── Public API ───────────────────────────────────────────────────────────

  private normalizePackageName(value?: string, fallbackProjectName?: string): string {
    return archiveFileName(value, `${fallbackProjectName || 'Album'}_Album`);
  }

  /**
   * Insert a pending task row and return the taskId immediately.
   * The worker loop will pick it up and run it.
   */
  async startExport(
    userId: string,
    projectId: string | undefined,
    projectName: string,
    items: ExportItem[],
    packageName?: string,
    metadata: Record<string, unknown> = {}
  ): Promise<string> {
    const taskId = crypto.randomUUID();
    const now = Date.now();
    const normalizedPackageName = this.normalizePackageName(packageName, projectName);
    const taskData: ExportTask = {
      id: taskId,
      projectId,
      projectName,
      packageName: normalizedPackageName,
      status: 'pending',
      current: 0,
      total: items.length,
      createdAt: now,
    };

    await this.repository.saveExportTask(userId, taskId, taskData);

    // Store items list in the data blob so the worker can read them back
    await this.repository.saveExportTask(userId, taskId, {
      ...taskData,
      ...metadata,
      items,
    });

    // Kick the loop in case it's sleeping
    this.scheduleLoop(0);

    return taskId;
  }

  /** Fetch a single task and attach a fresh presigned URL if completed. */
  async getTask(userId: string, taskId: string): Promise<ExportTask | undefined> {
    const task = await this.repository.getExportTask(userId, taskId);
    if (!task) return undefined;
    return this.presignTask(task);
  }

  /**
   * Rename a finished archive. Its media sits at the archive root, so the new
   * name is also the folder it unzips into; nothing has to be rebuilt.
   */
  async renameTask(userId: string, taskId: string, name: string): Promise<ExportTask | undefined> {
    const task = await this.repository.getExportTask(userId, taskId);
    if (!task) return undefined;
    if (task.status !== 'completed') throw new Error('Only a finished export can be renamed');
    const packageName = this.normalizePackageName(name, task.projectName);
    await this.repository.saveExportTask(userId, taskId, { ...task, packageName });
    return this.presignTask({ ...task, packageName });
  }

  /** Attach a fresh presigned URL to any completed task that has an s3Key. */
  async presignTask(task: any): Promise<ExportTask> {
    if (task.status === 'completed' && task.s3Key) {
      try {
        const packageName = this.normalizePackageName(task.packageName, task.projectName);
        const downloadUrl = await this.exportStorage.getPresignedUrl(task.s3Key, 86400, {
          responseContentDisposition: attachmentDisposition(packageName),
          responseContentType: 'application/zip',
        });
        return { ...task, downloadUrl };
      } catch (e) {
        console.warn(`[ExportManager] Failed to presign ${task.s3Key}:`, e);
      }
    }
    return task;
  }

  // ─── Worker Loop ──────────────────────────────────────────────────────────

  /** Start the background claim loop and reaper. Call once at server startup. */
  startWorkerLoop(): void {
    this.scheduleLoop(0);
    this.reaperTimer = setInterval(() => this.reap(), REAPER_INTERVAL_MS);
    console.log(`[ExportManager] Worker loop started (worker=${this.workerId}, max=${MAX_CONCURRENT_EXPORTS})`);
  }

  stopWorkerLoop(): void {
    if (this.loopTimer) clearTimeout(this.loopTimer);
    if (this.reaperTimer) clearInterval(this.reaperTimer);
  }

  // ─── Archive cleanup ──────────────────────────────────────────────────────

  /**
   * Delete every stored file of one export: its task folder, plus `s3Key`
   * for archives from before exports had a folder of their own.
   */
  async removeTaskFiles(userId: string, taskId: string, s3Key?: string): Promise<void> {
    const prefix = exportTaskPrefix(userId, taskId);
    const keys = new Set(await this.exportStorage.listObjects(prefix));
    if (s3Key) keys.add(s3Key);
    for (const key of keys) {
      await this.exportStorage.delete(key);
    }
    // An upload cut off before it completed or aborted keeps its parts.
    for (const upload of await this.exportStorage.listMultipartUploads(prefix)) {
      await this.exportStorage.abortMultipartUpload(upload.key, upload.uploadId);
    }
  }

  /**
   * Files in the export bucket that nothing will ever use again, found by
   * comparing the bucket with the database — every account's, or one's:
   * - `export`: an archive no export record points to (deleted mid-build);
   * - `exportUpload`: an export upload that never finished (cut off by a
   *   restart) whose task is deleted or settled;
   * - `import`: an uploaded project bundle whose import is gone or finished;
   * - `importUpload`: a bundle upload that never finished, a day on — its
   *   record is only written once the upload completes, so age is the only sign;
   * - `gumroadCover`: a watermarked cover whose one-hour link has expired.
   * Anything else in the bucket is left alone.
   */
  async findOrphanArchives(userId?: string, now = Date.now()): Promise<OrphanArchive[]> {
    const [tasks, imports] = await Promise.all([
      this.repository.listExportTaskKeys(userId),
      this.repository.listProjectImportTaskKeys(userId),
    ]);
    const knownKeys = new Set(tasks.map((t) => t.s3Key).filter((k): k is string => !!k));
    const knownTasks = new Set(tasks.map((t) => `${t.userId}/${t.id}`));
    const liveTasks = new Set(tasks.filter((t) => t.status === 'pending' || t.status === 'processing').map((t) => `${t.userId}/${t.id}`));
    // The first exports sat flat in `exports/`, named `…_<first 8 of task id>.zip`,
    // and their records kept no key.
    const knownShortIds = new Set(tasks.map((t) => `${t.userId}/${t.id.slice(0, 8)}`));
    // A bundle is read only while its import is queued or running.
    const liveImports = new Set(imports.filter((t) => t.status === 'pending' || t.status === 'processing').map((t) => `${t.userId}/${t.id}`));

    const prefix = userId ? `${userId}/` : '';
    const age = (date: Date | undefined) => (date ? now - date.getTime() : 0);
    const entry = (kind: OrphanKind, key: string, owner: string, size: number, date: Date | undefined, uploadId?: string): OrphanArchive => ({
      id: uploadId ? `${key}#${uploadId}` : key,
      kind,
      key,
      uploadId,
      userId: owner,
      name: key.split('/').pop() || key,
      size,
      lastModified: (date ?? new Date(now)).toISOString(),
    });

    const orphans: OrphanArchive[] = [];
    for (const obj of await this.exportStorage.listObjectsWithMetadata(prefix)) {
      const exportMatch = EXPORT_KEY.exec(obj.key);
      if (exportMatch) {
        if (knownKeys.has(obj.key)) continue;
        const [, owner, taskId] = exportMatch;
        if (taskId && knownTasks.has(`${owner}/${taskId}`)) continue;
        const shortId = /_([0-9a-f]{8})\.zip$/i.exec(obj.key)?.[1];
        if (!taskId && shortId && knownShortIds.has(`${owner}/${shortId}`)) continue;
        if (age(obj.lastModified) < ORPHAN_MIN_AGE_MS) continue;
        orphans.push(entry('export', obj.key, owner, obj.size ?? 0, obj.lastModified));
        continue;
      }
      const importMatch = IMPORT_KEY.exec(obj.key);
      if (importMatch) {
        const [, owner, taskId] = importMatch;
        if (liveImports.has(`${owner}/${taskId}`) || age(obj.lastModified) < ORPHAN_MIN_AGE_MS) continue;
        orphans.push(entry('import', obj.key, owner, obj.size ?? 0, obj.lastModified));
        continue;
      }
      const coverMatch = COVER_KEY.exec(obj.key);
      if (coverMatch) {
        if (age(obj.lastModified) < COVER_ORPHAN_AGE_MS) continue;
        orphans.push(entry('gumroadCover', obj.key, coverMatch[1], obj.size ?? 0, obj.lastModified));
      }
    }

    for (const upload of await this.exportStorage.listMultipartUploads(prefix)) {
      let kind: OrphanKind | null = null;
      let owner = '';
      const exportMatch = EXPORT_KEY.exec(upload.key);
      const importMatch = IMPORT_KEY.exec(upload.key);
      if (exportMatch) {
        const [, o, taskId] = exportMatch;
        if (taskId && liveTasks.has(`${o}/${taskId}`)) continue;
        kind = 'exportUpload';
        owner = o;
      } else if (importMatch) {
        if (age(upload.initiated) < IMPORT_UPLOAD_ORPHAN_AGE_MS) continue;
        kind = 'importUpload';
        owner = importMatch[1];
      }
      if (!kind) continue;
      const size = await this.exportStorage.multipartUploadSize(upload.key, upload.uploadId).catch(() => 0);
      orphans.push(entry(kind, upload.key, owner, size, upload.initiated, upload.uploadId));
    }
    return orphans;
  }

  /**
   * Delete the given orphans (by `OrphanArchive.id`), each only if it is still
   * an orphan (of `userId`, when given): files are deleted, unfinished uploads aborted.
   */
  async deleteOrphanArchives(ids: string[], userId?: string): Promise<{ deleted: string[]; bytes: number }> {
    const wanted = new Set(ids);
    const deleted: string[] = [];
    let bytes = 0;
    for (const orphan of await this.findOrphanArchives(userId)) {
      if (!wanted.has(orphan.id)) continue;
      if (orphan.uploadId) await this.exportStorage.abortMultipartUpload(orphan.key, orphan.uploadId);
      else await this.exportStorage.delete(orphan.key);
      deleted.push(orphan.id);
      bytes += orphan.size;
      console.log(`[ExportManager] Removed orphaned ${orphan.kind} ${orphan.key}`);
    }
    return { deleted, bytes };
  }

  private scheduleLoop(delayMs: number): void {
    if (this.loopTimer) clearTimeout(this.loopTimer);
    this.loopTimer = setTimeout(() => this.loop(), delayMs);
  }

  private async loop(): Promise<void> {
    if (this.running >= MAX_CONCURRENT_EXPORTS) {
      // At capacity — check again in 5s
      this.scheduleLoop(5_000);
      return;
    }

    const task = await this.repository.claimNextExportTask(this.workerId).catch((e) => {
      console.error('[ExportManager] claimNextExportTask error:', e);
      return null;
    });

    if (!task) {
      // Nothing to do — check again in 5s
      this.scheduleLoop(5_000);
      return;
    }

    this.running++;
    this.runExportTask(task).finally(() => {
      this.running--;
      // Immediately try to claim another task
      this.scheduleLoop(0);
    });

    // If we still have capacity, schedule another claim immediately
    if (this.running < MAX_CONCURRENT_EXPORTS) {
      this.scheduleLoop(0);
    }
  }

  // ─── Pipeline ─────────────────────────────────────────────────────────────

  private async runExportTask(task: any): Promise<void> {
    const { id: taskId, userId, projectName, packageName } = task;
    const items: ExportItem[] = task.items ?? [];
    const exportVersion: ExportAssetVersion = task.exportVersion === 'optimized' ? 'optimized' : 'raw';
    // A project bundle carries a manifest alongside the media; watermarking it
    // would corrupt files the importer expects to round-trip byte for byte.
    const bundleManifest = task.bundleManifest ?? null;
    const watermarkSettings: PostWatermarkConfig | null = bundleManifest ? null : (task.watermarkSettings ?? null);
    const watermarkEnabled = Boolean(watermarkSettings?.enabled && watermarkSettings.text.trim() && watermarkSettings.opacity > 0);
    const maxDimension = watermarkEnabled && typeof task.maxDimension === 'number' && task.maxDimension > 0
      ? task.maxDimension
      : undefined;
    const includeUltraHdr = Boolean(!bundleManifest && task.includeUltraHdr);

    console.log(`[ExportManager] Starting task ${taskId} (${items.length} items, version=${exportVersion}, hdr=${includeUltraHdr}, watermark=${watermarkEnabled}, maxDimension=${maxDimension ?? 'original'}, user=${userId})`);

    // The key never changes after the build, so a rename only changes the
    // download name; keep it ASCII so every storage backend accepts it.
    const s3Key = `${userId}/exports/${taskId}/${asciiFileName(this.normalizePackageName(packageName, projectName))}`;

    // Deleting the task cancels the build: the heartbeat and every progress
    // write notice the missing row and reject `cancelled`; every wait below
    // races it (through `aborted`), so even one long file stops at once.
    let cancel: (err: ExportCancelledError) => void = () => {};
    const cancelled = new Promise<never>((_, reject) => { cancel = reject; });
    cancelled.catch(() => {});
    let isCancelled = false;
    const onDeleted = () => {
      if (isCancelled) return;
      isCancelled = true;
      cancel(new ExportCancelledError(taskId));
    };
    // Every file added and every part uploaded counts as progress.
    let lastProgressAt = Date.now();
    const touch = () => { lastProgressAt = Date.now(); };
    // Ends the build with the given reason; the first one wins.
    let brokenBy: Error | undefined;
    let fail: (err: Error) => void = () => {};
    const broken = new Promise<never>((_, reject) => {
      fail = (err) => { brokenBy ??= err; reject(err); };
    });
    broken.catch(() => {});
    // Every wait below races this: it rejects when the task is deleted, stalls,
    // runs over quota or its upload fails.
    const aborted = Promise.race([cancelled, broken]);
    aborted.catch(() => {});
    const uploadAbort = new AbortController();

    const progress = async (updates: Partial<ExportTask>) => {
      touch();
      if (!(await this.updateTask(userId, taskId, updates))) onDeleted();
      if (isCancelled) throw new ExportCancelledError(taskId);
    };

    // Heartbeat timer
    const heartbeatInterval = setInterval(async () => {
      if (Date.now() - lastProgressAt > EXPORT_STALL_MS) {
        fail(new Error(`Export stalled: nothing reached storage for ${EXPORT_STALL_MS / 60_000} minutes`));
      }
      const alive = await this.repository.heartbeatExportTask(taskId).catch(() => true);
      if (!alive) onDeleted();
    }, HEARTBEAT_INTERVAL_MS);

    let uploadPromise: Promise<void> | null = null;
    // The file being added; an error `fail` did not raise is about this one.
    let currentFile: string | undefined;
    try {
      // A project bundle is still meaningful with zero media files — the
      // manifest alone carries a text project's whole contents.
      if (items.length === 0 && !bundleManifest) throw new Error('No items to export');

      // ── Pre-flight quota check ────────────────────────────────────────────
      const user = await this.userRepository.findById(userId);
      const limit = user?.storageLimit ?? 5 * 1024 * 1024 * 1024;
      const currentUsage = await getUserStorageUsage(userId, this.imageStorage, this.exportStorage, this.repository);

      let estimatedSize = 0;
      for (const item of items) {
        const { key, size: knownSize } = resolveExportSource(item, exportVersion, watermarkEnabled);
        touch();
        if (key) {
          const size = await this.imageStorage.getSize(key).catch(() => undefined);
          estimatedSize += size ?? (knownSize ?? 5 * 1024 * 1024);
        }
      }

      if (currentUsage + estimatedSize > limit) {
        throw new Error(
          `Storage quota exceeded: ${((currentUsage + estimatedSize - limit) / (1024 * 1024)).toFixed(1)} MB over limit`
        );
      }

      // ── Streaming pipeline ────────────────────────────────────────────────
      const archive = new ZipArchive({ zlib: { level: 0 } });
      const passThrough = new PassThrough();
      let bytesUploaded = 0;

      archive.on('error', (err) => passThrough.destroy(err));
      // Once its upload has failed nothing else listens here, and an unheard
      // stream error would end the process.
      passThrough.on('error', () => {});
      archive.on('warning', (err) => console.warn(`[ExportManager] Archive warning for ${taskId}:`, err));

      archive.pipe(passThrough);
      aborted.catch((err) => {
        archive.abort();
        passThrough.destroy(err);
        uploadAbort.abort();
      });

      // Run the S3 upload and the append loop concurrently
      uploadPromise = this.exportStorage.uploadStream(s3Key, passThrough, 'application/zip', (loaded) => {
        if (loaded > bytesUploaded) touch();
        bytesUploaded = loaded;
      }, uploadAbort.signal);
      // The loop waits on the archive, not on the upload, so a refused upload
      // has to stop it from here.
      uploadPromise.catch(fail);

      // Quota byte counter on the passthrough
      let bytesWritten = 0;
      passThrough.on('data', (chunk: Buffer) => {
        bytesWritten += chunk.length;
        if (currentUsage + bytesWritten > limit) {
          fail(new Error('Storage quota exceeded at runtime'));
        }
      });

      // The manifest goes in first so a streaming reader hits it before any
      // media, and so a truncated archive is obviously incomplete.
      if (bundleManifest) {
        const manifestEntry = once(archive, 'entry');
        archive.append(Buffer.from(JSON.stringify(bundleManifest, null, 2), 'utf-8'), {
          name: PROJECT_BUNDLE_MANIFEST_ENTRY,
        });
        await Promise.race([manifestEntry, aborted]);
      }

      const seenNames = new Set<string>();
      let done = 0;
      let watermarkedCount = 0;
      let skippedWatermarkCount = 0;

      // Ultra HDR export packages every image with its saved settings (or the project's defaults):
      // a stored gain map is used when it was made with them, otherwise one is made here.
      let ultraHdrParams: Map<string, UltraHdrParams> | null = null;
      const hdrByItemId = new Map<string, { gainMapKey: string; optGainMapKey: string | null; gainMapMetadata: UltraHdrGainMapMetadata }>();
      if (includeUltraHdr && this.prisma && items.length > 0) {
        ultraHdrParams = await savedUltraHdrParams(this.prisma, userId, task.projectId, items.map((it) => it.id));
        const hdrRows = await this.prisma.albumItemHdr.findMany({
          where: {
            userId,
            albumItemId: { in: items.map((it) => it.id) },
            status: 'ready',
            gainMapKey: { not: null },
          },
          select: { albumItemId: true, gainMapKey: true, optGainMapKey: true, gainMapMetadata: true, generatedHash: true },
        });
        for (const r of hdrRows) {
          const wanted = ultraHdrParams?.get(r.albumItemId);
          if (wanted && r.generatedHash !== hashUltraHdrParams(wanted)) continue;
          if (r.gainMapKey && r.gainMapMetadata) {
            hdrByItemId.set(r.albumItemId, {
              gainMapKey: r.gainMapKey,
              optGainMapKey: r.optGainMapKey,
              gainMapMetadata: r.gainMapMetadata as unknown as UltraHdrGainMapMetadata,
            });
          }
        }
      }

      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const watermarkable = isWatermarkableAlbumItem(item);
        const { key } = resolveExportSource(item, exportVersion, watermarkEnabled);
        if (!key) { done++; continue; }

        const hdrStill = isHdrStillImage(item, key);
        const applyWatermarkHere = watermarkEnabled && watermarkable;
        const hdrRecord = includeUltraHdr && hdrStill ? hdrByItemId.get(item.id) : undefined;
        const makeGainMap = includeUltraHdr && !hdrRecord && hdrStill
          ? ultraHdrParams?.get(item.id)
          : undefined;

        console.log(`[ExportManager] ${taskId}: stream ${i + 1}/${items.length} — ${key}${hdrRecord ? ' (Ultra HDR)' : ''}${applyWatermarkHere ? ' (watermark)' : ''}`);

        // Bundles carry a path assigned by the manifest builder; album exports
        // derive one from the key and de-duplicate it here once we know whether
        // the file was actually packaged as Ultra HDR and/or watermarked.
        const rawName = item.exportName || key.split('/').pop() || `file_${i + 1}.png`;
        currentFile = rawName;
        const resolveEntryName = (opts: { hdr: boolean; watermarked: boolean }) => {
          let name = rawName;
          if (!item.exportName) {
            if (opts.hdr) name = ultraHdrExportFileName(name, { watermarked: opts.watermarked });
            else if (opts.watermarked) name = watermarkExportFileName(name);
            if (seenNames.has(name)) name = `${i + 1}_${name}`;
          }
          seenNames.add(name);
          return name;
        };

        if (hdrRecord) {
          const [sourceBuffer, gainMapBuffer] = await Promise.race([
            Promise.all([
              this.imageStorage.read(key),
              // Each source has the gain map made from it, at its own size.
              this.imageStorage.read(
                key === item.optimizedUrl && hdrRecord.optGainMapKey ? hdrRecord.optGainMapKey : hdrRecord.gainMapKey,
              ),
            ]),
            aborted,
            new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Idle timeout reading the file')), IDLE_TIMEOUT_MS)),
          ]);
          const packaged = applyWatermarkHere
            ? await packageWatermarkedUltraHdr(sourceBuffer, gainMapBuffer, hdrRecord.gainMapMetadata, watermarkSettings!, `${taskId}:${key}`, maxDimension)
            : { buffer: await packageUltraHdrBuffer(sourceBuffer, gainMapBuffer, hdrRecord.gainMapMetadata), packagedAsHdr: true };
          const name = resolveEntryName({ hdr: packaged.packagedAsHdr, watermarked: applyWatermarkHere });
          const entryPromise = once(archive, 'entry');
          archive.append(packaged.buffer, { name });
          await Promise.race([entryPromise, aborted]);
          if (applyWatermarkHere) watermarkedCount++;
          done++;
          await progress({ status: 'processing', current: done });
          continue;
        }

        if (makeGainMap) {
          const sourceBuffer = await Promise.race([
            this.imageStorage.read(key),
            aborted,
            new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Idle timeout reading the file')), IDLE_TIMEOUT_MS)),
          ]);
          // The gain map comes from the image without the watermark, so the
          // watermark is never read as a highlight to lift.
          const gm = await Promise.race([generateGainMapFromBuffer(sourceBuffer, makeGainMap), aborted]);
          const packaged = applyWatermarkHere
            ? await packageWatermarkedUltraHdr(sourceBuffer, gm.gainMapBuffer, gm.metadata, watermarkSettings!, `${taskId}:${key}`, maxDimension)
            : { buffer: await packageUltraHdrBuffer(sourceBuffer, gm.gainMapBuffer, gm.metadata), packagedAsHdr: true };
          const name = resolveEntryName({ hdr: packaged.packagedAsHdr, watermarked: applyWatermarkHere });
          const entryPromise = once(archive, 'entry');
          archive.append(packaged.buffer, { name });
          await Promise.race([entryPromise, aborted]);
          if (applyWatermarkHere) watermarkedCount++;
          done++;
          await progress({ status: 'processing', current: done });
          continue;
        }

        if (applyWatermarkHere) {
          const sourceBuffer = await Promise.race([
            this.imageStorage.read(key),
            aborted,
            new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Idle timeout reading the file')), IDLE_TIMEOUT_MS)),
          ]);
          const watermarkedBuffer = await applyPostWatermark(
            sourceBuffer,
            watermarkSettings,
            maxDimension ? { maxDimension } : undefined,
          );
          const name = resolveEntryName({ hdr: false, watermarked: true });
          const entryPromise = once(archive, 'entry');
          archive.append(watermarkedBuffer, { name });
          await Promise.race([entryPromise, aborted]);
          watermarkedCount++;
          done++;
          await progress({ status: 'processing', current: done });
          continue;
        }

        if (watermarkEnabled) skippedWatermarkCount++;

        // Idle-timeout wrapper around the S3 read stream
        const sourceStream = await Promise.race([
          this.imageStorage.readStream(key),
          aborted,
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Idle timeout opening the file')), IDLE_TIMEOUT_MS)),
        ]);

        // Per-stream idle timeout: reset timer on every data event
        let idleTimer: ReturnType<typeof setTimeout> | null = null;
        const resetIdle = () => {
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(() => {
            sourceStream.destroy(new Error('Idle timeout reading the file'));
          }, IDLE_TIMEOUT_MS);
        };
        // Heard before the archive passes it on to the upload, which would
        // report it without the file's name.
        sourceStream.on('error', (err) => fail(fileError(rawName, err)));
        sourceStream.on('data', resetIdle);
        resetIdle();
        sourceStream.once('close', () => { if (idleTimer) clearTimeout(idleTimer); });
        // No error: nothing listens on the source once the archive is aborted.
        aborted.catch(() => sourceStream.destroy());

        const name = resolveEntryName({ hdr: false, watermarked: false });
        const entryPromise = once(archive, 'entry');
        archive.append(sourceStream as any, { name });
        await Promise.race([entryPromise, aborted]);
        if (idleTimer) clearTimeout(idleTimer);

        done++;
        await progress({ status: 'processing', current: done });
      }

      currentFile = undefined;
      if (isCancelled) throw new ExportCancelledError(taskId);
      archive.finalize();
      await Promise.race([uploadPromise, aborted]);

      console.log(`[ExportManager] ${taskId}: upload done — ${(bytesUploaded / 1024 / 1024).toFixed(1)} MB`);

      await progress({
        status: 'completed',
        current: items.length,
        size: bytesUploaded,
        s3Key,
        watermarked: watermarkedCount > 0,
        ...(watermarkEnabled ? { watermarkedCount, ...(skippedWatermarkCount > 0 ? { skippedWatermarkCount } : {}) } : {}),
        ...(maxDimension ? { maxDimension } : {}),
        ttl: TTL_30D(),
      });
    } catch (caught: any) {
      const err = currentFile && caught !== brokenBy && !(caught instanceof ExportCancelledError)
        ? fileError(currentFile, caught)
        : caught;
      clearInterval(heartbeatInterval);
      // Let an aborted upload finish unwinding before looking for leftovers,
      // but never wait on one that hangs.
      if (uploadPromise) {
        uploadAbort.abort();
        await Promise.race([
          uploadPromise.catch(() => {}),
          new Promise<void>((resolve) => setTimeout(resolve, UPLOAD_UNWIND_MS).unref?.()),
        ]);
      }
      if (isCancelled || err instanceof ExportCancelledError) {
        console.log(`[ExportManager] ${taskId}: deleted while building — stopped and removing its files`);
      } else {
        console.error(`[ExportManager] ${taskId} error:`, err);
      }
      // No record will point at whatever reached storage, so it goes now.
      await this.removeTaskFiles(userId, taskId).catch((e) => {
        console.warn(`[ExportManager] ${taskId}: failed to remove partial files:`, e);
      });
      if (!isCancelled && !(err instanceof ExportCancelledError)) {
        await this.updateTask(userId, taskId, {
          status: 'failed',
          current: 0,
          error: failureReason(err),
          ttl: TTL_24H(),
        });
      }
    } finally {
      clearInterval(heartbeatInterval);
    }
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────

  /** Returns false only when the task no longer exists; a failed write counts as alive. */
  private async updateTask(userId: string, taskId: string, updates: Partial<ExportTask>): Promise<boolean> {
    try {
      const existing = await this.repository.getExportTask(userId, taskId);
      if (!existing) return false;
      return await this.repository.updateExportTask(userId, taskId, { ...existing, ...updates });
    } catch (e) {
      console.error(`[ExportManager] Failed to update task ${taskId}:`, e);
      return true;
    }
  }

  private async reap(): Promise<void> {
    try {
      const count = await this.repository.reapStaleExportTasks(2);
      if (count > 0) {
        console.log(`[ExportManager] Reaped ${count} stale export task(s)`);
        this.scheduleLoop(0);
      }
    } catch (e) {
      console.error('[ExportManager] Reaper error:', e);
    }
  }
}
