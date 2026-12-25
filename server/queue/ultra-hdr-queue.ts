import type { PrismaClient } from '@prisma/client';
import type { S3Storage } from '../storage/s3-storage';
import type { ProjectEventPublisher } from '../live/project-live-hub';
import {
  hashUltraHdrParams,
  jobHdrSnapshot,
  projectDefaultUltraHdrParams,
  readJobHdrSnapshot,
  ultraHdrParamColumns,
  ultraHdrParamsFromRow,
} from '../services/ultra-hdr/constants';
import { generateGainMapFromBuffer } from '../services/ultra-hdr/engine';

export interface UltraHdrQueueMonitorItem {
  id: string;
  albumItemId: string;
  projectId: string;
  projectName: string;
  status: string;
  preset: string | null;
  stops: number;
  knee: number;
  curve: number;
  sat: number;
  gainMapQuality: number;
  gainMapScale: number;
  thumbnailUrl?: string;
  error?: string;
  updatedAt: number;
}

export interface UltraHdrQueueStatus {
  pending: number;
  processing: number;
  failed: number;
  concurrency: number;
  items: UltraHdrQueueMonitorItem[];
}

export function hdrRawGainMapKey(userId: string, albumItemId: string): string {
  return `hdr-gainmaps/${userId}/${albumItemId}_raw.jpg`;
}

export function hdrOptGainMapKey(userId: string, albumItemId: string): string {
  return `hdr-gainmaps/${userId}/${albumItemId}_opt.jpg`;
}

/**
 * Whether `incomingBytes` more would still fit in the user's storage limit.
 * The app passes the same check generation and uploads use.
 */
export type UltraHdrStorageCheck = (
  userId: string,
  incomingBytes: number,
) => Promise<{ allowed: boolean; currentUsage: number; limit: number }>;

function parseConcurrency(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.ULTRA_HDR_CONCURRENCY);
  if (Number.isFinite(raw) && raw >= 1) {
    return Math.min(8, Math.floor(raw));
  }
  return 1;
}

