import crypto from 'node:crypto';
import type { Readable } from 'node:stream';
import type { PrismaClient } from '@prisma/client';
import { S3Storage } from '../storage/s3-storage';
import { IRepository } from '../db/repository';
import { decrypt } from '../utils/crypto';
import { GumroadStore } from '../services/store/gumroad-store';
import { DriveAuthError, DriveFactory } from '../services/drive';
import {
  loadDriveConnection,
  markDriveConnectionExpired,
  saveRefreshedTokens,
} from '../services/drive/connections';
import { chunkReadable } from '../utils/stream-chunks';
import { archiveFileName } from './export-manager';
import {
  applyPostWatermark,
  normalizePostWatermarkPayload,
  postWatermarkSettingSchema,
  type PostWatermarkConfig,
} from '../utils/watermark';

/** Max concurrent release jobs. */
const MAX_CONCURRENT_DELIVERIES = 1;

const HEARTBEAT_INTERVAL_MS = 10_000;
const REAPER_INTERVAL_MS = 60_000;
/** Only persist drive progress once this many bytes have moved since the last write. */
const PROGRESS_WRITE_INTERVAL = 4 * 1024 * 1024;

// 48 h TTL on delivery tasks (success or failure)
const TTL_48H = () => Math.floor(Date.now() / 1000) + 2 * 86400;

function parseCoverWatermarkSetting(value: unknown): PostWatermarkConfig | null {
  if (!value || typeof value !== 'object') return null;
  try {
    return normalizePostWatermarkPayload(postWatermarkSettingSchema.parse(value));
  } catch {
    return null;
  }
}

export interface DeliveryTask {
  id: string;
  userId: string;
  exportTaskId: string;
  destination: 'drive' | 'gumroad';
  productId?: string;
  /** Which connected drive a `drive` release targets. */
  driveConnectionId?: string;
  /** Provider id of that drive, surfaced so the UI can label progress. */
  driveProvider?: string;
  phase?: string;
  status: 'pending' | 'processing' | 'completed' | 'failed';
  bytesTransferred: number;
  totalBytes?: number;
  externalId?: string;
  externalUrl?: string;
  error?: string;
  createdAt: number;
}

/** The name the user gave the archive, which may differ from its storage key. */
function exportFileName(exportTask: { packageName?: string; s3Key: string }, exportTaskId: string): string {
  return archiveFileName(exportTask.packageName || exportTask.s3Key.split('/').pop(), `export_${exportTaskId}`);
}

