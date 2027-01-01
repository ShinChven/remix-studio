import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient, type RunnerTask } from '@prisma/client';
import {
  getProviderRecordModels,
  resolveSupportedAspectRatio,
  resolveSupportedOption,
  type Job,
  type JobLora,
  type ModelConfig,
  type ModelInputType,
  type RunnerJobStatus,
} from '../../src/types';
import type { ProviderRepository } from '../db/provider-repository';
import type { ProjectRepository } from '../db/project-repository';
import type { ProjectEventPublisher, ProjectLiveEventReason } from '../live/project-live-hub';
import type { ImageProcessor } from '../queue/image-processor';
import type { QueuedJob } from '../queue/queue-manager';
import type { VideoProcessor } from '../queue/video-processor';
import type { S3Storage } from '../storage/s3-storage';
import { describeRatio } from '../../src/lib/remix-size';
import { Semaphore } from '../utils/concurrency';
import { loraKeyOf, splitModelKey } from './models';
import type { CompleteRequest, RunnerProgress, RunnerTaskRequest } from './protocol';
import type { RunnerSettingsStore } from './settings';
import type { RunnerTaskFiles } from './task-files';
import type { RunnerTaskQueue, TaskChange } from './task-queue';

/** Results saved at once: making thumbnails needs the whole file in memory. */
const SAVE_CONCURRENCY = 2;
const UNSAVED_BATCH = 20;
/** Live progress of one task goes out at most this often. */
const PROGRESS_INTERVAL_MS = 2000;

type ProgressPublisher = (userId: string, projectId: string, status: RunnerJobStatus) => void;

const STATUS_SELECT = {
  jobId: true, projectId: true, state: true, runnerName: true, noRunnerSince: true, progress: true, user: { select: { runnerWaitMinutes: true } },
} satisfies Prisma.RunnerTaskSelect;

export function toJobStatus(task: Prisma.RunnerTaskGetPayload<{ select: typeof STATUS_SELECT }>): RunnerJobStatus {
  if (task.state === 'running') {
    const { stage, step, total } = (task.progress ?? {}) as Partial<RunnerProgress>;
    return { jobId: task.jobId, state: 'running', runnerName: task.runnerName ?? undefined, stage, step, total };
  }
  if (!task.noRunnerSince) return { jobId: task.jobId, state: 'queued' };
  return { jobId: task.jobId, state: 'waiting_for_runner', deadlineAt: task.noRunnerSince.getTime() + task.user.runnerWaitMinutes * 60_000 };
}

/**
 * Remix Studio jobs on the user's own runners: turns a job into a task for the
 * runner queue, keeps the job in step with it, and saves its result to the album.
 *
 * A job is "pending" while its task waits, so it can be edited, deleted or moved
 * to the recycle bin like any other waiting job, and "processing" once a runner
 * took it.
 */
export class RunnerJobs {
  private adding = new Map<string, Promise<void>>();
  private saving = new Set<string>();
  private savingUnsaved = false;
  private saveSlots = new Semaphore(SAVE_CONCURRENCY);
  private lastProgressAt = new Map<string, number>();
  private queue!: RunnerTaskQueue;

  constructor(
    private prisma: PrismaClient,
    private providers: ProviderRepository,
    private projects: ProjectRepository,
    private storage: S3Storage,
    private files: RunnerTaskFiles,
    private settings: RunnerSettingsStore,
    private imageProcessor: ImageProcessor,
    private videoProcessor: VideoProcessor,
    private projectEvents: ProjectEventPublisher,
    private publishProgress: ProgressPublisher,
  ) {}

  setQueue(queue: RunnerTaskQueue) {
    this.queue = queue;
  }

