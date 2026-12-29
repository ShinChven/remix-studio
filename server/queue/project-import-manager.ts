/**
 * Unpacks project bundles into new projects.
 *
 * A bundle arrives one of two ways. The HTTP layer streams an uploaded .zip
 * straight into the export bucket; one picked from a connected drive stays
 * there. Either way it inserts a pending row, and this worker claims it, pulls
 * the archive down to a temp file, reads `project.json`, uploads every media
 * entry into the new project's storage prefix, and writes the workflow and
 * album rows with the keys remapped. Shape mirrors ExportManager: single claim
 * loop, heartbeats, and a reaper for workers that vanish mid-import.
 */

import crypto from 'crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable, Transform } from 'node:stream';
import type { PrismaClient } from '@prisma/client';
import yauzl from 'yauzl';
import { S3Storage } from '../storage/s3-storage';
import { IRepository } from '../db/repository';
import type { ProjectEventPublisher } from '../live/project-live-hub';
import { UserRepository } from '../auth/user-repository';
import { withDriveConnection } from '../services/drive/connections';
import { downloadDriveFile } from '../services/drive/download';
import { getUserStorageUsage } from '../utils/storage-check';
import { isMediaType, jobFiles, workflowFiles } from '../utils/storage-ownership';
import { hashUltraHdrParams, normalizeUltraHdrParams } from '../services/ultra-hdr/constants';
import { hdrOptGainMapKey, hdrRawGainMapKey, type UltraHdrQueue } from './ultra-hdr-queue';
import type { AlbumItem, AlbumItemHdrInfo, Project, WorkflowItem } from '../../src/types';
import {
  PROJECT_BUNDLE_MANIFEST_ENTRY,
  ProjectBundleError,
  bundlePathToFilename,
  isBundleMediaPath,
  isSafeBundlePath,
  parseProjectBundleManifest,
  type ProjectBundleManifest,
} from '../services/project-bundle';

/** Only one import unpacks at a time — each is I/O heavy. */
const MAX_CONCURRENT_IMPORTS = 1;

const HEARTBEAT_INTERVAL_MS = 10_000;
const REAPER_INTERVAL_MS = 60_000;
/** How often a drive download's progress is written down. */
const DOWNLOAD_PROGRESS_INTERVAL_MS = 1_500;

/** Keep failed imports around for a day so the error stays visible. */
const TTL_24H = () => new Date(Date.now() + 86_400_000);
/** Finished imports stay a week; the uploaded zip is deleted immediately. */
const TTL_7D = () => new Date(Date.now() + 7 * 86_400_000);

/** Refuse absurd manifests rather than melting the database. */
const MAX_WORKFLOW_ITEMS = 5_000;
const MAX_ALBUM_ITEMS = 50_000;

export interface ProjectImportTask {
  id: string;
  userId: string;
  fileName?: string;
  status: 'pending' | 'processing' | 'completed' | 'failed';
  projectId?: string;
  projectName?: string;
  current: number;
  total: number;
  size?: number;
  s3Key?: string;
  /** Set when the bundle comes from a connected drive instead of an upload. */
  driveConnectionId?: string;
  driveFileId?: string;
  bytesDownloaded?: number;
  error?: string;
  createdAt: number;
}

type ZipFile = yauzl.ZipFile;
type ZipEntry = yauzl.Entry;

function openZip(filePath: string): Promise<ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.open(filePath, { lazyEntries: true, autoClose: false }, (err, zipFile) => {
      if (err || !zipFile) return reject(err ?? new Error('Failed to open archive'));
      resolve(zipFile);
    });
  });
}

/** Read every entry header once; the archive stays open for random access. */
function readEntries(zipFile: ZipFile): Promise<Map<string, ZipEntry>> {
  return new Promise((resolve, reject) => {
    const entries = new Map<string, ZipEntry>();
    zipFile.on('entry', (entry: ZipEntry) => {
      // Directory entries end in '/' and carry no data.
      if (!entry.fileName.endsWith('/')) entries.set(entry.fileName, entry);
      zipFile.readEntry();
    });
    zipFile.on('end', () => resolve(entries));
    zipFile.on('error', reject);
    zipFile.readEntry();
  });
}

