import { randomUUID } from 'node:crypto';
import type { PostWatermarkConfig } from '../utils/watermark';
import {
  StorageLimitError,
  type CampaignMediaService,
  type ImportSource,
  type PostMediaInput,
  type ResolvedImportMedia,
} from './campaign-media';

/**
 * Background queue that turns batches of media into campaign draft posts. The
 * web's batch create and the MCP bulk post tool both queue here, so a batch
 * started by an agent is the same kind of task as one started on the page.
 * Tasks live in memory and are dropped 30 minutes after they finish.
 */

export type CampaignPostBatchStatus = 'queued' | 'running' | 'completed' | 'failed';

/** One media item of a queued post. */
export type CampaignPostBatchMedia =
  | { kind: 'upload'; base64: string; name?: string }
  | { kind: 'import'; source: ImportSource };

/** One post to create. `itemId` is the caller's id for it in the results. */
export type CampaignPostBatchJob = {
  itemId: string;
  label: string;
  content?: string;
  aiGenerated?: boolean;
  media: CampaignPostBatchMedia[];
};

export type CampaignPostBatchResult = {
  itemId: string;
  label: string;
  status: CampaignPostBatchStatus;
  ok: boolean;
  postId?: string;
  /** The first media id, which single-media callers read. */
  mediaId?: string;
  mediaIds?: string[];
  /** How many media items got the watermark; videos never do. */
  watermarkedCount?: number;
  error?: string;
};

export type CampaignPostBatchTask = {
  id: string;
  userId: string;
  campaignId: string;
  jobs: CampaignPostBatchJob[];
  watermarkSetting: PostWatermarkConfig | null;
  status: CampaignPostBatchStatus;
  total: number;
  completed: number;
  results: CampaignPostBatchResult[];
  error?: string;
  createdAt: number;
  updatedAt: number;
};

export type SerializedCampaignPostBatch = ReturnType<typeof serializeCampaignPostBatch>;