  /** Hand a pending job to the runner queue. One at a time per user, which keeps their order. */
  enqueue(queued: QueuedJob, providerId: string): Promise<void> {
    const { userId, projectId, job } = queued;
    const next = (this.adding.get(userId) ?? Promise.resolve()).then(async () => {
      try {
        await this.add(queued, providerId);
      } catch (error: any) {
        console.error(`[RunnerJobs] Job ${job.id} could not be queued:`, error?.message);
        await this.updateJob(userId, projectId, job.id, { status: 'failed', error: error?.message || 'Could not queue this job', taskId: null as any });
      }
    }).catch((error) => console.error(`[RunnerJobs] Job ${job.id}:`, error));
    this.adding.set(userId, next);
    void next.finally(() => {
      if (this.adding.get(userId) === next) this.adding.delete(userId);
    });
    return next;
  }

  /** Stop a project's tasks: it is going to the recycle bin, or being deleted. Its jobs become drafts again. */
  async cancelProject(userId: string, projectId: string): Promise<void> {
    await this.adding.get(userId);
    await this.cancel(userId, { projectId });
  }

  /**
   * Stop the tasks of single jobs, which become drafts again. A job whose result
   * already arrived is left to finish. Returns the jobs that were stopped.
   */
  async cancelJobs(userId: string, jobIds: string[]): Promise<string[]> {
    const tasks = await this.cancel(userId, { jobId: { in: jobIds } });
    // One event per project, which also settles the batches these jobs were part of.
    for (const projectId of new Set(tasks.map((task) => task.projectId))) {
      this.projectEvents.notifyProjectChanged({ userId, projectId, reason: 'jobs.changed' });
    }
    return tasks.map((task) => task.jobId);
  }

  /** A runner working on one of these tasks hears of it with its next heartbeat or report. */
  private async cancel(userId: string, where: Prisma.RunnerTaskWhereInput) {
    const tasks = await this.prisma.$transaction(async (tx) => {
      // Only tasks this statement stopped: one may complete at the same moment, and its result is kept.
      const stopped = await tx.runnerTask.updateManyAndReturn({
        where: { ...where, userId, state: { in: ['queued', 'running'] } },
        data: { state: 'cancelled', finishedAt: new Date(), leaseExpiresAt: null, noRunnerSince: null, progress: Prisma.DbNull },
        select: { id: true, jobId: true, projectId: true },
      });
      await tx.job.updateMany({
        where: { taskId: { in: stopped.map((task) => task.id) }, userId, status: { in: ['pending', 'processing'] } },
        data: { status: 'draft', taskId: null, error: null },
      });
      return stopped;
    });
    for (const task of tasks) this.lastProgressAt.delete(task.id);
    if (tasks.length > 0) await this.queue.runnerChanged(userId);
    return tasks;
  }

  /** Where each of a user's unfinished runner jobs stands, by job id. */
  async statuses(userId: string, where: { projectId?: string; jobIds?: string[] } = {}): Promise<Map<string, RunnerJobStatus>> {
    const tasks = await this.prisma.runnerTask.findMany({
      where: { userId, state: { in: ['queued', 'running'] }, projectId: where.projectId, ...(where.jobIds ? { jobId: { in: where.jobIds } } : {}) },
      select: STATUS_SELECT,
    });
    return new Map(tasks.map((task) => [task.jobId, toJobStatus(task)]));
  }

  /** Send a task's progress to the open project page, at most every two seconds unless the stage changed. */
  progressed(task: RunnerTask, progress: RunnerProgress): void {
    const previous = (task.progress ?? {}) as Partial<RunnerProgress>;
    const now = Date.now();
    if (previous.stage === progress.stage && now - (this.lastProgressAt.get(task.id) ?? 0) < PROGRESS_INTERVAL_MS) return;
    this.lastProgressAt.set(task.id, now);
    const { stage, step, total } = progress;
    this.publishProgress(task.userId, task.projectId, { jobId: task.jobId, state: 'running', runnerName: task.runnerName ?? undefined, stage, step, total });
  }