export class DeliveryManager {
  private readonly workerId = crypto.randomUUID();
  private running = 0;
  private loopTimer: ReturnType<typeof setTimeout> | null = null;
  private reaperTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private repository: IRepository,
    private exportStorage: S3Storage,
    private prisma?: PrismaClient,
    private storage?: S3Storage,
  ) {}

  // ─── Public API ────────────────────────────────────────────────────────────

  /**
   * Submit an upload job for a completed export.
   * Returns the deliveryTaskId immediately — caller should poll GET /api/deliveries/:id.
   */
  async startDelivery(
    userId: string,
    exportTaskId: string,
    options: {
      destination?: 'drive' | 'gumroad';
      productId?: string;
      driveConnectionId?: string;
      driveProvider?: string;
    } = {},
  ): Promise<string> {
    const taskId = crypto.randomUUID();
    const data: DeliveryTask = {
      id: taskId,
      userId,
      exportTaskId,
      destination: options.destination ?? 'drive',
      productId: options.productId,
      driveConnectionId: options.driveConnectionId,
      driveProvider: options.driveProvider,
      status: 'pending',
      bytesTransferred: 0,
      createdAt: Date.now(),
    };
    await this.repository.saveDeliveryTask(userId, taskId, data);
    this.scheduleLoop(0);
    return taskId;
  }

  async getTask(userId: string, taskId: string): Promise<DeliveryTask | undefined> {
    return this.repository.getDeliveryTask(userId, taskId);
  }

  // ─── Worker Loop ───────────────────────────────────────────────────────────

  startWorkerLoop(): void {
    this.scheduleLoop(0);
    this.reaperTimer = setInterval(() => this.reap(), REAPER_INTERVAL_MS);
    console.log(`[DeliveryManager] Worker loop started (worker=${this.workerId}, max=${MAX_CONCURRENT_DELIVERIES})`);
  }

  stopWorkerLoop(): void {
    if (this.loopTimer) clearTimeout(this.loopTimer);
    if (this.reaperTimer) clearInterval(this.reaperTimer);
  }

  private scheduleLoop(delayMs: number): void {
    if (this.loopTimer) clearTimeout(this.loopTimer);
    this.loopTimer = setTimeout(() => this.loop(), delayMs);
  }

  private async loop(): Promise<void> {
    if (this.running >= MAX_CONCURRENT_DELIVERIES) {
      this.scheduleLoop(5_000);
      return;
    }

    const task = await this.repository.claimNextDeliveryTask(this.workerId).catch((e) => {
      console.error('[DeliveryManager] claimNextDeliveryTask error:', e);
      return null;
    });

    if (!task) {
      this.scheduleLoop(5_000);
      return;
    }

    this.running++;
    this.runDeliveryTask(task).finally(() => {
      this.running--;
      this.scheduleLoop(0);
    });

    if (this.running < MAX_CONCURRENT_DELIVERIES) this.scheduleLoop(0);
  }

  // ─── Delivery Pipeline ─────────────────────────────────────────────────────

  private async runDeliveryTask(task: any): Promise<void> {
    const { id: taskId, userId, exportTaskId, destination } = task;
    console.log(`[DeliveryManager] Starting delivery ${taskId} (${destination}) for export ${exportTaskId}`);

    const heartbeatInterval = setInterval(async () => {
      await this.repository.heartbeatDeliveryTask(taskId).catch(() => {});
    }, HEARTBEAT_INTERVAL_MS);

    try {
      if (destination === 'gumroad') {
        await this.runGumroadPublish(task);
        return;
      }
      await this.runDrivePublish(task);
    } catch (err: any) {
      console.error(`[DeliveryManager] ${taskId} error:`, err);
      await this.repository.saveDeliveryTask(userId, taskId, {
        ...task,
        status: 'failed',
        error: err.message,
        expiresAt: TTL_48H(),
      });
      if (destination === 'gumroad' && task.productId && this.prisma) {
        await this.prisma.product.update({
          where: { id: task.productId },
          data: { status: 'failed', errorMsg: err.message },
        }).catch(() => {});
        await this.recordStoreUploadHistory({
          userId,
          productId: task.productId,
          status: 'failed',
          error: err.message,
        }).catch((e) => console.warn('[DeliveryManager] Failed to record release history:', e));
      }
      if (destination !== 'gumroad') {
        if (err instanceof DriveAuthError && task.driveConnectionId && this.prisma) {
          await markDriveConnectionExpired(this.prisma, task.driveConnectionId);
        }
        await this.recordDriveReleaseHistory(task, { status: 'failed', error: err.message })
          .catch((e) => console.warn('[DeliveryManager] Failed to record release history:', e));
      }
    } finally {
      clearInterval(heartbeatInterval);
    }
  }

  private async recordStoreUploadHistory(args: {
    userId: string;
    productId: string;
    status: 'success' | 'failed';
    externalId?: string | null;
    targetUrl?: string | null;
    error?: string | null;
  }): Promise<void> {
    if (!this.prisma) return;
    const product = await this.prisma.product.findFirst({
      where: { id: args.productId, userId: args.userId },
      select: { id: true, storeId: true, title: true, exportTaskId: true, store: { select: { platform: true } } },
    });
    await this.prisma.storeUploadHistory.create({
      data: {
        userId: args.userId,
        productId: product?.id ?? args.productId,
        storeId: product?.storeId ?? null,
        exportTaskId: product?.exportTaskId ?? null,
        platform: product?.store?.platform ?? 'gumroad',
        title: product?.title ?? null,
        status: args.status,
        externalId: args.externalId ?? null,
        targetUrl: args.targetUrl ?? null,
        error: args.error ?? null,
      },
    });
  }

  /** Release history entry for a drive upload (storefronts use recordStoreUploadHistory). */
  private async recordDriveReleaseHistory(
    task: any,
    args: { status: 'success' | 'failed'; externalId?: string | null; targetUrl?: string | null; error?: string | null },
  ): Promise<void> {
    if (!this.prisma) return;
    // A task claimed straight from the queue has no provider attached yet, so a
    // failure raised before the connection loads still needs it looked up.
    let provider: string | undefined = task.driveProvider;
    if (!provider && task.driveConnectionId) {
      const connection = await this.prisma.driveConnection.findUnique({
        where: { id: task.driveConnectionId },
        select: { provider: true },
      });
      provider = connection?.provider;
    }

    await this.prisma.storeUploadHistory.create({
      data: {
        userId: task.userId,
        driveConnectionId: task.driveConnectionId ?? null,
        exportTaskId: task.exportTaskId ?? null,
        platform: provider ?? 'drive',
        title: task.fileName ?? null,
        status: args.status,
        externalId: args.externalId ?? null,
        targetUrl: args.targetUrl ?? null,
        error: args.error ?? null,
      },
    });
  }

  // ─── Drive Release ─────────────────────────────────────────────────────────

  private async runDrivePublish(task: any): Promise<void> {
    const { id: taskId, userId, exportTaskId } = task;

    if (!this.prisma) {
      throw new Error('DeliveryManager: Prisma client not configured for drive delivery');
    }

    const exportTask = await this.repository.getExportTask(userId, exportTaskId);
    if (!exportTask || exportTask.status !== 'completed' || !exportTask.s3Key) {
      throw new Error('Source export is not completed or has no S3 key');
    }

    const connectionId = task.driveConnectionId;
    if (!connectionId) {
      throw new Error('This release has no drive selected. Please pick a drive on the Exports page.');
    }
    const connection = await loadDriveConnection(this.prisma, userId, connectionId);
    if (!connection) {
      throw new Error('The selected drive is no longer connected.');
    }

    const provider = DriveFactory.getProvider(connection.provider);
    const fileName = exportFileName(exportTask, exportTaskId);
    const totalBytes = Number(exportTask.size || 0);
    if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
      throw new Error('Source export is missing a valid size');
    }

    // Carried on the task so failure history can name the file and provider.
    task.fileName = fileName;
    task.driveProvider = connection.provider;

    await this.repository.saveDeliveryTask(userId, taskId, {
      ...task,
      status: 'processing',
      phase: 'uploading',
      totalBytes,
    });

    let lastPersistedBytes = 0;
    const result = await provider.upload(connection.session, {
      fileName,
      totalBytes,
      openStream: async () => {
        try {
          return await this.exportStorage.readStream(exportTask.s3Key);
        } catch (err: any) {
          if (err.name === 'NoSuchKey' || err.code === 'NoSuchKey') {
            throw new Error('Source export file no longer exists in storage. Please generate a new export.');
          }
          throw err;
        }
      },
      onProgress: async (bytesTransferred) => {
        // Providers can report progress far more often than is worth a write.
        if (bytesTransferred !== totalBytes && bytesTransferred - lastPersistedBytes < PROGRESS_WRITE_INTERVAL) return;
        lastPersistedBytes = bytesTransferred;
        await this.repository.saveDeliveryTask(userId, taskId, {
          ...task,
          status: 'processing',
          phase: 'uploading',
          totalBytes,
          bytesTransferred,
        });
      },
      onTokenRefresh: async (tokens) => {
        await saveRefreshedTokens(this.prisma!, connection.id, tokens);
      },
    });

    await this.repository.saveDeliveryTask(userId, taskId, {
      ...task,
      status: 'completed',
      phase: null,
      totalBytes,
      bytesTransferred: totalBytes,
      externalId: result.fileId,
      externalUrl: result.url ?? undefined,
      expiresAt: TTL_48H(),
    });

    await this.recordDriveReleaseHistory(task, {
      status: 'success',
      externalId: result.fileId,
      targetUrl: result.url,
    }).catch((e) => console.warn('[DeliveryManager] Failed to record release history:', e));

    console.log(`[DeliveryManager] ${taskId} released to ${provider.label} (${result.fileId})`);
  }


  // ─── Gumroad Publish ───────────────────────────────────────────────────────

  private async runGumroadPublish(task: any): Promise<void> {
    const { id: taskId, userId, exportTaskId, productId } = task;

    if (!this.prisma) {
      throw new Error('DeliveryManager: Prisma client not configured for Gumroad delivery');
    }
    if (!productId) {
      throw new Error('Gumroad delivery is missing productId');
    }

    const exportTask = await this.repository.getExportTask(userId, exportTaskId);
    if (!exportTask || exportTask.status !== 'completed' || !exportTask.s3Key) {
      throw new Error('Source export is not completed or has no S3 key');
    }

    const product = await this.prisma.product.findFirst({
      where: { id: productId, userId },
      include: { store: true },
    });
    if (!product) throw new Error('Product not found');
    if (!product.store) throw new Error('Product store missing');

    const accessToken = decrypt(product.store.accessToken);
    const gumroad = new GumroadStore();

    const totalBytes = Number(exportTask.size || 0);
    if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
      throw new Error('Source export is missing a valid size');
    }

    const filename = exportFileName(exportTask, exportTaskId);

    await this.repository.saveDeliveryTask(userId, taskId, {
      ...task,
      status: 'processing',
      phase: 'uploading',
      totalBytes,
    });
    await this.prisma.product.update({
      where: { id: product.id },
      data: { status: 'publishing', errorMsg: null },
    });

    // ── 1. Presign + multipart upload to Gumroad's S3 ──────────────────────
    console.log(`[Gumroad] presign filename=${filename} totalBytes=${totalBytes}`);
    const presign = await gumroad.presignUpload(accessToken, filename, totalBytes);
    console.log(`[Gumroad] presign ok: uploadId=${presign.uploadId} parts=${presign.parts.length} key=${presign.key}`);

    let uploaded = 0;
    const partSize = GumroadStore.partSize;
    const ackedParts: { partNumber: number; etag: string }[] = [];

    let zipStream: Readable;
    try {
      zipStream = await this.exportStorage.readStream(exportTask.s3Key);
    } catch (err: any) {
      if (err.name === 'NoSuchKey' || err.code === 'NoSuchKey') {
        throw new Error('Source export file no longer exists in storage. Please generate a new export.');
      }
      throw err;
    }
    let aborted = false;
    try {
      let partIndex = 0;
      for await (const chunk of chunkReadable(zipStream, partSize)) {
        const part = presign.parts[partIndex];
        if (!part) {
          throw new Error(`Missing presigned URL for part ${partIndex + 1}`);
        }
        console.log(`[Gumroad] uploading part ${part.partNumber} (${chunk.length} bytes)`);
        const etag = await gumroad.uploadPart(part.presignedUrl, chunk);
        console.log(`[Gumroad] part ${part.partNumber} ack etag=${etag}`);
        ackedParts.push({ partNumber: part.partNumber, etag });
        uploaded += chunk.length;
        partIndex++;
        await this.repository.saveDeliveryTask(userId, taskId, {
          ...task,
          status: 'processing',
          phase: 'uploading',
          totalBytes,
          bytesTransferred: uploaded,
        });
      }
      if (uploaded !== totalBytes) {
        throw new Error(`Upload finished early: ${uploaded}/${totalBytes} bytes`);
      }
      if (ackedParts.length !== presign.parts.length) {
        throw new Error(`Expected ${presign.parts.length} parts, only uploaded ${ackedParts.length}`);
      }
    } catch (err) {
      aborted = true;
      try {
        await gumroad.abortUpload(accessToken, presign.uploadId, presign.key);
      } catch (abortErr) {
        console.warn('[DeliveryManager] Gumroad abort failed:', abortErr);
      }
      throw err;
    } finally {
      zipStream.destroy();
    }

    if (aborted) return; // unreachable; throw above unwinds

    // ── 2. Complete multipart upload ──────────────────────────────────────
    await this.repository.saveDeliveryTask(userId, taskId, {
      ...task,
      status: 'processing',
      phase: 'finalizing',
      totalBytes,
      bytesTransferred: uploaded,
    });
    const fileUrl = await gumroad.completeUpload(accessToken, presign.uploadId, presign.key, ackedParts);
    console.log(`[Gumroad] completeUpload fileUrl=${fileUrl}`);

    if (product.attachToExisting) {
      await this.attachToGumroadProduct(task, product, accessToken, gumroad, fileUrl, totalBytes);
      return;
    }

    // ── 3. Create the product (draft) with the file_url attached ──────────
    await this.repository.saveDeliveryTask(userId, taskId, {
      ...task,
      status: 'processing',
      phase: 'creating',
      totalBytes,
      bytesTransferred: uploaded,
    });
    const tags = Array.isArray(product.tags) ? (product.tags as any[]).map(String) : [];
    const created = await gumroad.createProduct(accessToken, {
      name: product.title,
      priceCents: product.priceCents,
      currency: product.currency,
      description: product.description ?? undefined,
      tags,
      taxonomyId: product.taxonomyId ?? undefined,
      fileUrl,
    });
    console.log(`[Gumroad] createProduct id=${created.id} files=${(created.files ?? []).length}`);

    // Verify the file actually attached. The create response only returns a populated
    // `files` array when exactly one file is attached; for safety we re-fetch the
    // product to confirm at least one file is present.
    let attachedFiles: any[] = Array.isArray((created as any).files) ? (created as any).files : [];
    if (attachedFiles.length === 0) {
      try {
        const refreshed = await gumroad.getProduct(accessToken, created.id);
        attachedFiles = Array.isArray(refreshed?.files) ? refreshed.files : [];
        console.log(`[Gumroad] re-fetched product files=${attachedFiles.length}`);
      } catch (refreshErr) {
        console.warn('[Gumroad] failed to re-fetch product for verification:', refreshErr);
      }
    }
    if (attachedFiles.length === 0) {
      throw new Error(
        `Gumroad accepted the product (${created.id}) but the zip file did not attach. ` +
        `This usually means the multipart upload uploaded zero bytes. Aborting before publish.`
      );
    }

    await this.prisma.product.update({
      where: { id: product.id },
      data: { gumroadProductId: created.id, gumroadFileUrl: fileUrl },
    });

    // ── 4. Add covers (best-effort; requires public URLs reachable by Gumroad)
    const coverItems = Array.isArray(product.coverItems) ? (product.coverItems as any[]) : [];
    if (coverItems.length > 0) {
      await this.repository.saveDeliveryTask(userId, taskId, {
        ...task,
        status: 'processing',
        phase: 'covers',
        totalBytes,
        bytesTransferred: uploaded,
      });
      for (const item of coverItems) {
        try {
          const album = await this.prisma.albumItem.findFirst({
            where: { id: String(item.albumItemId), userId },
          });
          if (!album) continue;
          const key = item.useRaw ? album.imageUrl : (album.optimizedUrl || album.imageUrl);
          if (!key) continue;
          // Use the main storage instance for covers (album S3 bucket)
          if (!this.storage) throw new Error('Main storage not available for signing cover URLs');
          const watermarkSetting = parseCoverWatermarkSetting(item.watermarkSettings);
          const watermarkEnabled = Boolean(watermarkSetting?.enabled && watermarkSetting.text.trim());
          let coverUrl: string;
          if (watermarkEnabled) {
            const sourceBuffer = await this.storage.read(key);
            const watermarkedBuffer = await applyPostWatermark(sourceBuffer, watermarkSetting);
            const coverKey = `${userId}/gumroad-covers/${product.id}/${crypto.randomUUID()}.jpg`;
            await this.exportStorage.save(coverKey, watermarkedBuffer, 'image/jpeg');
            coverUrl = await this.exportStorage.getPresignedUrl(coverKey, 60 * 60);
          } else {
            coverUrl = await this.storage.getPresignedUrl(key, 60 * 60);
          }
          await gumroad.addCover(accessToken, created.id, coverUrl);
        } catch (coverErr: any) {
          console.warn('[DeliveryManager] Add cover failed (continuing):', coverErr?.message || coverErr);
        }
      }
    }

    // ── 5. Publish (skipped when the product was created unpublished) ────
    let externalUrl = created.short_url ?? null;
    if (product.publish) {
      await this.repository.saveDeliveryTask(userId, taskId, {
        ...task,
        status: 'processing',
        phase: 'publishing',
        totalBytes,
        bytesTransferred: uploaded,
      });
      const enabled = await gumroad.enableProduct(accessToken, created.id);
      externalUrl = enabled.short_url ?? null;
      console.log(`[Gumroad] enabled product ${created.id} short_url=${externalUrl}`);
    }

    await this.prisma.product.update({
      where: { id: product.id },
      data: {
        status: product.publish ? 'published' : 'draft',
        gumroadShortUrl: externalUrl,
      },
    });

    await this.repository.saveDeliveryTask(userId, taskId, {
      ...task,
      status: 'completed',
      phase: null,
      totalBytes,
      bytesTransferred: totalBytes,
      externalId: created.id,
      externalUrl,
      expiresAt: TTL_48H(),
    });

    await this.recordStoreUploadHistory({
      userId,
      productId: product.id,
      status: 'success',
      externalId: created.id,
      targetUrl: externalUrl,
    }).catch((e) => console.warn('[DeliveryManager] Failed to record upload history:', e));

    console.log(`[DeliveryManager] ${taskId} ${product.publish ? 'published' : 'uploaded unpublished'} Gumroad product ${created.id}`);
  }

  /**
   * Final step of a release into a product that already exists on Gumroad: the
   * uploaded file joins the product's files, and its title, price, covers and
   * published state stay as the seller left them.
   */
  private async attachToGumroadProduct(
    task: any,
    product: { id: string; title: string; gumroadProductId: string | null },
    accessToken: string,
    gumroad: GumroadStore,
    fileUrl: string,
    totalBytes: number,
  ): Promise<void> {
    const { id: taskId, userId } = task;
    const gumroadProductId = product.gumroadProductId;
    if (!gumroadProductId) {
      throw new Error('This release has no Gumroad product selected.');
    }

    await this.repository.saveDeliveryTask(userId, taskId, {
      ...task,
      status: 'processing',
      phase: 'attaching',
      totalBytes,
      bytesTransferred: totalBytes,
    });
    const updated = await gumroad.attachFileToProduct(accessToken, gumroadProductId, fileUrl);
    const externalUrl: string | null = updated?.short_url ?? null;
    console.log(`[Gumroad] attached file to existing product ${gumroadProductId} files=${(updated?.files ?? []).length}`);

    await this.prisma!.product.update({
      where: { id: product.id },
      data: {
        title: typeof updated?.name === 'string' && updated.name ? updated.name : product.title,
        status: updated?.published === false ? 'draft' : 'published',
        gumroadFileUrl: fileUrl,
        gumroadShortUrl: externalUrl,
        errorMsg: null,
      },
    });

    await this.repository.saveDeliveryTask(userId, taskId, {
      ...task,
      status: 'completed',
      phase: null,
      totalBytes,
      bytesTransferred: totalBytes,
      externalId: gumroadProductId,
      externalUrl: externalUrl ?? undefined,
      expiresAt: TTL_48H(),
    });

    await this.recordStoreUploadHistory({
      userId,
      productId: product.id,
      status: 'success',
      externalId: gumroadProductId,
      targetUrl: externalUrl,
    }).catch((e) => console.warn('[DeliveryManager] Failed to record upload history:', e));

    console.log(`[DeliveryManager] ${taskId} added export to existing Gumroad product ${gumroadProductId}`);
  }

  private async reap(): Promise<void> {
    try {
      const count = await this.repository.reapStaleDeliveryTasks(2);
      if (count > 0) {
        console.log(`[DeliveryManager] Reaped ${count} stale delivery task(s)`);
        this.scheduleLoop(0);
      }
    } catch (e) {
      console.error('[DeliveryManager] Reaper error:', e);
    }
  }
}