export function serializeCampaignPostBatch(task: CampaignPostBatchTask) {
  return {
    batchId: task.id,
    campaignId: task.campaignId,
    status: task.status,
    total: task.total,
    completed: task.completed,
    results: task.results,
    error: task.error,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
}

const sourceKey = (source: ImportSource) =>
  source.kind === 'library' ? `library:${source.libraryId}:${source.itemId}` : `album:${source.projectId}:${source.itemId}`;

export interface CampaignPostBatchOptions {
  campaignMedia: CampaignMediaService;
  /** Called after each post is created, to refresh open campaign pages. */
  onPostCreated?: (userId: string, campaignId: string, postId: string) => void;
  maxActiveTasks?: number;
  maxPostConcurrency?: number;
  retentionMs?: number;
}

export class CampaignPostBatchQueue {
  private tasks = new Map<string, CampaignPostBatchTask>();
  private pending: string[] = [];
  private active = 0;
  private readonly maxActiveTasks: number;
  private readonly maxPostConcurrency: number;
  private readonly retentionMs: number;

  constructor(private readonly options: CampaignPostBatchOptions) {
    this.maxActiveTasks = options.maxActiveTasks ?? 2;
    this.maxPostConcurrency = options.maxPostConcurrency ?? 4;
    this.retentionMs = options.retentionMs ?? 30 * 60 * 1000;
  }

  /** Queue a batch and return its task; it starts as soon as a slot is free. */
  enqueue(params: { userId: string; campaignId: string; jobs: CampaignPostBatchJob[]; watermarkSetting: PostWatermarkConfig | null }): CampaignPostBatchTask {
    const now = Date.now();
    const task: CampaignPostBatchTask = {
      id: randomUUID(),
      userId: params.userId,
      campaignId: params.campaignId,
      jobs: params.jobs,
      watermarkSetting: params.watermarkSetting,
      status: 'queued',
      total: params.jobs.length,
      completed: 0,
      results: params.jobs.map((job) => ({ itemId: job.itemId, label: job.label, status: 'queued', ok: false })),
      createdAt: now,
      updatedAt: now,
    };
    this.tasks.set(task.id, task);
    this.pending.push(task.id);
    void this.startNext();
    return task;
  }

  /** A task the user owns, or undefined. */
  get(userId: string, taskId: string): CampaignPostBatchTask | undefined {
    const task = this.tasks.get(taskId);
    return task && task.userId === userId ? task : undefined;
  }

  /** Resolves once the task settles or `waitMs` passes, whichever is first. */
  async wait(userId: string, taskId: string, waitMs: number): Promise<CampaignPostBatchTask | undefined> {
    const deadline = Date.now() + waitMs;
    let task = this.get(userId, taskId);
    while (task && (task.status === 'queued' || task.status === 'running') && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(500, Math.max(0, deadline - Date.now()))));
      task = this.get(userId, taskId);
    }
    return task;
  }

  private cleanup() {
    const now = Date.now();
    for (const [id, task] of this.tasks) {
      if ((task.status === 'completed' || task.status === 'failed') && now - task.updatedAt > this.retentionMs) {
        this.tasks.delete(id);
      }
    }
  }

  private async startNext() {
    while (this.active < this.maxActiveTasks && this.pending.length > 0) {
      const nextId = this.pending.shift();
      if (!nextId) return;
      const task = this.tasks.get(nextId);
      if (!task || task.status !== 'queued') continue;
      this.active++;
      void this.process(task);
    }
  }

  private async process(task: CampaignPostBatchTask) {
    const { campaignMedia, onPostCreated } = this.options;
    task.status = 'running';
    task.updatedAt = Date.now();

    try {
      // Resolve every library/album source up front in one batched query. If
      // any cannot be resolved (deleted since it was picked, say), resolve them
      // one by one so only the posts that use a missing item fail.
      const sources = new Map<string, ImportSource>();
      for (const job of task.jobs) {
        for (const media of job.media) {
          if (media.kind === 'import') sources.set(sourceKey(media.source), media.source);
        }
      }
      const resolved = new Map<string, ResolvedImportMedia>();
      if (sources.size > 0) {
        const list = [...sources.values()];
        try {
          const items = await campaignMedia.resolveImportSources(task.userId, list);
          list.forEach((source, index) => resolved.set(sourceKey(source), items[index]));
        } catch {
          await Promise.all(list.map(async (source) => {
            try {
              const [one] = await campaignMedia.resolveImportSources(task.userId, [source]);
              resolved.set(sourceKey(source), one);
            } catch {
              /* left unresolved; the posts that use it fail below */
            }
          }));
        }
      }

      const queue = [...task.jobs];
      let storageFull: string | null = null;

      const runOne = async (job: CampaignPostBatchJob) => {
        const result = task.results.find((item) => item.itemId === job.itemId);
        if (!result) return;
        result.status = 'running';
        task.updatedAt = Date.now();

        try {
          if (storageFull) throw new Error(storageFull);
          const media: PostMediaInput[] = job.media.map((item) => {
            if (item.kind === 'upload') return { kind: 'data', base64: item.base64, name: item.name };
            const found = resolved.get(sourceKey(item.source));
            if (!found) throw new Error(`Media item not found or unsupported: ${sourceKey(item.source)}`);
            return { kind: 'stored', item: found };
          });
          const created = await campaignMedia.createMediaPost(
            task.userId,
            task.campaignId,
            { content: job.content, aiGenerated: job.aiGenerated, media },
            task.watermarkSetting,
          );
          onPostCreated?.(task.userId, task.campaignId, created.postId);
          result.status = 'completed';
          result.ok = true;
          result.postId = created.postId;
          result.mediaId = created.media[0]?.id;
          result.mediaIds = created.media.map((item) => item.id);
          result.watermarkedCount = created.media.filter((item) => item.watermarked).length;
        } catch (err: any) {
          // Later posts would hit the same storage limit, so they fail fast.
          if (err instanceof StorageLimitError) storageFull = err.message;
          result.status = 'failed';
          result.error = err?.message || 'Failed to create post';
        } finally {
          task.completed = task.results.filter((item) => item.status === 'completed' || item.status === 'failed').length;
          task.updatedAt = Date.now();
        }
      };

      const worker = async () => {
        while (queue.length > 0) {
          const next = queue.shift();
          if (!next) break;
          await runOne(next);
        }
      };

      const workerCount = Math.min(this.maxPostConcurrency, queue.length);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));

      task.status = 'completed';
      task.completed = task.total;
      task.updatedAt = Date.now();
    } catch (error: any) {
      task.status = 'failed';
      task.error = error?.message || 'Failed to create batch';
      task.results = task.results.map((result) => (
        result.status === 'queued' || result.status === 'running'
          ? { ...result, status: 'failed', ok: false, error: task.error }
          : result
      ));
      task.completed = task.total;
      task.updatedAt = Date.now();
    } finally {
      this.active = Math.max(0, this.active - 1);
      this.cleanup();
      void this.startNext();
    }
  }
}