  /** Keep the job in step with its task. Every write checks that the job still belongs to this task. */
  async onTaskChange(task: RunnerTask, change: TaskChange): Promise<void> {
    if (change !== 'running') this.lastProgressAt.delete(task.id);
    if (change === 'completed') {
      void this.save(task);
      return;
    }
    const status = { queued: 'pending', running: 'processing', failed: 'failed' }[change];
    const { count } = await this.prisma.job.updateMany({
      where: { id: task.jobId, taskId: task.id, status: { in: ['pending', 'processing'] } },
      data: { status, ...(change === 'failed' ? { error: task.error || 'The runner could not finish this job', taskId: null } : {}) },
    });
    if (count > 0) this.notify(task.userId, task.projectId, task.jobId, change === 'failed' ? 'job.failed' : 'job.updated');
  }

  /** Save results whose saving was cut off by a restart, a few at a time until none are left. */
  async saveUnsaved(): Promise<void> {
    if (this.savingUnsaved) return;
    this.savingUnsaved = true;
    try {
      const tried = [...this.saving];
      for (;;) {
        const tasks = await this.prisma.runnerTask.findMany({
          where: { id: { notIn: tried }, state: 'completed', savedAt: null, outputKey: { not: null }, job: { status: 'processing' } },
          take: UNSAVED_BATCH,
          orderBy: { finishedAt: 'asc' },
        });
        if (tasks.length === 0) return;
        tried.push(...tasks.map((task) => task.id));
        await Promise.all(tasks.map((task) => this.save(task)));
      }
    } finally {
      this.savingUnsaved = false;
    }
  }

