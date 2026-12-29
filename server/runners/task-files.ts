import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import sharp from 'sharp';
import type { ModelInputType } from '../../src/types';
import { detectMediaType } from '../services/media-ingest';
import type { S3Storage } from '../storage/s3-storage';
import { probeMediaSeconds } from '../utils/video-utils';
import { isOwnStorageKey } from '../utils/storage-ownership';
import { assertSafeReferenceImageUrl } from '../utils/url-safety';

/** Files that belong to runner tasks: uploaded results, and references that had to be converted. */
const TASK_FILES_PREFIX = 'runner-files/';
/** How long a finished task's result is kept, so Retry can save it again without rendering. */
const KEEP_RESULT_MS = 24 * 60 * 60 * 1000;
const KEEP_FINGERPRINT_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_REFERENCE_BYTES = 1024 * 1024 * 1024;

/** Image formats every runner reads. Others are converted to PNG first. */
const RUNNER_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

export interface ReferenceFile {
  storageKey: string;
  sha256: string;
  bytes: number;
  mimeType: string;
  durationSeconds?: number;
}

export const taskFileKey = (userId: string, taskId: string, name: string) => `${TASK_FILES_PREFIX}${userId}/${taskId}/${name}`;

/** Reference files and results of runner tasks, in storage. */
export class RunnerTaskFiles {
  constructor(private prisma: PrismaClient, private storage: S3Storage) {}

  /** Describe one reference of a job. Links, data URLs and unusual image formats are first saved as a file of the task. */
  async describe(userId: string, taskId: string, index: number, type: ModelInputType, source: string): Promise<ReferenceFile> {
    if (source.startsWith('data:') || /^https?:\/\//.test(source)) {
      return this.saveReference(userId, taskId, index, type, await this.fetchReference(source));
    }
    if (!isOwnStorageKey(userId, source)) throw new Error('A reference file is not stored in this account.');

    let stat;
    try {
      stat = await this.storage.stat(source);
    } catch {
      throw new Error(`Reference ${type} not found in storage: ${source}`);
    }
    const known = await this.prisma.mediaFingerprint.findUnique({ where: { key: source } });
    if (known && known.etag === stat.etag && known.bytes === stat.size && known.mimeType.startsWith(`${type}/`)) {
      return { storageKey: source, sha256: known.sha256, bytes: known.bytes, mimeType: known.mimeType, durationSeconds: known.durationSeconds ?? undefined };
    }
    if (stat.size > MAX_REFERENCE_BYTES) throw new Error(`Reference ${type} is too large.`);

    const bytes = await this.storage.read(source);
    const detected = detectMediaType(bytes.subarray(0, 4096));
    if (type === 'image' && (!detected || !RUNNER_IMAGE_TYPES.has(detected.mimeType))) {
      return this.saveReference(userId, taskId, index, type, bytes);
    }
    const file = await this.inspect(type, bytes);
    const record = { userId, etag: stat.etag, sha256: file.sha256, bytes: file.bytes, mimeType: file.mimeType, durationSeconds: file.durationSeconds ?? null };
    await this.prisma.mediaFingerprint.upsert({ where: { key: source }, create: { key: source, ...record }, update: { ...record, createdAt: new Date() } });
    return { storageKey: source, ...file };
  }

  /** Delete the files of tasks that are gone, or finished more than a day ago, and old fingerprints. */
  async cleanUp(now = Date.now()): Promise<void> {
    const keysByTask = new Map<string, string[]>();
    for (const { key, lastModified } of await this.storage.listObjectsWithMetadata(TASK_FILES_PREFIX)) {
      // A file being uploaded right now may belong to a task that is not saved yet.
      if (lastModified && now - lastModified.getTime() < 60 * 60 * 1000) continue;
      const taskId = key.split('/')[2];
      keysByTask.set(taskId, [...(keysByTask.get(taskId) ?? []), key]);
    }
    const tasks = await this.prisma.runnerTask.findMany({
      where: { id: { in: Array.from(keysByTask.keys()) } },
      select: { id: true, finishedAt: true },
    });
    const keep = new Set(tasks.filter((task) => !task.finishedAt || now - task.finishedAt.getTime() < KEEP_RESULT_MS).map((task) => task.id));
    for (const [taskId, keys] of keysByTask) {
      if (keep.has(taskId)) continue;
      await this.prisma.runnerTask.updateMany({ where: { id: taskId }, data: { outputKey: null } });
      for (const key of keys) await this.storage.delete(key);
    }
    await this.prisma.mediaFingerprint.deleteMany({ where: { createdAt: { lt: new Date(now - KEEP_FINGERPRINT_MS) } } });
  }

  private async fetchReference(source: string): Promise<Buffer> {
    if (source.startsWith('data:')) return Buffer.from(source.slice(source.indexOf(',') + 1), 'base64');
    await assertSafeReferenceImageUrl(source);
    const response = await fetch(source, { redirect: 'error' });
    if (!response.ok) throw new Error(`Failed to download a reference file: ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  }

  private async saveReference(userId: string, taskId: string, index: number, type: ModelInputType, original: Buffer): Promise<ReferenceFile> {
    let bytes = original;
    if (type === 'image' && !RUNNER_IMAGE_TYPES.has(detectMediaType(original.subarray(0, 4096))?.mimeType ?? '')) {
      try {
        bytes = await sharp(original).rotate().png().toBuffer();
      } catch {
        throw new Error('A reference image is in a format that cannot be read.');
      }
    }
    const file = await this.inspect(type, bytes);
    const storageKey = taskFileKey(userId, taskId, `input-${index}`);
    await this.storage.save(storageKey, bytes, file.mimeType);
    return { storageKey, ...file };
  }

  private async inspect(type: ModelInputType, bytes: Buffer): Promise<Omit<ReferenceFile, 'storageKey'>> {
    // An MP4 box can hold either sound or pictures; the job says which one this is.
    const detected = detectMediaType(bytes.subarray(0, 4096), type === 'audio' ? 'audio/mp4' : undefined);
    if (detected?.kind !== type) throw new Error(`A reference file is not a usable ${type}.`);
    const durationSeconds = type === 'image' ? undefined : await probeMediaSeconds(bytes);
    if (type !== 'image' && !durationSeconds) throw new Error(`Could not read the length of a reference ${type}.`);
    return { sha256: crypto.createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, mimeType: detected.mimeType, durationSeconds };
  }
}