export class UltraHdrQueue {
  private readonly concurrency: number;
  private activeCount = 0;
  private pumping = false;
  private rescan = false;
  private stopped = false;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly storage: S3Storage,
    private readonly projectEvents?: ProjectEventPublisher,
    env: NodeJS.ProcessEnv = process.env,
    private readonly checkStorage?: UltraHdrStorageCheck,
  ) {
    this.concurrency = parseConcurrency(env);
  }

  getConcurrency(): number {
    return this.concurrency;
  }

  async recoverInterrupted(): Promise<void> {
    if (this.stopped) return;
    try {
      const res = await this.prisma.albumItemHdr.updateMany({
        where: { status: 'processing' },
        data: { status: 'pending' },
      });
      if (res.count > 0) {
        console.log(`[UltraHdrQueue] Recovered ${res.count} interrupted HDR task(s)`);
      }
      this.kick();
    } catch (err) {
      console.error('[UltraHdrQueue] Failed to recover interrupted tasks:', err);
    }
  }

  stop(): void {
    this.stopped = true;
  }

  /**
   * Called after an image generation job finishes and writes an AlbumItem, or
   * after an image is uploaded to an album (no jobId). Enqueues HDR gain-map
   * generation when the job was queued with the project's auto-generation on,
   * using the parameters recorded then. An upload, or a job queued before jobs
   * recorded this, goes by the project's current setting.
   */
  async maybeEnqueueAutoForAlbumItem(
    userId: string,
    projectId: string,
    albumItemId: string,
    jobId?: string,
  ): Promise<void> {
    try {
      // A file added by hand has no job, so the project's current setting applies.
      const job = jobId
        ? await this.prisma.job.findFirst({
            where: { id: jobId, projectId, userId },
            select: { hdr: true },
          })
        : null;
      let setting = readJobHdrSnapshot(job?.hdr);
      if (!setting) {
        const project = await this.prisma.project.findFirst({
          where: { id: projectId, userId },
          select: { hdrEnabled: true, hdrDefaultParams: true },
        });
        if (!project) return;
        setting = jobHdrSnapshot(project);
      }
      if (!setting.enabled) return;

      const params = projectDefaultUltraHdrParams(setting.params);
      const columns = ultraHdrParamColumns(params, hashUltraHdrParams(params));

      await this.prisma.albumItemHdr.upsert({
        where: { albumItemId },
        create: { albumItemId, projectId, userId, ...columns, status: 'pending', error: null },
        update: { ...columns, status: 'pending', error: null },
      });
      this.kick();
    } catch (err) {
      console.error(`[UltraHdrQueue] Auto-enqueue failed for albumItem ${albumItemId}:`, err);
    }
  }

  /**
   * Enqueues specified album items (or all pending/stale/failed/unset image items in a project).
   */
  async enqueueProjectItems(
    userId: string,
    projectId: string,
    albumItemIds?: string[],
    force = false,
  ): Promise<{ enqueued: number; skipped: number; inFlight: number }> {
    const project = await this.prisma.project.findFirst({
      where: { id: projectId, userId },
      select: { hdrDefaultParams: true },
    });
    if (!project) return { enqueued: 0, skipped: 0, inFlight: 0 };

    const defaultParams = projectDefaultUltraHdrParams(project.hdrDefaultParams);
    const defaultColumns = ultraHdrParamColumns(defaultParams, hashUltraHdrParams(defaultParams));

    const albumItems = await this.prisma.albumItem.findMany({
      where: {
        projectId,
        userId,
        imageUrl: { not: null },
        ...(albumItemIds ? { id: { in: albumItemIds } } : {}),
      },
      include: { hdr: true },
    });

    let enqueued = 0;
    let skipped = 0;
    let inFlight = 0;
    for (const item of albumItems) {
      // Skip non-image items (videos / audio / text)
      if (!item.imageUrl || item.duration != null) continue;

      if (!item.hdr) {
        await this.prisma.albumItemHdr.create({
          data: { albumItemId: item.id, projectId, userId, ...defaultColumns, status: 'pending' },
        });
        enqueued++;
      } else if (
        force ||
        item.hdr.status === 'stale' ||
        item.hdr.status === 'failed' ||
        (item.hdr.status === 'ready' && (!item.hdr.gainMapKey || item.hdr.generatedHash !== item.hdr.paramsHash))
      ) {
        await this.prisma.albumItemHdr.update({
          where: { id: item.hdr.id },
          data: { status: 'pending', error: null },
        });
        enqueued++;
      } else if (item.hdr.status === 'pending' || item.hdr.status === 'processing') {
        inFlight++;
      } else {
        skipped++;
      }
    }

    if (enqueued > 0) {
      this.projectEvents?.notifyProjectChanged({
        userId,
        projectId,
        reason: 'hdr-enqueued',
      });
      this.kick();
    }
    return { enqueued, skipped, inFlight };
  }

  async retryFailedForUser(userId: string, projectId?: string): Promise<number> {
    const res = await this.prisma.albumItemHdr.updateMany({
      where: {
        userId,
        status: 'failed',
        ...(projectId ? { projectId } : {}),
      },
      data: { status: 'pending', error: null },
    });
    if (res.count > 0) {
      this.kick();
    }
    return res.count;
  }

  async getUserQueueStatus(userId: string): Promise<UltraHdrQueueStatus> {
    const [pending, processing, failed, activeRows] = await Promise.all([
      this.prisma.albumItemHdr.count({ where: { userId, status: 'pending', project: { deletedAt: null } } }),
      this.prisma.albumItemHdr.count({ where: { userId, status: 'processing', project: { deletedAt: null } } }),
      this.prisma.albumItemHdr.count({ where: { userId, status: 'failed', project: { deletedAt: null } } }),
      this.prisma.albumItemHdr.findMany({
        where: { userId, status: { in: ['processing', 'pending', 'failed'] }, project: { deletedAt: null } },
        orderBy: [{ status: 'desc' }, { updatedAt: 'asc' }],
        take: 50,
        include: {
          project: { select: { name: true } },
          albumItem: { select: { thumbnailUrl: true, optimizedUrl: true, imageUrl: true } },
        },
      }),
    ]);

    const items: UltraHdrQueueMonitorItem[] = await Promise.all(
      activeRows.map(async (row) => {
        const thumbKey = row.albumItem?.thumbnailUrl || row.albumItem?.optimizedUrl || row.albumItem?.imageUrl;
        let thumbnailUrl: string | undefined;
        if (thumbKey && !thumbKey.startsWith('http://') && !thumbKey.startsWith('https://')) {
          try {
            thumbnailUrl = await this.storage.getPresignedUrl(thumbKey);
          } catch {
            thumbnailUrl = undefined;
          }
        } else if (thumbKey) {
          thumbnailUrl = thumbKey;
        }
        return {
          id: row.id,
          albumItemId: row.albumItemId,
          projectId: row.projectId,
          projectName: row.project?.name || '',
          status: row.status,
          preset: row.preset,
          stops: row.stops,
          knee: row.knee,
          curve: row.curve,
          sat: row.sat,
          gainMapQuality: row.gainMapQuality,
          gainMapScale: row.gainMapScale,
          thumbnailUrl,
          error: row.error ?? undefined,
          updatedAt: row.updatedAt.getTime(),
        };
      }),
    );

    return {
      pending,
      processing,
      failed,
      concurrency: this.concurrency,
      items,
    };
  }

  kick(): void {
    if (this.stopped) return;
    if (this.pumping) {
      // A pump is mid-scan and may already have looked past the row that
      // was just queued: have it scan once more before it stops.
      this.rescan = true;
      return;
    }
    void this.pump();
  }

  private async pump(): Promise<void> {
    if (this.pumping || this.stopped) return;
    this.pumping = true;
    try {
      do {
        this.rescan = false;
        while (!this.stopped && this.activeCount < this.concurrency) {
          const next = await this.claimNextFifo();
          if (!next) break;
          this.activeCount++;
          void this.runTask(next.id).finally(() => {
            this.activeCount--;
            this.kick();
          });
        }
      } while (this.rescan && !this.stopped);
    } catch (err) {
      console.error('[UltraHdrQueue] Failed to claim the next task:', err);
    } finally {
      this.pumping = false;
    }
  }

  private async claimNextFifo(): Promise<{ id: string } | null> {
    // FIFO by updatedAt ASC; atomic conditional update prevents double-claim.
    for (let attempt = 0; attempt < 3; attempt++) {
      // Items of projects in the recycle bin wait there until the project is restored.
      const candidate = await this.prisma.albumItemHdr.findFirst({
        where: { status: 'pending', project: { deletedAt: null } },
        orderBy: { updatedAt: 'asc' },
        select: { id: true },
      });
      if (!candidate) return null;
      const claimed = await this.prisma.albumItemHdr.updateMany({
        where: { id: candidate.id, status: 'pending' },
        data: { status: 'processing', error: null },
      });
      if (claimed.count === 1) return candidate;
    }
    return null;
  }

  private async assertGainMapsFit(
    userId: string,
    record: { gainMapKey: string | null; gainMapSize: bigint | null; optGainMapKey: string | null; optGainMapSize: bigint | null },
    files: Map<string, Buffer>,
  ): Promise<void> {
    if (!this.checkStorage) return;
    const stored = new Map<string, number>();
    if (record.gainMapKey) stored.set(record.gainMapKey, Number(record.gainMapSize ?? 0));
    if (record.optGainMapKey && !stored.has(record.optGainMapKey)) stored.set(record.optGainMapKey, Number(record.optGainMapSize ?? 0));
    let added = 0;
    for (const [key, buffer] of files) added += buffer.length - (stored.get(key) ?? 0);
    if (added <= 0) return;
    const { allowed, currentUsage, limit } = await this.checkStorage(userId, added);
    if (!allowed) {
      const over = (currentUsage + added - limit) / (1024 * 1024);
      throw new Error(`Storage quota exceeded (${over.toFixed(1)} MB over limit). The gain map was not saved.`);
    }
  }

  private async runTask(hdrId: string): Promise<void> {
    const record = await this.prisma.albumItemHdr.findUnique({
      where: { id: hdrId },
      include: { albumItem: true },
    });
    if (!record) return;

    const { userId, projectId, albumItemId, albumItem } = record;
    const targetHash = record.paramsHash;
    this.projectEvents?.notifyProjectChanged({ userId, projectId, itemId: albumItemId, reason: 'hdr-started' });
    const params = ultraHdrParamsFromRow(record);

    try {
      const rawKey = albumItem?.imageUrl;
      if (!rawKey) {
        throw new Error('Source album image is missing');
      }

      // 1. Generate full-resolution Raw Gain Map (streaming C++ uhdr_itm)
      const rawBuf = await this.storage.read(rawKey);
      const rawGm = await generateGainMapFromBuffer(rawBuf, params);
      const rawGmKey = hdrRawGainMapKey(userId, albumItemId);

      // 2. Generate 2K Opt Gain Map for instant Album Lightbox & Studio preview
      let optGmKey = rawGmKey;
      let optGmBuffer = rawGm.gainMapBuffer;
      const optSourceKey = albumItem?.optimizedUrl;
      if (optSourceKey && optSourceKey !== rawKey) {
        const optBuf = await this.storage.read(optSourceKey);
        const optGm = await generateGainMapFromBuffer(optBuf, params);
        optGmKey = hdrOptGainMapKey(userId, albumItemId);
        optGmBuffer = optGm.gainMapBuffer;
      }
      const optGmSize = optGmBuffer.length;

      // 3. Nothing is written unless it fits the storage limit. The files
      //    overwrite the item's earlier gain maps at the same keys, so only
      //    what they add beyond those counts.
      const files = new Map<string, Buffer>([[rawGmKey, rawGm.gainMapBuffer], [optGmKey, optGmBuffer]]);
      await this.assertGainMapsFit(userId, record, files);
      for (const [key, buffer] of files) await this.storage.save(key, buffer, 'image/jpeg');

      // 4. Store the result. The row may have changed while we computed:
      //    new params saved (and maybe queued again), or the row cleared.
      //    Each write is conditional so it never overwrites a newer status.
      const generated = {
        gainMapKey: rawGmKey,
        gainMapSize: BigInt(rawGm.gainMapBuffer.length),
        optGainMapKey: optGmKey,
        optGainMapSize: BigInt(optGmSize),
        gainMapMetadata: rawGm.metadata as any,
        generatedHash: targetHash,
        generatedAt: new Date(),
      };
      const asTargeted = await this.prisma.albumItemHdr.updateMany({
        where: { id: hdrId, status: 'processing', paramsHash: targetHash },
        data: { ...generated, status: 'ready', error: null },
      });
      if (asTargeted.count === 0) {
        // The params moved on. Keep the gain map (it is still the newest one
        // on disk); a row still marked processing becomes stale, a row queued
        // again stays pending and runs with its new params.
        const moved = await this.prisma.albumItemHdr.updateMany({
          where: { id: hdrId, status: 'processing' },
          data: { ...generated, status: 'stale', error: null },
        });
        const kept = moved.count > 0 ? moved : await this.prisma.albumItemHdr.updateMany({
          where: { id: hdrId },
          data: generated,
        });
        if (kept.count === 0) {
          // The row was cleared mid-run: nothing points at these files now.
          await Promise.allSettled(
            [...new Set([rawGmKey, optGmKey])].map((key) => this.storage.delete(key)),
          );
          return;
        }
      }

      this.projectEvents?.notifyProjectChanged({
        userId,
        projectId,
        reason: 'hdr-ready',
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[UltraHdrQueue] Task ${hdrId} failed:`, message);
      // Only a run that is still current may mark the row failed: a row that
      // was queued again or cleared meanwhile keeps its newer state.
      await this.prisma.albumItemHdr.updateMany({
        where: { id: hdrId, status: 'processing' },
        data: { status: 'failed', error: message.slice(0, 1000) },
      }).catch(() => {});
      this.projectEvents?.notifyProjectChanged({
        userId,
        projectId,
        reason: 'hdr-failed',
      });
    }
  }
}