  private async add(queued: QueuedJob, providerId: string): Promise<void> {
    const { userId, projectId, job } = queued;
    const current = await this.prisma.job.findFirst({ where: { id: job.id, projectId, userId }, select: { status: true, taskId: true } });
    if (current?.status !== 'pending') return;
    if (current.taskId) {
      const task = await this.prisma.runnerTask.findFirst({ where: { id: current.taskId, userId } });
      if (task?.state === 'queued' || task?.state === 'running') return;
      // Rendered already, but saving it failed: save it again instead of rendering again.
      if (task?.state === 'completed' && !task.savedAt && task.outputKey) {
        await this.updateJob(userId, projectId, job.id, { status: 'processing' });
        void this.save(task);
        return;
      }
    }

    const { maxWaitingJobsPerUser } = await this.settings.get();
    const waiting = await this.prisma.runnerTask.count({ where: { userId, state: 'queued' } });
    if (waiting >= maxWaitingJobsPerUser) {
      throw new Error(`You already have ${waiting} jobs waiting for a runner, which is the limit. Try again when some have finished.`);
    }

    const provider = await this.providers.getProvider(userId, providerId);
    if (!provider) throw new Error('Provider not found or was deleted');
    const modelKey = queued.modelConfigId || job.modelConfigId;
    if (!modelKey || !splitModelKey(modelKey)) throw new Error('Choose a Remix Runner model for this project first.');
    const model = getProviderRecordModels(provider).find((candidate) => candidate.id === modelKey);

    const taskId = randomUUID();
    const { request, settings } = await this.buildRequest(queued, taskId, model);
    const added = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.job.updateMany({
        where: { id: job.id, userId, status: 'pending', taskId: current.taskId },
        data: { taskId, providerId, modelConfigId: modelKey, filename: job.filename || job.id, error: null, format: queued.format || job.format, ...settings },
      });
      if (count === 0) return false;
      await tx.runnerTask.create({
        data: {
          id: taskId, userId, jobId: job.id, projectId, providerId, modelKey, modelName: model?.name ?? modelKey, request: request as unknown as Prisma.InputJsonValue,
          loraKeys: (request.options.loras ?? []).map((lora) => loraKeyOf(modelKey, lora)),
        },
      });
      return true;
    });
    if (!added) return;
    this.notify(userId, projectId, job.id, 'job.updated');
    await this.queue.taskAdded({ id: taskId, userId });
  }

  private async buildRequest(queued: QueuedJob, taskId: string, model: ModelConfig | undefined) {
    const { job } = queued;
    const output = queued.projectType === 'video' ? 'video' : 'image';
    if (queued.projectType && queued.projectType !== output) throw new Error('Remix Runner models make images and videos, not this kind of project.');
    if (model && model.category !== output) throw new Error(`${model.name} does not make ${output}s.`);
    const upscales = model?.task === 'upscale';
    if (!upscales && !job.prompt?.trim()) throw new Error('Write a prompt first.');

    const options = model?.options;
    const aspectRatio = resolveSupportedAspectRatio(queued.aspectRatio || job.aspectRatio, options?.aspectRatios) || '1:1';
    const settings: Pick<Job, 'aspectRatio' | 'quality' | 'resolution' | 'duration'> = output === 'image'
      ? { ...(upscales ? {} : { aspectRatio }), quality: resolveSupportedOption(queued.quality || job.quality, options?.qualities) || options?.qualities?.[0] || '2K' }
      : {
          ...(upscales ? {} : { aspectRatio, duration: queued.duration ?? job.duration ?? options?.durations?.[0] }),
          resolution: resolveSupportedOption(queued.resolution || job.resolution, options?.resolutions) || options?.resolutions?.[0],
        };

    const sources: { type: ModelInputType; source: string }[] = [
      ...(job.imageContexts ?? []).map((source) => ({ type: 'image' as const, source })),
      ...(job.videoContexts ?? []).map((source) => ({ type: 'video' as const, source })),
      ...(job.audioContexts ?? []).map((source) => ({ type: 'audio' as const, source })),
    ];
    if (model) checkInputCounts(model, sources.map(({ type }) => type));
    const inputs: RunnerTaskRequest['inputs'] = [];
    const roles = frameRoles(model);
    // A single image is the start frame unless the job makes it the end frame.
    const endOnly = roles.length === 2 && (job.imageContexts?.length ?? 0) === 1 && (queued.singleFrame || job.singleFrame) === 'end';
    const frames = endOnly ? roles.slice(1) : roles;
    for (const [index, { type, source }] of sources.entries()) {
      // Images come first, so their index is also their place among the frames.
      const role = (type === 'image' && frames[index]) || 'reference';
      inputs.push({ index, type, role, ...await this.files.describe(queued.userId, taskId, index, type, source) });
    }
    if (model) checkInputLengths(model, inputs);
    const loras = job.loras ?? [];
    if (model && loras.length > 0) checkLoras(model, loras);
    const request: RunnerTaskRequest = {
      prompt: upscales ? '' : job.prompt, inputs, output: { type: output },
      options: { ...settings, ...(loras.length > 0 ? { loras: loras.map(({ key, strength }) => ({ key, strength })) } : {}) },
      ...(loras.length > 0 ? { loraNames: loras.map((lora) => lora.name) } : {}),
    };
    return { request, settings };
  }

  private async save(task: RunnerTask): Promise<void> {
    if (this.saving.has(task.id) || !task.outputKey) return;
    this.saving.add(task.id);
    const release = await this.saveSlots.acquire();
    const { userId, projectId, jobId } = task;
    try {
      const job = await this.projects.getJob(userId, projectId, jobId);
      if (!job || job.taskId !== task.id) return;
      const bytes = await this.storage.read(task.outputKey);
      const request = task.request as unknown as RunnerTaskRequest;
      const result = task.result as unknown as CompleteRequest | null;
      // An upscale was asked for without a shape or length: it has those of its source.
      const aspectRatio = request.options.aspectRatio || !result ? job.aspectRatio : describeRatio(result.width, result.height);
      const shared = {
        userId, projectId, job, aspectRatio, modelConfigId: job.modelConfigId, providerId: job.providerId,
        runner: { name: task.runnerName ?? '', seed: result?.seed, ...(job.loras ? { loras: job.loras } : {}) },
      };
      if (request.output.type === 'video') {
        await this.videoProcessor.processCompletedVideo({ ...shared, videoBytes: bytes, mimeType: task.outputMimeType ?? undefined, resolution: job.resolution, duration: request.options.duration });
      } else {
        await this.imageProcessor.processCompletedImage({ ...shared, imageBytes: bytes, format: job.format, quality: job.quality });
      }
      // The processors record a failure on the job, and leave its task id for Retry.
      const saved = await this.prisma.job.findFirst({ where: { id: jobId }, select: { status: true } });
      if (saved && saved.status !== 'completed') return;
      await this.prisma.runnerTask.updateMany({ where: { id: task.id }, data: { savedAt: new Date(), outputKey: null } });
      await this.storage.delete(task.outputKey);
    } catch (error: any) {
      console.error(`[RunnerJobs] Saving the result of job ${jobId} failed:`, error?.message);
      await this.updateJob(userId, projectId, jobId, { status: 'failed', error: `The result could not be saved: ${error?.message || 'unknown error'}` })
        .catch((updateError) => console.error(`[RunnerJobs] Job ${jobId}:`, updateError));
    } finally {
      release();
      this.saving.delete(task.id);
    }
  }

  private async updateJob(userId: string, projectId: string, jobId: string, updates: Partial<Job>): Promise<void> {
    await this.projects.updateJob(userId, projectId, jobId, updates);
    this.notify(userId, projectId, jobId, updates.status === 'failed' ? 'job.failed' : 'job.updated');
  }

  private notify(userId: string, projectId: string, jobId: string, reason: ProjectLiveEventReason): void {
    this.projectEvents.notifyProjectChanged({ userId, projectId, jobId, reason });
  }
}