function openEntryStream(zipFile: ZipFile, entry: ZipEntry): Promise<Readable> {
  return new Promise((resolve, reject) => {
    zipFile.openReadStream(entry, (err, stream) => {
      if (err || !stream) return reject(err ?? new Error(`Failed to read ${entry.fileName}`));
      resolve(stream as unknown as Readable);
    });
  });
}

async function readEntryToBuffer(zipFile: ZipFile, entry: ZipEntry): Promise<Buffer> {
  const stream = await openEntryStream(zipFile, entry);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function contentTypeFor(filename: string): string {
  const ext = filename.split('.').pop()?.toLowerCase();
  switch (ext) {
    case 'png': return 'image/png';
    case 'jpg':
    case 'jpeg': return 'image/jpeg';
    case 'webp': return 'image/webp';
    case 'gif': return 'image/gif';
    case 'mp4': return 'video/mp4';
    case 'webm': return 'video/webm';
    case 'mov': return 'video/quicktime';
    case 'mp3': return 'audio/mpeg';
    case 'wav': return 'audio/wav';
    case 'm4a': return 'audio/mp4';
    case 'aac': return 'audio/aac';
    case 'ogg': return 'audio/ogg';
    default: return 'application/octet-stream';
  }
}

export class ProjectImportManager {
  private readonly workerId = crypto.randomUUID();
  private running = 0;
  private workerActive = false;
  private loopTimer: ReturnType<typeof setTimeout> | null = null;
  private reaperTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private repository: IRepository,
    private imageStorage: S3Storage,
    private exportStorage: S3Storage,
    private userRepository: UserRepository,
    private projectEvents?: ProjectEventPublisher,
    private prisma?: PrismaClient,
    private ultraHdrQueue?: UltraHdrQueue,
  ) {}

  // ─── Public API ───────────────────────────────────────────────────────────

  /** Storage key the uploaded archive is parked at until the worker runs. */
  static uploadKey(userId: string, taskId: string): string {
    return `${userId}/project-imports/${taskId}/bundle.zip`;
  }

  /** Register a bundle, uploaded or on a drive, and wake the loop. */
  async enqueue(input: {
    userId: string;
    taskId: string;
    fileName?: string;
    size?: number;
  } & ({ s3Key: string } | { driveConnectionId: string; driveFileId: string })): Promise<void> {
    await this.repository.saveProjectImportTask(input.userId, input.taskId, {
      fileName: input.fileName,
      status: 'pending',
      current: 0,
      total: 0,
      size: input.size,
      ...('s3Key' in input
        ? { s3Key: input.s3Key }
        : { driveConnectionId: input.driveConnectionId, driveFileId: input.driveFileId }),
      createdAt: Date.now(),
    });
    this.scheduleLoop(0);
  }

  // ─── Worker loop ──────────────────────────────────────────────────────────

  startWorkerLoop(): void {
    this.workerActive = true;
    this.scheduleLoop(0);
    if (this.reaperTimer) clearInterval(this.reaperTimer);
    this.reaperTimer = setInterval(() => this.reap(), REAPER_INTERVAL_MS);
    console.log(`[ProjectImportManager] Worker loop started (worker=${this.workerId})`);
  }

  stopWorkerLoop(): void {
    this.workerActive = false;
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = null;
    }
  }

  private scheduleLoop(delayMs: number): void {
    if (!this.workerActive) return;
    if (this.loopTimer) clearTimeout(this.loopTimer);
    this.loopTimer = setTimeout(() => this.loop(), delayMs);
  }

  private async loop(): Promise<void> {
    if (this.running >= MAX_CONCURRENT_IMPORTS) {
      this.scheduleLoop(5_000);
      return;
    }

    const task = await this.repository.claimNextProjectImportTask(this.workerId).catch((e) => {
      console.error('[ProjectImportManager] claimNextProjectImportTask error:', e);
      return null;
    });

    if (!task) {
      this.scheduleLoop(5_000);
      return;
    }

    this.running++;
    this.runImportTask(task).finally(() => {
      this.running--;
      this.scheduleLoop(0);
    });
  }

  private async reap(): Promise<void> {
    try {
      const count = await this.repository.reapStaleProjectImportTasks(5);
      if (count > 0) {
        console.log(`[ProjectImportManager] Reaped ${count} stale import task(s)`);
        this.scheduleLoop(0);
      }
    } catch (e) {
      console.error('[ProjectImportManager] Reaper error:', e);
    }
  }

  // ─── Pipeline ─────────────────────────────────────────────────────────────

  private async runImportTask(task: any): Promise<void> {
    const { id: taskId, userId, s3Key, fileName } = task;
    console.log(`[ProjectImportManager] Starting import ${taskId} (user=${userId}, file=${fileName ?? 'bundle.zip'})`);

    const heartbeat = setInterval(() => {
      this.repository.heartbeatProjectImportTask(taskId).catch(() => {});
    }, HEARTBEAT_INTERVAL_MS);

    let tempFile: string | null = null;
    let zipFile: ZipFile | null = null;

    try {
      // 1. Pull the archive down. yauzl needs random access, so it has to land
      //    on disk before we can read the central directory.
      tempFile = path.join(os.tmpdir(), `remix-import-${taskId}.zip`);
      if (task.driveFileId) {
        await this.downloadFromDrive(task, tempFile);
      } else {
        if (!s3Key) throw new Error('Uploaded bundle is missing');
        // Uploaded bundles are parked in the export bucket alongside generated
        // archives, so the quota accounting already covers them.
        const download = await this.exportStorage.readStream(s3Key);
        await pipeline(download, fs.createWriteStream(tempFile));
      }

      zipFile = await openZip(tempFile);
      const entries = await readEntries(zipFile);

      const manifestEntry = entries.get(PROJECT_BUNDLE_MANIFEST_ENTRY);
      if (!manifestEntry) {
        throw new ProjectBundleError(`Archive has no ${PROJECT_BUNDLE_MANIFEST_ENTRY} — is this a project bundle?`);
      }

      const manifestRaw = await readEntryToBuffer(zipFile, manifestEntry);
      let manifest: ProjectBundleManifest;
      try {
        manifest = parseProjectBundleManifest(JSON.parse(manifestRaw.toString('utf-8')));
      } catch (e) {
        if (e instanceof ProjectBundleError) throw e;
        throw new ProjectBundleError('project.json could not be parsed');
      }

      if (manifest.workflow.length > MAX_WORKFLOW_ITEMS || manifest.album.length > MAX_ALBUM_ITEMS) {
        throw new ProjectBundleError('Bundle is too large to import');
      }

      // 2. Only media the manifest actually references gets unpacked, so a
      //    tampered archive cannot smuggle extra files into storage.
      const standardWanted = this.collectStandardPaths(manifest);
      const hdrWanted = this.collectHdrPaths(manifest);
      for (const bundlePath of new Set([...standardWanted, ...hdrWanted])) {
        if (!isSafeBundlePath(bundlePath)) {
          throw new ProjectBundleError(`Archive contains an unsafe path: ${bundlePath}`);
        }
      }

      const mediaEntries: Array<{ bundlePath: string; entry: ZipEntry }> = [];
      for (const bundlePath of standardWanted) {
        const entry = entries.get(bundlePath);
        if (entry) mediaEntries.push({ bundlePath, entry });
        else console.warn(`[ProjectImportManager] ${taskId}: ${bundlePath} referenced but missing from the archive`);
      }

      let hdrEntryCount = 0;
      let hdrBytes = 0;
      for (const item of manifest.album) {
        if (!item.hdr) continue;
        const rawPath = isBundleMediaPath(item.hdr.gainMapUrl) ? item.hdr.gainMapUrl : undefined;
        const optPath = isBundleMediaPath(item.hdr.optGainMapUrl) ? item.hdr.optGainMapUrl : undefined;
        const rawEntry = rawPath ? entries.get(rawPath) : undefined;
        if (rawPath && !rawEntry) {
          console.warn(`[ProjectImportManager] ${taskId}: ${rawPath} referenced but missing from the archive`);
        }
        if (rawEntry) {
          hdrEntryCount++;
          hdrBytes += rawEntry.uncompressedSize ?? 0;
        }
        if (optPath && optPath !== rawPath) {
          const optEntry = entries.get(optPath);
          if (!optEntry) {
            console.warn(`[ProjectImportManager] ${taskId}: ${optPath} referenced but missing from the archive`);
          } else {
            hdrEntryCount++;
            hdrBytes += optEntry.uncompressedSize ?? 0;
          }
        }
      }

      // 3. Quota check against the uncompressed media, before writing anything.
      const totalFiles = mediaEntries.length + hdrEntryCount;
      const totalBytes = mediaEntries.reduce((sum, { entry }) => sum + (entry.uncompressedSize ?? 0), 0) + hdrBytes;
      const user = await this.userRepository.findById(userId);
      const limit = user?.storageLimit ?? 5 * 1024 * 1024 * 1024;
      const currentUsage = await getUserStorageUsage(userId, this.imageStorage, this.exportStorage, this.repository);
      if (currentUsage + totalBytes > limit) {
        throw new Error(
          `Storage quota exceeded: this bundle needs ${((currentUsage + totalBytes - limit) / (1024 * 1024)).toFixed(1)} MB more than you have left`
        );
      }

      await this.updateTask(userId, taskId, {
        status: 'processing',
        current: 0,
        total: totalFiles,
        projectName: manifest.project.name,
      });

      // 4. Create the project shell first so uploaded media has a home; the
      //    workflow and album land once every file is in place.
      const projectId = crypto.randomUUID();
      await this.repository.createProject(userId, {
        ...manifest.project,
        id: projectId,
        name: manifest.project.name,
        createdAt: Date.now(),
        workflow: [],
        jobs: [],
        album: [],
      } as Project);

      await this.updateTask(userId, taskId, { projectId, projectName: manifest.project.name });

      // 5. Unpack media into the project's storage prefix.
      const keyMap = new Map<string, string>();
      const usedKeys = new Set<string>();
      let done = 0;

      for (const { bundlePath, entry } of mediaEntries) {
        let filename = bundlePathToFilename(bundlePath);
        let candidate = `${userId}/${projectId}/${filename}`;
        let suffix = 1;
        while (usedKeys.has(candidate)) {
          candidate = `${userId}/${projectId}/${suffix}_${filename}`;
          suffix++;
        }
        usedKeys.add(candidate);

        const stream = await openEntryStream(zipFile, entry);
        await this.imageStorage.uploadStream(candidate, stream, contentTypeFor(filename));
        keyMap.set(bundlePath, candidate);

        done++;
        if (done % 10 === 0 || done === totalFiles) {
          await this.updateTask(userId, taskId, { current: done });
        }
      }

      // 6. Rewrite every bundle path to the key it was unpacked to.
      //    What the archive did not carry stays as it was, unless it names a
      //    file: the storage it was exported from is not this account's.
      const kept = [...workflowFiles(manifest.workflow), ...manifest.album.flatMap(jobFiles)].filter(
        (value) => !isBundleMediaPath(value as string)
      );
      const foreign = new Set(await this.repository.foreignFiles(userId, kept));
      const workflow = this.remapWorkflow(manifest.workflow, keyMap, foreign);
      if (workflow.length > 0) {
        await this.repository.updateProject(userId, projectId, { workflow });
      }

      const albumEntries = this.remapAlbum(manifest.album, keyMap, foreign);
      let hasPendingHdr = false;
      for (const { item, hdr } of albumEntries) {
        await this.repository.addAlbumItem(userId, projectId, item);
        if (hdr) {
          const uploaded = await this.restoreItemHdr(userId, projectId, item.id, hdr, zipFile, entries, () => {
            done++;
            if (done % 10 === 0 || done === totalFiles) {
              void this.updateTask(userId, taskId, { current: done });
            }
          });
          if (uploaded.pending) hasPendingHdr = true;
        }
      }
      if (hasPendingHdr) {
        this.ultraHdrQueue?.kick();
      }

      if (manifest.notes && manifest.notes.length > 0) {
        for (const note of manifest.notes) {
          await this.repository.createProjectNote(userId, projectId, {
            title: note.title,
            content: note.content,
            pinned: note.pinned,
            source: note.source ?? 'manual',
            updatedBySource: note.updatedBySource ?? note.source ?? 'manual',
            createdAt: note.createdAt,
            updatedAt: note.updatedAt,
          });
        }
      }

      this.projectEvents?.notifyProjectChanged({ userId, projectId, reason: 'project.created' });

      await this.updateTask(userId, taskId, {
        status: 'completed',
        current: totalFiles,
        total: totalFiles,
        projectId,
        projectName: manifest.project.name,
        expiresAt: TTL_7D(),
      });

      console.log(
        `[ProjectImportManager] ${taskId}: imported "${manifest.project.name}" as ${projectId} ` +
        `(${totalFiles} files, ${albumEntries.length} album items)`
      );
    } catch (err: any) {
      console.error(`[ProjectImportManager] ${taskId} error:`, err);
      await this.updateTask(userId, taskId, {
        status: 'failed',
        error: err?.message ?? 'Import failed',
        expiresAt: TTL_24H(),
      });
    } finally {
      clearInterval(heartbeat);
      if (zipFile) {
        try { zipFile.close(); } catch { /* already closed */ }
      }
      if (tempFile) {
        await fs.promises.unlink(tempFile).catch(() => {});
      }
      // The uploaded archive has served its purpose either way — leaving it
      // behind would silently eat the user's quota.
      if (s3Key) {
        await this.exportStorage.delete(s3Key).catch((e) => {
          console.warn(`[ProjectImportManager] Failed to delete uploaded bundle ${s3Key}:`, e);
        });
      }
      await this.updateTask(userId, taskId, { s3Key: null });
    }
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────

  /** Fetch a bundle straight from the user's drive; it never passes through the export bucket. */
  private async downloadFromDrive(task: ProjectImportTask, destination: string): Promise<void> {
    const { id: taskId, userId, driveConnectionId, driveFileId } = task;
    const prisma = this.prisma;
    if (!prisma) throw new Error('ProjectImportManager: Prisma client not configured for drive imports');
    if (!driveConnectionId || !driveFileId) throw new Error('The drive this bundle is on is no longer connected.');

    // A retried task starts over, so what the last attempt counted is stale.
    await this.updateTask(userId, taskId, { bytesDownloaded: 0, current: 0, total: 0 });

    let lastWriteAt = 0;
    await downloadDriveFile({
      open: () =>
        withDriveConnection(prisma, userId, driveConnectionId, ({ provider, session, onTokenRefresh }) =>
          provider.openFile(session, driveFileId, onTokenRefresh)
        ),
      destination,
      onProgress: async (received, total) => {
        if (received !== total && Date.now() - lastWriteAt < DOWNLOAD_PROGRESS_INTERVAL_MS) return;
        lastWriteAt = Date.now();
        await this.updateTask(userId, taskId, { bytesDownloaded: received, size: total });
      },
    });
  }

  /** Every non-HDR bundle path the manifest points at, de-duplicated. */
  private collectStandardPaths(manifest: ProjectBundleManifest): string[] {
    const paths = new Set<string>();
    const add = (value: unknown) => {
      if (isBundleMediaPath(value as string)) paths.add(value as string);
    };

    for (const item of manifest.workflow) {
      add(item.value);
      add(item.thumbnailUrl);
      add(item.optimizedUrl);
    }
    for (const item of manifest.album) {
      add(item.imageUrl);
      add(item.thumbnailUrl);
      add(item.optimizedUrl);
      item.imageContexts?.forEach(add);
      item.videoContexts?.forEach(add);
      item.audioContexts?.forEach(add);
    }
    return Array.from(paths);
  }

  /** Every Ultra HDR gain map bundle path the manifest points at, de-duplicated. */
  private collectHdrPaths(manifest: ProjectBundleManifest): string[] {
    const paths = new Set<string>();
    const add = (value: unknown) => {
      if (isBundleMediaPath(value as string)) paths.add(value as string);
    };
    for (const item of manifest.album) {
      add(item.hdr?.gainMapUrl);
      add(item.hdr?.optGainMapUrl);
    }
    return Array.from(paths);
  }

  private async uploadGainMapEntry(zipFile: ZipFile, entry: ZipEntry, key: string): Promise<number> {
    const stream = await openEntryStream(zipFile, entry);
    let size = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        size += chunk.length;
        callback(null, chunk);
      },
    });
    stream.on('error', (err) => counter.destroy(err));
    await this.imageStorage.uploadStream(key, stream.pipe(counter), 'image/jpeg');
    return size;
  }

  private async restoreItemHdr(
    userId: string,
    projectId: string,
    albumItemId: string,
    hdr: AlbumItemHdrInfo,
    zipFile: ZipFile,
    entries: Map<string, ZipEntry>,
    onFileDone: () => void,
  ): Promise<{ pending: boolean }> {
    const rawPath = isBundleMediaPath(hdr.gainMapUrl) ? hdr.gainMapUrl : undefined;
    const optPath = isBundleMediaPath(hdr.optGainMapUrl) ? hdr.optGainMapUrl : undefined;
    const rawEntry = rawPath ? entries.get(rawPath) : undefined;
    const optEntry = optPath && optPath !== rawPath ? entries.get(optPath) : undefined;

    let gainMapKey: string | null = null;
    let gainMapSize: number | null = null;
    let optGainMapKey: string | null = null;
    let optGainMapSize: number | null = null;
    const uploadedKeys: string[] = [];

    try {
      if (rawEntry) {
        gainMapKey = hdrRawGainMapKey(userId, albumItemId);
        gainMapSize = await this.uploadGainMapEntry(zipFile, rawEntry, gainMapKey);
        uploadedKeys.push(gainMapKey);
        onFileDone();
      }
      if (optEntry && gainMapKey) {
        optGainMapKey = hdrOptGainMapKey(userId, albumItemId);
        optGainMapSize = await this.uploadGainMapEntry(zipFile, optEntry, optGainMapKey);
        uploadedKeys.push(optGainMapKey);
        onFileDone();
      } else if (gainMapKey) {
        optGainMapKey = gainMapKey;
        optGainMapSize = gainMapSize;
      }

      const params = normalizeUltraHdrParams(hdr);
      const paramsHash = hashUltraHdrParams(params);
      const pending = hdr.status === 'pending' || hdr.status === 'processing';
      const status = pending
        ? 'pending'
        : hdr.status === 'ready' && !gainMapKey
          ? 'stale'
          : hdr.status;

      const generatedHash = gainMapKey
        ? (hdr.generatedHash ?? (status === 'ready' ? paramsHash : null))
        : null;

      await this.repository.saveAlbumItemHdr(userId, projectId, albumItemId, {
        preset: hdr.preset ?? params.preset ?? 'custom',
        stops: params.stops,
        knee: params.knee,
        curve: params.curve,
        sat: params.sat,
        gainMapQuality: params.gainMapQuality,
        gainMapScale: params.gainMapScale,
        paramsHash,
        status,
        gainMapKey,
        gainMapSize,
        optGainMapKey,
        optGainMapSize,
        gainMapMetadata: gainMapKey ? hdr.gainMapMetadata ?? null : null,
        generatedHash,
        error: pending ? null : hdr.error ?? null,
        generatedAt: gainMapKey ? hdr.generatedAt ?? null : null,
      });
      return { pending };
    } catch (err) {
      await Promise.allSettled(uploadedKeys.map((key) => this.imageStorage.delete(key)));
      throw err;
    }
  }

  /** Bundle path → new storage key. A file outside the account is dropped; anything else is left as it was. */
  private remapValue(value: string | undefined, keyMap: Map<string, string>, foreign: Set<string>): string | undefined {
    if (!value) return value;
    if (!isBundleMediaPath(value)) return foreign.has(value) ? undefined : value;
    return keyMap.get(value);
  }

  private remapContexts(values: string[] | undefined, keyMap: Map<string, string>, foreign: Set<string>): string[] | undefined {
    if (!values?.length) return undefined;
    const mapped = values
      .map((value) => this.remapValue(value, keyMap, foreign))
      .filter((value): value is string => Boolean(value));
    return mapped.length > 0 ? mapped : undefined;
  }

  private remapWorkflow(items: WorkflowItem[], keyMap: Map<string, string>, foreign: Set<string>): WorkflowItem[] {
    return items.map((item, index) => ({
      ...item,
      // Fresh ids: the source installation's ids mean nothing here.
      id: crypto.randomUUID(),
      order: typeof item.order === 'number' ? item.order : index,
      value: (isMediaType(item.type) ? this.remapValue(item.value, keyMap, foreign) : item.value) ?? '',
      thumbnailUrl: this.remapValue(item.thumbnailUrl, keyMap, foreign),
      optimizedUrl: this.remapValue(item.optimizedUrl, keyMap, foreign),
    }));
  }

  private remapAlbum(items: AlbumItem[], keyMap: Map<string, string>, foreign: Set<string>): Array<{ item: AlbumItem; hdr?: AlbumItemHdrInfo }> {
    return items
      .map((raw) => {
        const { hdr, ...rest } = raw;
        const item: AlbumItem = {
          ...rest,
          id: crypto.randomUUID(),
          // The originating jobs aren't carried over, so the album item stands
          // alone; keeping a dangling job id would only confuse "reuse".
          jobId: '',
          // Nor are the libraries, so the source items would point at nothing.
          sourceItems: undefined,
          imageUrl: this.remapValue(raw.imageUrl, keyMap, foreign) ?? '',
          thumbnailUrl: this.remapValue(raw.thumbnailUrl, keyMap, foreign),
          optimizedUrl: this.remapValue(raw.optimizedUrl, keyMap, foreign),
          imageContexts: this.remapContexts(raw.imageContexts, keyMap, foreign),
          videoContexts: this.remapContexts(raw.videoContexts, keyMap, foreign),
          audioContexts: this.remapContexts(raw.audioContexts, keyMap, foreign),
          createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : Date.now(),
        };
        return { item, hdr };
      })
      // A media item whose file didn't make it into the archive would render
      // as a broken tile; text items legitimately have no file.
      .filter(({ item }) => Boolean(item.imageUrl) || Boolean(item.textContent));
  }

  private async updateTask(userId: string, taskId: string, updates: Record<string, unknown>): Promise<void> {
    try {
      const existing = await this.repository.getProjectImportTask(userId, taskId);
      if (!existing) return;
      await this.repository.saveProjectImportTask(userId, taskId, { ...existing, ...updates });
    } catch (e) {
      console.error(`[ProjectImportManager] Failed to update task ${taskId}:`, e);
    }
  }
}