/** A model made for a start and an end frame takes the images in that order instead of as references. */
function frameRoles(model: ModelConfig | undefined): ('first_frame' | 'last_frame')[] {
  const roles = model?.inputLimits?.image?.roles ?? [];
  if (roles.includes('reference')) return [];
  return (['first_frame', 'last_frame'] as const).filter((role) => roles.includes(role));
}

/**
 * A LoRA no runner has right now is not refused: the job waits for one that has
 * it, as it does for a model whose runner is offline.
 */
function checkLoras(model: ModelConfig, loras: JobLora[]): void {
  if (!model.loras) throw new Error(`${model.name} does not take LoRAs.`);
  if (loras.length > model.loras.max) throw new Error(`${model.name} takes at most ${model.loras.max} LoRAs at once.`);
}

function checkInputCounts(model: ModelConfig, types: ModelInputType[]): void {
  if (model.task === 'upscale' && (types.length !== 1 || types[0] !== model.category)) {
    throw new Error(`${model.name} enlarges one ${model.category} at a time: attach exactly one ${model.category} and nothing else.`);
  }
  const limits = model.inputLimits;
  if (!limits) return;
  for (const type of ['image', 'video', 'audio'] as const) {
    const count = types.filter((candidate) => candidate === type).length;
    if (type === 'image' && frameRoles(model).length > 0) {
      if (count > frameRoles(model).length) throw new Error(`${model.name} takes a start frame and an end frame: attach at most ${frameRoles(model).length} images.`);
      continue;
    }
    const limit = limits[type]?.roles.includes('reference') ? limits[type].maxFiles : 0;
    if (count > limit) throw new Error(limit === 0 ? `${model.name} does not accept reference ${type}s.` : `${model.name} accepts at most ${limit} reference ${type}s.`);
  }
  if (types.length > limits.maxFiles) throw new Error(`${model.name} accepts at most ${limits.maxFiles} reference files.`);
}

function checkInputLengths(model: ModelConfig, inputs: RunnerTaskRequest['inputs']): void {
  for (const type of ['video', 'audio'] as const) {
    const limit = model.inputLimits?.[type];
    const lengths = inputs.filter((input) => input.type === type).map((input) => input.durationSeconds ?? 0);
    if (!limit || lengths.length === 0) continue;
    if (lengths.some((length) => length < (limit.minSeconds ?? 0) || length > (limit.maxSeconds ?? Infinity))) {
      throw new Error(`${model.name} needs each reference ${type} to be ${limit.minSeconds ?? 0} to ${limit.maxSeconds ?? 'any number of'} seconds long.`);
    }
    if (lengths.reduce((sum, length) => sum + length, 0) > (limit.maxTotalSeconds ?? Infinity)) {
      throw new Error(`${model.name} accepts at most ${limit.maxTotalSeconds} seconds of reference ${type} in total.`);
    }
  }
}
