import { randomInt } from 'node:crypto';
import sharp from 'sharp';
import { Prisma, PrismaClient } from '@prisma/client';
import { ProviderRepository } from '../db/provider-repository';
import { ProjectRepository } from '../db/project-repository';
import { S3Storage } from '../storage/s3-storage';
import { buildGenerator } from '../generators/build-generator';
import { buildTextGenerator } from '../generators/build-text-generator';
import { buildAudioGenerator } from '../generators/build-audio-generator';
import { buildVideoGenerator } from '../generators/build-video-generator';
import {
  CivitaiGenerationConfig,
  Job,
  ProviderType,
  Project,
  ProjectType,
  RunnerJobStatus,
  ModelConfig,
  PROVIDER_MODELS_MAP,
  parseAudioProjectConfig,
  resolveCustomModels,
  getAllProviderRecordModels,
  getProviderRecordModels,
  resolveSupportedAspectRatio,
  resolveSupportedOption,
  QUEUE_MONITOR_PAGE_SIZE,
  QueueMonitorJob,
  QueueMonitorJobPage,
  QueueMonitorProject,
  QueueMonitorProvider,
  QueueMonitorStatus,
  QueueMonitorView,
} from '../../src/types';
import { ImageProcessor } from './image-processor';
import { TextProcessor } from './text-processor';
import { VideoProcessor } from './video-processor';
import { AudioProcessor } from './audio-processor';
import { DetachedPoller } from './detached-poller';
import type { ComfyUIRunner } from './comfyui-runner';
import type { RunnerJobs } from '../runners/runner-jobs';
import {
  CIVITAI_MAX_ROLLED_SEED,
  civitaiImageToImageSize,
  civitaiParamsModelLabel,
  civitaiVideoEngine,
  closestCivitaiAspectRatio,
  isCivitaiVideo,
  resolveCivitaiVideoSettings,
} from '../../src/lib/civitai';
import { ImageGenerator } from '../generators/image-generator';
import { VideoGenerator } from '../generators/video-generator';
import { assertSafeReferenceImageUrl } from '../utils/url-safety';
import { createProviderUploadCache } from '../services/provider-upload-cache';
import type { ProjectEventPublisher, ProjectLiveEventReason } from '../live/project-live-hub';

export interface QueuedJob {
  userId: string;
  projectId: string;
  job: Job;
  projectType?: ProjectType;
  aspectRatio?: string;
  quality?: string;
  background?: string;
  format?: string;
  modelConfigId?: string;
  // Text generation settings
  systemPrompt?: string;
  temperature?: number;
  maxTokens?: number;
  // Video generation settings
  duration?: number;
  resolution?: string;
  sound?: 'on' | 'off';
  singleFrame?: 'start' | 'end';
}

/**
 * QueueManager manages parallel AI generation tasks globally across all users.
 * It enforces per-provider concurrency limits and ensures task persistence.
 */
/**
 * Build the full model list for a provider record: built-in models + resolved custom variants.
 */
const getAllModels = getProviderRecordModels;

function inferImageMimeType(value: string): string {
  const dataUrlMatch = value.match(/^data:(image\/[\w+.-]+);base64,/i);
  if (dataUrlMatch?.[1]) return dataUrlMatch[1].toLowerCase();

  try {
    const pathname = value.startsWith('http') ? new URL(value).pathname : value;
    const ext = pathname.split('.').pop()?.toLowerCase();
    switch (ext) {
      case 'jpg':
      case 'jpeg':
        return 'image/jpeg';
      case 'webp':
        return 'image/webp';
      case 'gif':
        return 'image/gif';
      case 'bmp':
        return 'image/bmp';
      case 'svg':
        return 'image/svg+xml';
      case 'heic':
        return 'image/heic';
      case 'heif':
        return 'image/heif';
      case 'png':
      default:
        return 'image/png';
    }
  } catch {
    return 'image/png';
  }
}

type MonitorProvider = { id: string; name: string; type: ProviderType; concurrency: number; models: ModelConfig[] };

export type MonitorScope = { projectId?: string; providerId?: string };

/** What the queue monitor counts for one project, one provider, or everything. */
interface MonitorGroup {
  pendingJobs: number;
  processingJobs: number;
  failedJobs: number;
  queuedJobs: number;
  waitingJobs: number;
  runningJobs: number;
  detachedJobs: number;
  latestJobAt: number;
  providerId?: string;
  /** The unfinished jobs on its first page. */
  activeIds: string[];
}

const newMonitorGroup = (): MonitorGroup => ({
  pendingJobs: 0, processingJobs: 0, failedJobs: 0, queuedJobs: 0, waitingJobs: 0, runningJobs: 0, detachedJobs: 0, latestJobAt: 0, activeIds: [],
});

function monitorGroup(groups: Map<string, MonitorGroup>, id: string): MonitorGroup {
  let group = groups.get(id);
  if (!group) groups.set(id, (group = newMonitorGroup()));
  return group;
}

const MONITOR_ACTIVE_STATUSES = ['processing', 'pending'];
/** Running jobs, then waiting ones ("processing" sorts after "pending"), each oldest first. */
const MONITOR_ACTIVE_ORDER = [{ status: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }] satisfies Prisma.JobOrderByWithRelationInput[];

const MONITOR_PROJECT_SELECT = { id: true, name: true, type: true, status: true, providerId: true } satisfies Prisma.ProjectSelect;

/** The columns a queue monitor row shows. Jobs also carry their whole workflow, which it does not. */
const MONITOR_JOB_SELECT = {
  id: true, projectId: true, providerId: true, modelConfigId: true, prompt: true, status: true, createdAt: true, taskId: true, error: true,
  aspectRatio: true, quality: true, format: true, duration: true, resolution: true, sound: true, civitaiParams: true,
  project: { select: MONITOR_PROJECT_SELECT },
} satisfies Prisma.JobSelect;

type MonitorJobRow = Prisma.JobGetPayload<{ select: typeof MONITOR_JOB_SELECT }>;

/** Jobs of a project, or of a provider: its own, and those of its projects that name none. */
function monitorScopeWhere({ projectId, providerId }: MonitorScope): Prisma.JobWhereInput {
  return {
    ...(projectId ? { projectId } : {}),
    ...(providerId ? { OR: [{ providerId }, { providerId: null, project: { providerId } }] } : {}),
  };
}

function toMonitorProjectType(value: string | null | undefined): ProjectType {
  return value === 'text' || value === 'video' || value === 'audio' ? value : 'image';
}

function toQueueState(
  job: { id: string; status: string; taskId: string | null },
  queuedJobIds: ReadonlyMap<string, string>,
  runnerJobs: ReadonlyMap<string, RunnerJobStatus>,
): QueueMonitorJob['queueState'] {
  if (job.status === 'failed') return 'failed';
  const runner = runnerJobs.get(job.id);
  if (runner) return runner.state === 'running' ? 'running' : runner.state === 'queued' ? 'queued' : 'waiting';
  if (queuedJobIds.has(job.id)) return 'queued';
  if (job.status === 'processing') return job.taskId ? 'detached' : 'running';
  return 'waiting';
}

function toMonitorJob(
  row: MonitorJobRow,
  providers: MonitorProvider[],
  queuedJobIds: ReadonlyMap<string, string>,
  runnerJobs: ReadonlyMap<string, RunnerJobStatus>,
): QueueMonitorJob {
  const providerId = row.providerId || row.project.providerId || undefined;
  const provider = providerId ? providers.find((candidate) => candidate.id === providerId) : undefined;
  const modelConfigId = row.modelConfigId ?? undefined;
  // A Civitai job's model is the checkpoint or video engine it carries, not a provider model.
  const civitaiParams = row.civitaiParams as CivitaiGenerationConfig | null;
  const civitaiModelName = civitaiParams && (isCivitaiVideo(civitaiParams) || civitaiParams.model?.name)
    ? civitaiParamsModelLabel(civitaiParams)
    : undefined;

  return {
    id: row.id,
    projectId: row.projectId,
    projectName: row.project.name,
    projectType: toMonitorProjectType(row.project.type),
    providerId,
    providerName: provider?.name,
    providerType: provider?.type,
    modelConfigId,
    modelName: (modelConfigId ? provider?.models.find((model) => model.id === modelConfigId)?.name : undefined) ?? civitaiModelName,
    prompt: row.prompt,
    status: row.status as QueueMonitorJob['status'],
    queueState: toQueueState(row, queuedJobIds, runnerJobs),
    runner: runnerJobs.get(row.id),
    createdAt: row.createdAt.getTime(),
    taskId: row.taskId ?? undefined,
    error: row.error ?? undefined,
    aspectRatio: row.aspectRatio ?? undefined,
    quality: row.quality ?? undefined,
    format: row.format ?? undefined,
    duration: row.duration ?? undefined,
    resolution: row.resolution ?? undefined,
    sound: row.sound ?? undefined,
  };
}

export class QueueManager {
  private activeJobs: Map<string, number> = new Map(); // providerId -> active count
  private queues: Map<string, QueuedJob[]> = new Map(); // providerId -> pending jobs
  // Jobs that are waiting in an in-memory provider queue but have not consumed
  // a provider concurrency slot yet.
  private queuedJobIds: Map<string, string> = new Map();
  // Jobs that currently consume a provider slot (executing or detached).
  // Maps to the providerId so callers can release the right slot.
  private activeJobIds: Map<string, string> = new Map();
  private processingLoops: Map<string, boolean> = new Map();
  // ComfyUI projects have no provider; their jobs are handed to this runner.
  private comfyRunner?: ComfyUIRunner;
  // Jobs for the user's own machines go to the runner queue.
  private runnerJobs?: RunnerJobs;

  constructor(
    private prisma: PrismaClient,
    private providerRepo: ProviderRepository,
    private projectRepo: ProjectRepository,
    private storage: S3Storage,
    private imageProcessor: ImageProcessor,
    private textProcessor: TextProcessor,
    private videoProcessor: VideoProcessor,
    private audioProcessor: AudioProcessor,
    private detachedPoller: DetachedPoller,
    private projectEvents?: ProjectEventPublisher
  ) {
    this.detachedPoller.start();
  }

  public setComfyRunner(runner: ComfyUIRunner) {
    this.comfyRunner = runner;
  }

  public setRunnerJobs(runnerJobs: RunnerJobs) {
    this.runnerJobs = runnerJobs;
  }

  // Expose poller method if explicitly requested (e.g. from routes)
  public async pollDetachedTasks() {
    await this.detachedPoller.pollDetachedTasks();
  }

  /**
   * The queue monitor: counts per project or provider, and the first page of
   * each one's jobs. `includeJobs: false` reads the counts alone.
   */
  public async getMonitorStatus(userId: string, view: QueueMonitorView, { includeJobs = true }: { includeJobs?: boolean } = {}): Promise<QueueMonitorStatus> {
    const providers = await this.getMonitorProviders(userId);

    const queuedProviderCounts = new Map<string, number>();
    for (const [providerId, queue] of this.queues) {
      for (const queued of queue) {
        if (queued.userId !== userId) continue;
        queuedProviderCounts.set(providerId, (queuedProviderCounts.get(providerId) || 0) + 1);
      }
    }

    // What an unfinished job is doing depends on this process's queues, so those
    // are read row by row. Failed jobs only pile up: the database counts them.
    const [activeRows, failedGroups] = await Promise.all([
      this.prisma.job.findMany({
        where: { userId, status: { in: MONITOR_ACTIVE_STATUSES }, project: { deletedAt: null } },
        select: { id: true, projectId: true, providerId: true, status: true, taskId: true, createdAt: true },
        orderBy: MONITOR_ACTIVE_ORDER,
      }),
      this.prisma.job.groupBy({
        by: ['projectId', 'providerId'],
        where: { userId, status: 'failed', project: { deletedAt: null } },
        _count: { _all: true },
        _max: { createdAt: true },
      }),
    ]);
    const projectRows = await this.prisma.project.findMany({
      where: { userId, id: { in: Array.from(new Set([...activeRows, ...failedGroups].map((row) => row.projectId))) } },
      select: MONITOR_PROJECT_SELECT,
    });
    const projectById = new Map(projectRows.map((project) => [project.id, project]));
    const runnerJobs = await this.getRunnerJobStatuses(userId, providers);

    const all = newMonitorGroup();
    const byProject = new Map<string, MonitorGroup>();
    const byProvider = new Map<string, MonitorGroup>();
    /** The groups a job counts towards, or none if its project was deleted meanwhile. */
    const groupsOf = (row: { projectId: string; providerId: string | null }): MonitorGroup[] => {
      const project = projectById.get(row.projectId);
      if (!project) return [];
      const providerId = row.providerId || project.providerId || undefined;
      const projectGroup = monitorGroup(byProject, project.id);
      projectGroup.providerId ??= providerId;
      return [all, projectGroup, ...(providerId ? [monitorGroup(byProvider, providerId)] : [])];
    };
    for (const row of activeRows) {
      const state = toQueueState(row, this.queuedJobIds, runnerJobs);
      for (const group of groupsOf(row)) {
        if (row.status === 'pending') group.pendingJobs++;
        else group.processingJobs++;
        if (state === 'queued') group.queuedJobs++;
        else if (state === 'waiting') group.waitingJobs++;
        else if (state === 'running') group.runningJobs++;
        else if (state === 'detached') group.detachedJobs++;
        group.latestJobAt = Math.max(group.latestJobAt, row.createdAt.getTime());
        if (group.activeIds.length < QUEUE_MONITOR_PAGE_SIZE) group.activeIds.push(row.id);
      }
    }
    for (const row of failedGroups) {
      for (const group of groupsOf(row)) {
        group.failedJobs += row._count._all;
        group.latestJobAt = Math.max(group.latestJobAt, row._max.createdAt?.getTime() ?? 0);
      }
    }

    const groups = view === 'projects' ? byProject : byProvider;
    const jobsByGroup = includeJobs
      ? await this.getMonitorFirstPages(userId, view, groups, providers, runnerJobs)
      : new Map<string, QueueMonitorJob[]>();
    const countsOf = ({ pendingJobs, processingJobs, failedJobs, queuedJobs, waitingJobs, runningJobs, detachedJobs }: MonitorGroup) =>
      ({ pendingJobs, processingJobs, failedJobs, queuedJobs, waitingJobs, runningJobs, detachedJobs });

    const activeSlotsOf = (provider: MonitorProvider) =>
      provider.type === 'RemixRunner' ? byProvider.get(provider.id)?.runningJobs ?? 0 : this.activeJobs.get(provider.id) || 0;

    const totals = {
      projects: byProject.size,
      providers: providers.length,
      ...countsOf(all),
      activeSlots: providers.reduce((total, provider) => total + activeSlotsOf(provider), 0),
      concurrency: providers.reduce((total, provider) => total + provider.concurrency, 0),
    };

    const buildProjectRows = (): QueueMonitorProject[] => {
      const providerById = new Map(providers.map((provider) => [provider.id, provider]));
      return Array.from(byProject, ([projectId, group]) => {
        const project = projectById.get(projectId)!;
        return {
          id: projectId,
          name: project.name,
          type: toMonitorProjectType(project.type),
          status: project.status === 'archived' ? 'archived' as const : 'active' as const,
          providerId: group.providerId,
          providerName: group.providerId ? providerById.get(group.providerId)?.name : undefined,
          ...countsOf(group),
          latestJobAt: group.latestJobAt || undefined,
          jobs: jobsByGroup.get(projectId) ?? [],
        };
      }).sort((a, b) => {
        const activeDelta = (b.processingJobs + b.pendingJobs) - (a.processingJobs + a.pendingJobs);
        if (activeDelta !== 0) return activeDelta;
        return (b.latestJobAt || 0) - (a.latestJobAt || 0);
      });
    };

    const buildProviderRows = (): QueueMonitorProvider[] => providers.map((provider) => {
      const activeSlots = activeSlotsOf(provider);
      return {
        id: provider.id,
        name: provider.name,
        type: provider.type,
        concurrency: provider.concurrency,
        activeSlots,
        availableSlots: Math.max(0, provider.concurrency - activeSlots),
        ...countsOf(byProvider.get(provider.id) ?? newMonitorGroup()),
        ...(provider.type === 'RemixRunner' ? {} : { queuedJobs: queuedProviderCounts.get(provider.id) || 0 }),
        jobs: jobsByGroup.get(provider.id) ?? [],
      };
    }).sort((a, b) => {
      const activeDelta = (b.activeSlots + b.queuedJobs + b.waitingJobs) - (a.activeSlots + a.queuedJobs + a.waitingJobs);
      if (activeDelta !== 0) return activeDelta;
      return a.name.localeCompare(b.name);
    });

    return {
      view,
      updatedAt: Date.now(),
      totals,
      projects: view === 'projects' ? buildProjectRows() : undefined,
      providers: view === 'providers' ? buildProviderRows() : undefined,
    };
  }

  /**
   * One page of a project's or provider's jobs in the queue monitor: running and
   * waiting ones first, in queue order, then failed ones, newest first.
   */
  public async getMonitorJobs(userId: string, scope: MonitorScope, page: number): Promise<QueueMonitorJobPage> {
    const where: Prisma.JobWhereInput = { userId, project: { deletedAt: null }, ...monitorScopeWhere(scope) };
    const activeWhere: Prisma.JobWhereInput = { ...where, status: { in: MONITOR_ACTIVE_STATUSES } };
    const failedWhere: Prisma.JobWhereInput = { ...where, status: 'failed' };
    const [active, failed, providers] = await Promise.all([
      this.prisma.job.count({ where: activeWhere }),
      this.prisma.job.count({ where: failedWhere }),
      this.getMonitorProviders(userId),
    ]);

    const total = active + failed;
    const pages = Math.max(1, Math.ceil(total / QUEUE_MONITOR_PAGE_SIZE));
    const current = Math.min(Math.max(1, page), pages);
    const skip = (current - 1) * QUEUE_MONITOR_PAGE_SIZE;
    const rows = skip < active
      ? await this.prisma.job.findMany({ where: activeWhere, select: MONITOR_JOB_SELECT, orderBy: MONITOR_ACTIVE_ORDER, skip, take: QUEUE_MONITOR_PAGE_SIZE })
      : [];
    if (rows.length < QUEUE_MONITOR_PAGE_SIZE && failed > 0) {
      rows.push(...await this.prisma.job.findMany({
        where: failedWhere,
        select: MONITOR_JOB_SELECT,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: Math.max(0, skip - active),
        take: QUEUE_MONITOR_PAGE_SIZE - rows.length,
      }));
    }
    const runnerJobs = await this.getRunnerJobStatuses(userId, providers);
    return { items: rows.map((row) => toMonitorJob(row, providers, this.queuedJobIds, runnerJobs)), total, page: current, pages };
  }

  private async getMonitorProviders(userId: string): Promise<MonitorProvider[]> {
    const records = await this.prisma.provider.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      include: { runners: { where: { sessionId: { not: null }, pauseReason: null, disabled: false }, select: { slots: true } } },
    });
    return records.map((provider) => ({
      id: provider.id,
      name: provider.name,
      type: provider.type as ProviderType,
      // A runner pool runs as many jobs at once as its online machines have slots.
      concurrency: provider.type === 'RemixRunner' ? provider.runners.reduce((total, runner) => total + runner.slots, 0) : provider.concurrency || 1,
      models: getAllProviderRecordModels(provider),
    }));
  }

  private async getRunnerJobStatuses(userId: string, providers: MonitorProvider[]): Promise<ReadonlyMap<string, RunnerJobStatus>> {
    if (!this.runnerJobs || !providers.some((provider) => provider.type === 'RemixRunner')) return new Map();
    return this.runnerJobs.statuses(userId);
  }

  /** The first page of every group's jobs, in the order `getMonitorJobs` continues. */
  private async getMonitorFirstPages(
    userId: string,
    view: QueueMonitorView,
    groups: Map<string, MonitorGroup>,
    providers: MonitorProvider[],
    runnerJobs: ReadonlyMap<string, RunnerJobStatus>,
  ): Promise<Map<string, QueueMonitorJob[]>> {
    const idsByGroup = new Map(Array.from(groups, ([groupId, group]) => [groupId, [...group.activeIds]]));

    if (Array.from(groups.values()).some((group) => group.failedJobs > 0 && group.activeIds.length < QUEUE_MONITOR_PAGE_SIZE)) {
      const groupId = view === 'projects' ? Prisma.sql`j."projectId"` : Prisma.sql`COALESCE(j."providerId", p."providerId")`;
      const failedRows = await this.prisma.$queryRaw<Array<{ id: string; groupId: string }>>`
        SELECT "id", "groupId" FROM (
          SELECT j."id", ${groupId} AS "groupId",
            row_number() OVER (PARTITION BY ${groupId} ORDER BY j."createdAt" DESC, j."id" DESC) AS "position"
          FROM "Job" j
          JOIN "Project" p ON p."id" = j."projectId"
          WHERE j."userId" = ${userId} AND j."status" = 'failed' AND p."deletedAt" IS NULL
        ) ranked
        WHERE "groupId" IS NOT NULL AND "position" <= ${QUEUE_MONITOR_PAGE_SIZE}
        ORDER BY "position"`;
      for (const row of failedRows) {
        const ids = idsByGroup.get(row.groupId);
        if (ids && ids.length < QUEUE_MONITOR_PAGE_SIZE) ids.push(row.id);
      }
    }

    const rows = await this.prisma.job.findMany({
      where: { userId, id: { in: Array.from(idsByGroup.values()).flat() } },
      select: MONITOR_JOB_SELECT,
    });
    const jobById = new Map(rows.map((row) => [row.id, toMonitorJob(row, providers, this.queuedJobIds, runnerJobs)]));
    return new Map(Array.from(idsByGroup, ([groupId, ids]) =>
      [groupId, ids.flatMap((id) => jobById.get(id) ?? [])]));
  }

  public async clearFailedJobs(userId: string, scope: MonitorScope = {}, { excludeAgentBlocked = false }: { excludeAgentBlocked?: boolean } = {}): Promise<{ cleared: number; resumedProjects: number }> {
    const where: Prisma.JobWhereInput = {
      userId,
      status: 'failed',
      ...monitorScopeWhere(scope),
      ...(excludeAgentBlocked ? { AND: { project: { agentBlocked: false } } } : {}),
    };

    const failedJobs = await this.prisma.job.findMany({
      where,
      select: { id: true, projectId: true },
    });

    if (failedJobs.length === 0) {
      return { cleared: 0, resumedProjects: 0 };
    }

    const failedJobIds = failedJobs.map((job) => job.id);
    const affectedProjectIds = Array.from(new Set(failedJobs.map((job) => job.projectId)));

    const result = await this.prisma.job.deleteMany({
      where: {
        userId,
        id: { in: failedJobIds },
        // Re-check status atomically: a row that we observed as 'failed' a
        // moment ago could have been retried to 'pending' by a concurrent
        // saveJobs call. Without this guard we'd delete the retried job.
        status: 'failed',
      },
    });

    const pendingProjects = await this.prisma.job.findMany({
      where: {
        userId,
        status: 'pending',
        projectId: { in: affectedProjectIds },
      },
      select: { projectId: true },
      distinct: ['projectId'],
    });

    for (const { projectId } of pendingProjects) {
      await this.enqueueProject(userId, projectId);
    }

    for (const projectId of affectedProjectIds) {
      this.projectEvents?.notifyProjectChanged({
        userId,
        projectId,
        reason: 'queue.cleared',
      });
    }

    return {
      cleared: result.count,
      resumedProjects: pendingProjects.length,
    };
  }

  /**
   * Scan for pending jobs in a project and add them to the correct provider's queue.
   */
  async enqueueProject(userId: string, projectId: string) {
    const project = await this.projectRepo.getProject(userId, projectId);
    if (!project) return;

    const allJobs = await this.projectRepo.getProjectJobs(userId, projectId);
    console.log(`[QueueManager] Enqueuing project ${projectId}. Total jobs: ${allJobs.length}`);

    // ONLY pick up 'pending' jobs.
    const jobsToRun = allJobs.filter(j => j.status === 'pending');

    const skipped = allJobs.length - jobsToRun.length;
    if (skipped > 0) {
      console.log(`[QueueManager] Project ${projectId}: Picking up ${jobsToRun.length} pending jobs. Skipping ${skipped} jobs (not pending).`);
    }

    if (jobsToRun.length > 0) {
      this.projectEvents?.notifyProjectChanged({
        userId,
        projectId,
        reason: 'queue.started',
      });
    }

    if (project.type === 'comfyui') {
      this.comfyRunner?.enqueue(userId, projectId, jobsToRun.map((job) => job.id));
      return;
    }

    await this.enqueueJobs(userId, project, jobsToRun);
  }

  async enqueueProjectJobs(userId: string, projectId: string, jobIds: string[]) {
    const ids = Array.from(new Set(jobIds.map((id) => id.trim()).filter(Boolean)));
    if (ids.length === 0) return;

    const project = await this.projectRepo.getProject(userId, projectId);
    if (!project) return;

    const jobs = await this.projectRepo.getProjectJobsByIds(userId, projectId, ids);
    const jobsToRun = jobs.filter(j => j.status === 'pending');
    console.log(`[QueueManager] Enqueuing ${jobsToRun.length}/${ids.length} targeted jobs for project ${projectId}.`);

    if (jobsToRun.length > 0) {
      this.projectEvents?.notifyProjectChanged({
        userId,
        projectId,
        reason: 'queue.started',
      });
    }

    if (project.type === 'comfyui') {
      this.comfyRunner?.enqueue(userId, projectId, jobsToRun.map((job) => job.id));
      return;
    }

    await this.enqueueJobs(userId, project, jobsToRun);
  }

  private async enqueueJobs(userId: string, project: Project, jobs: Job[]) {
    const providerIds = Array.from(new Set(jobs.map((job) => job.providerId || project.providerId).filter((id): id is string => !!id)));
    const runnerProviders = new Set((await this.prisma.provider.findMany({
      where: { userId, id: { in: providerIds }, type: 'RemixRunner' },
      select: { id: true },
    })).map((provider) => provider.id));

    for (const job of jobs) {
      const providerId = job.providerId || project.providerId;
      if (!providerId) continue;

      if (runnerProviders.has(providerId)) {
        // Waiting and balancing between machines happen in the runner queue.
        void this.runnerJobs?.enqueue({
          userId,
          projectId: project.id,
          job,
          projectType: project.type || 'image',
          aspectRatio: job.aspectRatio || project.aspectRatio,
          quality: job.quality || project.quality,
          format: job.format || project.format,
          modelConfigId: job.modelConfigId || project.modelConfigId,
          duration: job.duration || project.duration,
          resolution: job.resolution || project.resolution,
          singleFrame: job.singleFrame || project.singleFrame,
        }, providerId);
        continue;
      }

      this.enqueue(
        userId,
        project.id,
        job,
        providerId,
        job.aspectRatio || project.aspectRatio,
        job.quality || project.quality,
        (job as any).background || (project as any).background,
        job.format || project.format,
        job.modelConfigId,
        (project as any).type || 'image',
        (project as any).systemPrompt,
        (project as any).temperature,
        (project as any).maxTokens,
        job.duration || project.duration,
        job.resolution || project.resolution,
        job.sound || project.sound,
      );
    }
  }

  private enqueue(userId: string, projectId: string, job: Job, providerId: string, aspectRatio?: string, quality?: string, background?: string, format?: string, modelConfigId?: string, projectType?: ProjectType, systemPrompt?: string, temperature?: number, maxTokens?: number, duration?: number, resolution?: string, sound?: 'on' | 'off') {
    if (this.queuedJobIds.has(job.id) || this.activeJobIds.has(job.id)) return;

    if (!this.queues.has(providerId)) this.queues.set(providerId, []);
    this.queuedJobIds.set(job.id, providerId);
    this.queues.get(providerId)!.push({ userId, projectId, job, projectType, aspectRatio, quality, background, format, modelConfigId, systemPrompt, temperature, maxTokens, duration, resolution, sound });
    this.processNext(providerId);
  }

  private async processNext(providerId: string) {
    if (this.processingLoops.get(providerId)) return;
    this.processingLoops.set(providerId, true);

    try {
      const queue = this.queues.get(providerId) || [];
      
      while (queue.length > 0) {
        const nextJob = queue[0];
        const provider = await this.providerRepo.getProvider(nextJob.userId, providerId);
        
        if (!provider) {
          const dropped = queue.shift();
          if (dropped) {
            this.queuedJobIds.delete(dropped.job.id);
            console.warn(`[QueueManager] Provider not found: ${providerId} for user ${dropped.userId}. Marking job ${dropped.job.id} as failed.`);
            await this.updateJobStatus(dropped.userId, dropped.projectId, dropped.job.id, {
              status: 'failed',
              error: 'Provider not found or was deleted',
              taskId: null as any,
            });
          }
          continue;
        }

        const limit = provider.concurrency || 1;

        if ((this.activeJobs.get(providerId) || 0) >= limit) {
          break; // limit reached
        }

        // Shift IMMEDIATELY (synchronous) to lock the item
        queue.shift();
        this.queuedJobIds.delete(nextJob.job.id);
        this.activeJobIds.set(nextJob.job.id, providerId);
        this.activeJobs.set(providerId, (this.activeJobs.get(providerId) || 0) + 1);

        // Run in background. For async (detached) jobs, the slot stays held
        // until DetachedPoller observes a terminal state and calls releaseSlot.
        const jobId = nextJob.job.id;
        this.executeJob(nextJob, provider).then((detached) => {
          if (!detached) this.releaseSlot(providerId, jobId);
        }, (e) => {
          console.error(`[QueueManager] Unhandled error in executeJob ${jobId}:`, e);
          this.releaseSlot(providerId, jobId);
        });
      }
    } finally {
      this.processingLoops.set(providerId, false);
    }
  }

  /**
   * Release a concurrency slot for a job. Idempotent — safe to call multiple times.
   * Called by .then handler in processNext for sync/failed jobs, and by DetachedPoller
   * for async jobs once they reach a terminal state.
   *
   * Pass `null` for providerId when the caller doesn't know it (e.g. a job whose
   * provider was deleted via cascade SetNull); we'll resolve it from the in-memory
   * active-slot map populated when the job starts or is recovered.
   */
  public releaseSlot(providerId: string | null, jobId: string) {
    if (!this.activeJobIds.has(jobId)) return;
    const resolved = providerId ?? this.activeJobIds.get(jobId);
    if (!resolved) return;
    this.activeJobIds.delete(jobId);
    this.activeJobs.set(resolved, Math.max(0, (this.activeJobs.get(resolved) || 1) - 1));
    this.processNext(resolved);
  }

  /**
   * Reconcile in-memory slot tracking against the database. If a tracked job
   * no longer exists in the DB (deleted via workflow replace, project cascade,
   * or any direct manipulation), drop it. Without this, deleting a job mid-flight
   * leaks state until restart and can block the provider.
   *
   * Pending jobs (still in queue, never executed) never consumed an activeJobs
   * slot, so they're removed surgically without decrementing the counter.
   * Executing/detached jobs trigger a full releaseSlot.
   */
  public async reconcileSlots() {
    if (this.queuedJobIds.size === 0 && this.activeJobIds.size === 0) return;
    const trackedIds = Array.from(new Set([
      ...this.queuedJobIds.keys(),
      ...this.activeJobIds.keys(),
    ]));
    const dbJobs = await this.prisma.job.findMany({
      where: { id: { in: trackedIds } },
      select: { id: true },
    });
    const dbJobIds = new Set(dbJobs.map((j) => j.id));
    let releasedExecuting = 0;
    let droppedPending = 0;
    for (const [jobId, providerId] of this.queuedJobIds) {
      if (dbJobIds.has(jobId)) continue;

      const queue = this.queues.get(providerId);
      const idx = queue ? queue.findIndex((q) => q.job.id === jobId) : -1;
      if (idx >= 0) {
        queue!.splice(idx, 1);
      }
      this.queuedJobIds.delete(jobId);
      droppedPending++;
    }

    for (const [jobId, providerId] of this.activeJobIds) {
      if (dbJobIds.has(jobId)) continue;

      console.warn(`[QueueManager] Reconciling orphaned slot: job ${jobId} no longer exists in DB. Releasing on provider ${providerId}.`);
      this.releaseSlot(providerId, jobId);
      releasedExecuting++;
    }
    if (releasedExecuting > 0 || droppedPending > 0) {
      console.log(`[QueueManager] Reconciliation: released ${releasedExecuting} executing slot(s), dropped ${droppedPending} queued entry(s).`);
    }
  }

  /**
   * Heal jobs stuck in `status='processing' && taskId IS NULL`. This state
   * should never occur during normal execution — it means the row was
   * overwritten out-of-band (historically: a stale client PUT /api/projects/:id
   * sending back the whole jobs array via the now-restricted saveJobs path).
   * DetachedPoller filters on `taskId NOT NULL` so it can't observe these
   * orphans; without intervention they can remain stranded until the next
   * server restart triggers `recoverTasks`. We reset them to 'pending' and
   * re-enqueue the owning project.
   */
  public async healStuckProcessingJobs(): Promise<void> {
    const orphans = await this.prisma.job.findMany({
      where: { status: 'processing', taskId: null },
      select: { id: true, userId: true, projectId: true },
    });
    if (orphans.length === 0) return;

    const affectedProjects = new Set<string>();
    let healed = 0;
    for (const row of orphans) {
      // CRITICAL: a sync job (OpenAI image, Gemini text, etc.) runs with
      // status='processing' && taskId=null for the entire duration of
      // generator.generate(). If it shows up here while still in
      // activeJobIds, it is genuinely consuming a provider slot — skip, do not
      // reset, or we'll cause a duplicate dispatch.
      if (this.activeJobIds.has(row.id)) continue;
      // ComfyUI jobs sit in the same state while their media uploads and the
      // prompt is queued; the runner owns those.
      if (this.comfyRunner?.isTracking(row.id)) continue;

      // Atomic compare-and-set: only flip the row back to 'pending' if it
      // is still the orphan we observed. Guards against the row legitimately
      // transitioning to completed/failed between the findMany above and now.
      const result = await this.prisma.job.updateMany({
        where: { id: row.id, status: 'processing', taskId: null },
        data: { status: 'pending' },
      });
      if (result.count === 0) continue;

      affectedProjects.add(`${row.userId}|${row.projectId}`);
      this.projectEvents?.notifyProjectChanged({
        userId: row.userId,
        projectId: row.projectId,
        jobId: row.id,
        reason: 'job.updated',
      });
      healed++;
    }

    if (healed === 0) return;

    console.warn(`[QueueManager] Healed ${healed} stuck processing+no-taskId job(s). Re-enqueuing ${affectedProjects.size} project(s).`);

    for (const entry of affectedProjects) {
      const [uId, pId] = entry.split('|');
      try {
        await this.enqueueProject(uId, pId);
      } catch (e) {
        // Don't let one project's failure abort the rest of the heal — the
        // jobs are already reset to 'pending' in DB and would otherwise be
        // stranded until the next user action or restart.
        console.error(`[QueueManager] healStuckProcessingJobs: enqueueProject failed for ${uId}/${pId}:`, e);
      }
    }
  }

  /**
   * Execute a job. Returns true if the job was handed off to detached polling
   * (slot stays held); false if the job reached a terminal state in-line.
   */
  private async executeJob(queued: QueuedJob, providerRecord: any): Promise<boolean> {
    const { userId, projectId, job } = queued;
    console.log(`[QueueManager] Executing job ${job.id} for project ${projectId} using provider ${providerRecord.id}`);

    try {
      if (!job.filename) {
        job.filename = job.id;
      }

      // CRITICAL FIX 2: Snapshotting
      // Resolve fallback parameters here and write them definitively into the database.
      // This ensures DetachedPoller or ImageProcessor later have complete metadata.
      const snapshottedJobData: Partial<Job> = {
        status: 'processing',
        filename: job.filename,
        providerId: providerRecord.id,
        aspectRatio: queued.aspectRatio || job.aspectRatio,
        quality: queued.quality || job.quality,
        format: (queued.format || job.format) as any,
        modelConfigId: queued.modelConfigId || job.modelConfigId,
        duration: queued.duration ?? job.duration,
        resolution: queued.resolution || job.resolution,
        sound: queued.sound || job.sound,
        error: undefined
      };

      await this.updateJobStatus(userId, projectId, job.id, snapshottedJobData);
      
      // Update in-memory job with snapshotted values for subsequent use in this function
      Object.assign(job, snapshottedJobData);

      // Build generator
      const apiKey = await this.providerRepo.getDecryptedApiKey(userId, providerRecord.id);
      if (!apiKey) throw new Error('Stored API key not found for provider');
      const apiSecret = providerRecord.type === 'KlingAI'
        ? await this.providerRepo.getDecryptedApiSecret(userId, providerRecord.id)
        : null;
      if (providerRecord.type === 'KlingAI' && !apiSecret) {
        throw new Error('Stored API secret not found for KlingAI provider');
      }

      // Dispatch based on project type
      if (queued.projectType === 'text') {
        await this.executeTextJob(userId, projectId, job, queued, providerRecord, apiKey);
        return false;
      } else if (queued.projectType === 'audio') {
        return await this.executeAudioJob(userId, projectId, job, queued, providerRecord, apiKey);
      } else if (queued.projectType === 'video') {
        const videoGenerator = buildVideoGenerator(providerRecord.type as ProviderType, apiKey, providerRecord.apiUrl, apiSecret);
        return await this.executeVideoJob(userId, projectId, job, queued, videoGenerator, providerRecord);
      } else {
        const generator = buildGenerator(providerRecord.type as ProviderType, apiKey, providerRecord.apiUrl, apiSecret);

        // Dispatch to specific execution path based on generator capabilities
        if (generator.checkStatus) {
          return await this.executeAsyncHandoff(userId, projectId, job, queued, generator, providerRecord);
        } else {
          await this.executeSyncJob(userId, projectId, job, queued, generator, providerRecord);
          return false;
        }
      }

    } catch (e: any) {
      console.error(`[QueueManager] Job ${job.id} failed in dispatcher:`, e.message);
      // Global dispatcher failure. If it's an async job that failed AFTER generating a taskId, executeAsyncHandoff handles it.
      await this.updateJobStatus(userId, projectId, job.id, {
        status: 'failed',
        error: e.message || 'Unknown dispatcher error',
        taskId: null as any
      });
      return false;
    }
  }

  /**
   * [Asynchronous Pipeline] (e.g. RunningHub)
   * Only fetches TaskId and exits. Leaves the polling up to DetachedPoller.
   */
  private async executeAsyncHandoff(userId: string, projectId: string, job: Job, queued: QueuedJob, generator: ImageGenerator, providerRecord: any): Promise<boolean> {
    // Pre-check Mechanism: Prevent Stale Task ID Deadlocks
    if (job.taskId) {
      try {
        console.log(`[QueueManager] Pre-checking stale taskId ${job.taskId} for Job ${job.id}`);
        const statusRes = await generator.checkStatus!(job.taskId);

        if (statusRes.status === 'processing' || statusRes.status === 'completed') {
           console.log(`[QueueManager] Job ${job.id} task is still active on remote. Handoff to poller.`);
           return true; // Already snapshotted to processing, slot stays held until poller finalizes.
        } else {
           console.log(`[QueueManager] Job ${job.id} remote task failed/expired. Clearing taskId for fresh request.`);
           job.taskId = undefined;
           await this.updateJobStatus(userId, projectId, job.id, { taskId: null as any });
        }
      } catch (e) {
        console.warn(`[QueueManager] Failed to pre-check taskId ${job.taskId}. Assuming stale.`, e);
        job.taskId = undefined;
        await this.updateJobStatus(userId, projectId, job.id, { taskId: null as any });
      }
    }

    // Proceed to initiate fresh generation request
    const req = await this.prepareGenerateRequest(queued, generator, providerRecord);
    const result = await generator.generate(req);

    if (result.ok === false) {
      throw new Error(result.error);
    }

    if (result.status === 'processing' && result.taskId) {
      console.log(`[QueueManager] Job ${job.id} shifted to detached polling. TaskId: ${result.taskId}`);
      await this.updateJobStatus(userId, projectId, job.id, { taskId: result.taskId });
      return true; // Handed off successfully
    }

    // Fallback if an async generator synchronously completes immediately
    if (result.imageBytes) {
      await this.imageProcessor.processCompletedImage({
        userId,
        projectId,
        job,
        imageBytes: result.imageBytes,
        format: job.format,
        quality: job.quality,
        aspectRatio: job.aspectRatio,
        modelConfigId: job.modelConfigId,
        providerId: job.providerId
      });

      // Safety net: verify the job status was actually updated
      const verifiedJob = await this.projectRepo.getJob(userId, projectId, job.id);
      if (verifiedJob && verifiedJob.status === 'processing') {
        console.warn(`[QueueManager] Job ${job.id} still 'processing' after async-fallback processCompletedImage. Forcing status to 'completed'.`);
        await this.updateJobStatus(userId, projectId, job.id, {
          status: 'completed',
        });
      }
      return false;
    } else {
      throw new Error('Async generator returned no taskId and no image bytes');
    }
  }

  /**
   * [Synchronous Pipeline] (e.g. OpenAI / Vertex)
   * Awaits result synchronously.
   */
  private async executeSyncJob(userId: string, projectId: string, job: Job, queued: QueuedJob, generator: ImageGenerator, providerRecord: any) {
    try {
      const req = await this.prepareGenerateRequest(queued, generator, providerRecord);
      const result = await generator.generate(req);

      if (result.ok === false) {
        throw new Error(result.error);
      }

      if (!result.imageBytes) {
        throw new Error('Sync generator returned success but no image bytes');
      }

      await this.imageProcessor.processCompletedImage({
        userId,
        projectId,
        job,
        imageBytes: result.imageBytes,
        format: job.format,
        quality: job.quality,
        aspectRatio: job.aspectRatio,
        modelConfigId: job.modelConfigId,
        providerId: job.providerId
      });

      // Safety net: verify the job status was actually updated.
      // processCompletedImage swallows its own errors, so if the DB update
      // silently failed (e.g. updateMany matched 0 rows), the job would be
      // stuck in 'processing' forever while the album item was already created.
      const verifiedJob = await this.projectRepo.getJob(userId, projectId, job.id);
      if (verifiedJob && verifiedJob.status === 'processing') {
        console.warn(`[QueueManager] Job ${job.id} still 'processing' after processCompletedImage completed. Forcing status to 'completed'.`);
        await this.updateJobStatus(userId, projectId, job.id, {
          status: 'completed',
        });
      }
    } catch (e: any) {
      console.error(`[QueueManager] Job ${job.id} sync execution failed:`, e.message);
      await this.updateJobStatus(userId, projectId, job.id, {
        status: 'failed',
        error: e.message || 'Sync generation failed',
        taskId: null as any
      });
    }
  }

  /**
   * [Text Generation Pipeline]
   * Calls text generation API and stores result text.
   */
  private async executeTextJob(userId: string, projectId: string, job: Job, queued: QueuedJob, providerRecord: any, apiKey: string) {
    try {
      const textGenerator = buildTextGenerator(providerRecord.type as ProviderType, apiKey, providerRecord.apiUrl);
      const modelConfig = getAllModels(providerRecord).find((m) => m.id === job.modelConfigId);

      // Prepare reference images if any
      let refImages: string[] | undefined;
      if (job.imageContexts && job.imageContexts.length > 0) {
        refImages = [];
        for (const ctx of job.imageContexts) {
          if (ctx.startsWith('data:')) {
            refImages.push(ctx.replace(/^data:[^;]+;base64,/, ''));
          } else if (ctx.startsWith('http')) {
            await assertSafeReferenceImageUrl(ctx);
            const response = await fetch(ctx);
            if (!response.ok) throw new Error(`Failed to download reference image: ${response.status}`);
            const buffer = Buffer.from(await response.arrayBuffer());
            refImages.push(buffer.toString('base64'));
          } else {
            const buffer = await this.storage.read(ctx);
            refImages.push(buffer.toString('base64'));
          }
        }
        if (refImages.length === 0) refImages = undefined;
      }

      const result = await textGenerator.generate({
        prompt: job.prompt,
        systemPrompt: queued.systemPrompt,
        modelId: modelConfig?.modelId,
        modelVariant: modelConfig?.modelVariant,
        apiUrl: modelConfig?.apiUrl,
        temperature: queued.temperature ?? 0.7,
        maxTokens: queued.maxTokens ?? 2048,
        refImagesBase64: refImages,
      });

      if (result.ok === false) {
        throw new Error(result.error);
      }

      await this.textProcessor.processCompletedText({
        userId,
        projectId,
        job,
        text: result.text,
        modelConfigId: job.modelConfigId,
        providerId: job.providerId,
      });
    } catch (e: any) {
      console.error(`[QueueManager] Text job ${job.id} failed:`, e.message);
      await this.updateJobStatus(userId, projectId, job.id, {
        status: 'failed',
        error: e.message || 'Text generation failed',
        taskId: null as any,
      });
    }
  }

  /**
   * [Audio Generation Pipeline]
   * Calls the configured audio model (TTS or music generation) and stores the result.
   */
  private async executeAudioJob(userId: string, projectId: string, job: Job, queued: QueuedJob, providerRecord: any, apiKey: string) {
    try {
      const audioGenerator = buildAudioGenerator(providerRecord.type as ProviderType, apiKey, providerRecord.apiUrl);
      const modelConfig = getAllModels(providerRecord).find((m) => m.id === job.modelConfigId);
      // A recovered music task stays on the poller; never submit it again.
      if (job.taskId && audioGenerator.checkStatus) return true;
      const audioConfig = parseAudioProjectConfig(queued.systemPrompt, modelConfig);
      let refImages: Array<{ data: string; mimeType: string }> | undefined;

      if (job.imageContexts && job.imageContexts.length > 0) {
        refImages = [];

        for (const ctx of job.imageContexts) {
          const mimeType = inferImageMimeType(ctx);

          if (ctx.startsWith('data:')) {
            refImages.push({
              data: ctx.replace(/^data:[^;]+;base64,/, ''),
              mimeType,
            });
            continue;
          }

          let buffer: Buffer;
          if (ctx.startsWith('http')) {
            await assertSafeReferenceImageUrl(ctx);
            const response = await fetch(ctx);
            if (!response.ok) throw new Error(`Failed to download reference image: ${response.status}`);
            buffer = Buffer.from(await response.arrayBuffer());
          } else {
            buffer = await this.storage.read(ctx);
          }

          refImages.push({
            data: buffer.toString('base64'),
            mimeType,
          });
        }
      }

      const result = await audioGenerator.generate({
        prompt: job.prompt,
        modelId: modelConfig?.modelId,
        apiUrl: modelConfig?.apiUrl,
        audioConfig,
        modelVariant: modelConfig?.modelVariant,
        outputFormat: job.format === 'wav' || job.format === 'mp3' || job.format === 'aac' ? job.format : undefined,
        refImages,
      });

      if (result.ok === false) {
        throw new Error(result.error);
      }

      if ('status' in result && result.status === 'processing') {
        await this.updateJobStatus(userId, projectId, job.id, { taskId: result.taskId });
        return true;
      }
      if (!('audioBytes' in result)) throw new Error('Audio generator returned no audio bytes');
      await this.audioProcessor.processCompletedAudio({
        userId,
        projectId,
        job,
        audioBytes: result.audioBytes,
        text: result.text,
        mimeType: result.mimeType,
        modelConfigId: job.modelConfigId,
        providerId: job.providerId,
      });
    } catch (e: any) {
      console.error(`[QueueManager] Audio job ${job.id} failed:`, e.message);
      await this.updateJobStatus(userId, projectId, job.id, {
        status: 'failed',
        error: e.message || 'Audio generation failed',
        taskId: null as any,
      });
    }
    return false;
  }

  /**
   * [Video Pipeline]
   * All video providers are async: generate() returns a taskId, DetachedPoller
   * later drains the operation and hands it to VideoProcessor.
   */
  private async executeVideoJob(userId: string, projectId: string, job: Job, queued: QueuedJob, generator: VideoGenerator, providerRecord: any): Promise<boolean> {
    // Pre-check stale taskId so a recovered job doesn't re-submit on top of an active remote task
    if (job.taskId) {
      try {
        console.log(`[QueueManager] Pre-checking stale video taskId ${job.taskId} for Job ${job.id}`);
        const statusRes = await generator.checkStatus(job.taskId);
        if (statusRes.status === 'processing' || statusRes.status === 'completed') {
          console.log(`[QueueManager] Video job ${job.id} task is still active on remote. Handoff to poller.`);
          return true; // Slot stays held until poller finalizes.
        }
        console.log(`[QueueManager] Video job ${job.id} remote task failed/expired. Clearing taskId for fresh request.`);
        job.taskId = undefined;
        await this.updateJobStatus(userId, projectId, job.id, { taskId: null as any });
      } catch (e) {
        console.warn(`[QueueManager] Failed to pre-check video taskId ${job.taskId}. Assuming stale.`, e);
        job.taskId = undefined;
        await this.updateJobStatus(userId, projectId, job.id, { taskId: null as any });
      }
    }

    const req = await this.prepareVideoGenerateRequest(queued, generator, providerRecord);
    const result = await generator.generate(req);

    if (result.ok === false) {
      throw new Error(result.error);
    }

    if (result.status === 'processing' && result.taskId) {
      console.log(`[QueueManager] Video job ${job.id} shifted to detached polling. TaskId: ${result.taskId}`);
      await this.updateJobStatus(userId, projectId, job.id, { taskId: result.taskId });
      return true; // Handed off — slot stays held until poller finalizes.
    }

    // Fallback if a video generator synchronously completes immediately
    if (result.videoBytes) {
      await this.videoProcessor.processCompletedVideo({
        userId,
        projectId,
        job,
        videoBytes: result.videoBytes,
        mimeType: result.mimeType,
        aspectRatio: queued.aspectRatio || job.aspectRatio,
        resolution: queued.resolution || job.resolution,
        duration: queued.duration ?? job.duration,
        modelConfigId: job.modelConfigId,
        providerId: job.providerId,
      });
      return false;
    }

    throw new Error('Video generator returned no taskId and no video bytes');
  }

  /**
   * A job's reference images as URLs and, unless the generator only sends the
   * URLs on, as base64 too. Originals run to 10 MB and more, and every running
   * job holds its own copy until its request is sent.
   */
  private async loadReferenceImages(job: Job, generator: ImageGenerator | VideoGenerator): Promise<{ refImages?: string[]; refImageUrls?: string[] }> {
    const contexts = job.imageContexts ?? [];
    if (contexts.length === 0) return {};

    const refImageUrls: string[] = [];
    for (const ctx of contexts) {
      if (ctx.startsWith('data:')) {
        refImageUrls.push(ctx);
      } else if (ctx.startsWith('http')) {
        await assertSafeReferenceImageUrl(ctx);
        refImageUrls.push(ctx);
      } else {
        refImageUrls.push(await this.storage.getPresignedUrl(ctx));
      }
    }
    if (generator.sendsReferenceUrls(refImageUrls)) {
      // Reading a deleted file would have failed the job here, before the provider is asked (and paid).
      for (const ctx of contexts) {
        if (ctx.startsWith('data:') || ctx.startsWith('http')) continue;
        if (!(await this.storage.exists(ctx))) throw new Error(`Reference image not found in storage: ${ctx}`);
      }
      return { refImageUrls };
    }

    const refImages: string[] = [];
    for (const ctx of contexts) {
      if (ctx.startsWith('data:')) {
        refImages.push(ctx.replace(/^data:[^;]+;base64,/, ''));
      } else if (ctx.startsWith('http')) {
        const response = await fetch(ctx);
        if (!response.ok) throw new Error(`Failed to download reference image: ${response.status}`);
        refImages.push(Buffer.from(await response.arrayBuffer()).toString('base64'));
      } else {
        refImages.push((await this.storage.read(ctx)).toString('base64'));
      }
    }
    return { refImages, refImageUrls };
  }

  private async prepareVideoGenerateRequest(queued: QueuedJob, generator: VideoGenerator, providerRecord: any) {
    const { job } = queued;
    const { refImages, refImageUrls } = await this.loadReferenceImages(job, generator);
    let refVideoUrls: string[] | undefined;
    let refAudioUrls: string[] | undefined;

    if (job.videoContexts && job.videoContexts.length > 0) {
      refVideoUrls = [];
      for (const ctx of job.videoContexts) {
        if (ctx.startsWith('http')) {
          refVideoUrls.push(ctx);
        } else {
          refVideoUrls.push(await this.storage.getPresignedUrl(ctx));
        }
      }
      if (refVideoUrls.length === 0) refVideoUrls = undefined;
    }

    if (job.audioContexts && job.audioContexts.length > 0) {
      refAudioUrls = [];
      for (const ctx of job.audioContexts) {
        if (ctx.startsWith('http')) {
          refAudioUrls.push(ctx);
        } else {
          refAudioUrls.push(await this.storage.getPresignedUrl(ctx));
        }
      }
      if (refAudioUrls.length === 0) refAudioUrls = undefined;
    }

    const modelConfig = getAllModels(providerRecord).find((m) => m.id === job.modelConfigId);
    const options = modelConfig?.options;

    return {
      prompt: job.prompt,
      modelId: modelConfig?.modelId,
      apiUrl: modelConfig?.apiUrl,
      aspectRatio: resolveSupportedAspectRatio(queued.aspectRatio || job.aspectRatio, options?.aspectRatios) || '16:9',
      resolution: resolveSupportedOption(queued.resolution || job.resolution, options?.resolutions) || '720p',
      duration: queued.duration ?? job.duration,
      sound: queued.sound || job.sound || 'on',
      refImagesBase64: refImages,
      refImageUrls,
      refVideoUrls,
      refAudioUrls,
      uploadCache: createProviderUploadCache(this.prisma, providerRecord.id),
    };
  }

  private async prepareGenerateRequest(queued: QueuedJob, generator: ImageGenerator, providerRecord: any) {
    const { job } = queued;
    const { refImages, refImageUrls } = await this.loadReferenceImages(job, generator);

    const modelConfig = getAllModels(providerRecord).find((m) => m.id === job.modelConfigId);
    const options = modelConfig?.options;
    // A job can carry settings drafted for another model — a project keeps its
    // aspect ratio and quality across a model switch, and only the viewer
    // reconciles them — so resolve both against what this model accepts rather
    // than letting the provider reject the request.
    const background = queued.background || job.background;

    const civitai = job.civitaiParams ? await this.settleCivitaiParams(queued, refImages?.[0]) : undefined;

    return {
      prompt: job.prompt,
      modelId: modelConfig?.modelId,
      modelVariant: modelConfig?.modelVariant,
      apiUrl: modelConfig?.apiUrl,
      aspectRatio: resolveSupportedAspectRatio(job.aspectRatio, options?.aspectRatios) || '1:1',
      imageSize: resolveSupportedOption(job.quality, options?.qualities) || '1K',
      format: job.format,
      // Left untouched when unset: several models list `transparent` first, and
      // a project that never asked for it should not get it by default.
      background: background ? resolveSupportedOption(background, options?.backgrounds) : undefined,
      refImagesBase64: refImages,
      refImageUrls,
      civitai,
      uploadCache: createProviderUploadCache(this.prisma, providerRecord.id),
    };
  }

  /**
   * Take a project's jobs out of the in-memory provider queues, for a project
   * going to the recycle bin. Jobs already running are left to finish.
   */
  public dropQueuedProjectJobs(userId: string, projectId: string): number {
    let dropped = 0;
    for (const queue of this.queues.values()) {
      for (let index = queue.length - 1; index >= 0; index--) {
        const queued = queue[index];
        if (queued.userId !== userId || queued.projectId !== projectId) continue;
        queue.splice(index, 1);
        this.queuedJobIds.delete(queued.job.id);
        dropped++;
      }
    }
    return dropped;
  }

  /**
   * Stop the remote tasks of a project's running jobs before the project is
   * deleted, for generators that can (Civitai refunds work that has not
   * started). Best effort: a failure is logged and the deletion goes ahead.
   */
  public async cancelRemoteTasks(userId: string, projectId: string) {
    await this.runnerJobs?.cancelProject(userId, projectId);
    const rows = await this.prisma.job.findMany({
      where: { userId, projectId, status: 'processing', taskId: { not: null }, providerId: { not: null } },
      select: { id: true, taskId: true, providerId: true },
    });
    for (const row of rows) {
      try {
        const provider = await this.providerRepo.getProvider(userId, row.providerId!);
        if (!provider) continue;
        let canCancel = false;
        try {
          canCancel = !!buildGenerator(provider.type as ProviderType, 'probe', provider.apiUrl).cancel;
        } catch {
          // Not an image provider; nothing to cancel.
        }
        if (!canCancel) continue;
        const apiKey = await this.providerRepo.getDecryptedApiKey(userId, provider.id);
        if (!apiKey) continue;
        await buildGenerator(provider.type as ProviderType, apiKey, provider.apiUrl).cancel!(row.taskId!);
        console.log(`[QueueManager] Cancelled remote task ${row.taskId} of job ${row.id} (project deleted)`);
      } catch (e: any) {
        console.warn(`[QueueManager] Could not cancel remote task ${row.taskId} of job ${row.id}: ${e?.message || e}`);
      }
    }
  }

  /**
   * Fill in what a Civitai job only learns when it runs, and keep it on the
   * job so the result can be reproduced and a retry renders the same image:
   * the seed, when the project left it random, and for image-to-image the
   * size, which takes the source image's shape at the area the job asked for.
   */
  private async settleCivitaiParams(queued: QueuedJob, sourceBase64?: string) {
    const { job } = queued;
    let params = job.civitaiParams!;
    const updates: { aspectRatio?: string } = {};
    if (params.seed === undefined) {
      params = { ...params, seed: randomInt(0, CIVITAI_MAX_ROLLED_SEED) };
    }
    const sourceSize = async () => {
      const meta = await sharp(Buffer.from(sourceBase64!, 'base64')).metadata().catch(() => undefined);
      const turned = (meta?.orientation ?? 1) >= 5;
      return meta?.width && meta?.height
        ? { width: turned ? meta.height : meta.width, height: turned ? meta.width : meta.height }
        : undefined;
    };
    if (isCivitaiVideo(params)) {
      // Image-to-video takes the engine's shape closest to the start frame,
      // as Civitai's generator does; the frame is cut to it on upload.
      const engine = civitaiVideoEngine(params.video?.engine);
      const source = sourceBase64 && engine.imageToVideo ? await sourceSize() : undefined;
      if (source) {
        const aspectRatio = closestCivitaiAspectRatio(source, engine.aspectRatios);
        if (aspectRatio !== params.video?.aspectRatio) {
          params = { ...params, video: resolveCivitaiVideoSettings({ ...params.video, aspectRatio }) };
          updates.aspectRatio = aspectRatio;
          job.aspectRatio = aspectRatio;
        }
      }
    } else if (sourceBase64) {
      const source = await sourceSize();
      const target = { width: params.width || 1024, height: params.height || 1024 };
      // Already shaped after the source on an earlier run: leave it, rather
      // than let rounding move it by a few pixels on every retry.
      if (source && Math.abs(target.width / target.height - source.width / source.height) > 0.02 * (source.width / source.height)) {
        const size = civitaiImageToImageSize(source, target);
        params = { ...params, ...size };
        updates.aspectRatio = `${size.width}x${size.height}`;
        job.aspectRatio = updates.aspectRatio;
      }
    }
    if (params !== job.civitaiParams) {
      job.civitaiParams = params;
      // updateJob leaves aspectRatio alone, so the album gets the real shape this way.
      if (updates.aspectRatio) {
        await this.prisma.job.updateMany({ where: { id: job.id, userId: queued.userId }, data: { aspectRatio: updates.aspectRatio } });
      }
      await this.updateJobStatus(queued.userId, queued.projectId, job.id, { civitaiParams: params });
    }
    return params;
  }

  private async updateJobStatus(userId: string, projectId: string, jobId: string, updates: Partial<Job>) {
    await this.projectRepo.updateJob(userId, projectId, jobId, updates);
    this.projectEvents?.notifyProjectChanged({
      userId,
      projectId,
      jobId,
      reason: this.reasonForJobUpdate(updates),
    });
  }

  private reasonForJobUpdate(updates: Partial<Job>): ProjectLiveEventReason {
    if (updates.status === 'completed') return 'job.completed';
    if (updates.status === 'failed') return 'job.failed';
    return 'job.updated';
  }

  /**
   * One-time scan on server startup to find and re-enqueue jobs that were
   * left in 'pending' or 'processing' states.
   */
  async recoverTasks() {
    console.log('[QueueManager] Starting task recovery scan...');

    let pendingCount = 0;
    let pollingCount = 0;
    const projectSet = new Set<string>();

    const jobs = await this.prisma.job.findMany({
      where: {
        status: { in: ['pending', 'processing'] },
      },
      include: { project: { select: { type: true } }, provider: { select: { type: true } } },
    });

    for (const item of jobs) {
      const job = this.prisma_jobToJob(item);
      const userId = item.userId;
      const projectId = item.projectId;

      if (job.status === 'processing' && job.taskId && item.project?.type === 'comfyui') {
        pollingCount++;
        this.comfyRunner?.adopt(userId, projectId, job.id, job.taskId);
      } else if (job.status === 'processing' && job.taskId && item.provider?.type === 'RemixRunner') {
        // Its runner still holds it, or its lease ends and the runner queue gives it to another.
      } else if (job.status === 'processing' && job.taskId) {
        pollingCount++;
        // Reserve a concurrency slot for in-flight detached jobs so the limit is
        // enforced even after a restart. DetachedPoller will release on terminal state.
        const recoverProviderId = job.providerId;
        if (recoverProviderId && !this.activeJobIds.has(job.id) && !this.queuedJobIds.has(job.id)) {
          this.activeJobIds.set(job.id, recoverProviderId);
          this.activeJobs.set(recoverProviderId, (this.activeJobs.get(recoverProviderId) || 0) + 1);
        }
      } else if (job.status === 'processing' && !job.taskId) {
        await this.updateJobStatus(userId, projectId, job.id, { status: 'pending' });
        console.log(`[QueueManager] Resetting interrupted job ${job.id} to pending.`);
        projectSet.add(`${userId}|${projectId}`);
        pendingCount++;
      } else if (job.status === 'pending') {
        projectSet.add(`${userId}|${projectId}`);
        pendingCount++;
      }
    }

    // Enqueue projects once
    for (const entry of projectSet) {
      const [uId, pId] = entry.split('|');
      console.log(`[QueueManager] Re-enqueuing project ${pId} for user ${uId}`);
      await this.enqueueProject(uId, pId);
    }
    
    console.log(`[QueueManager] Task recovery complete. Pending: ${pendingCount}, Polling: ${pollingCount}, Projects Affected: ${projectSet.size}`);
    
    if (pollingCount > 0) {
      console.log(`[QueueManager] Starting initial poll for ${pollingCount} detached jobs...`);
      await this.pollDetachedTasks();
    }
  }

  private prisma_jobToJob(item: any): Job {
    return {
      id: item.id,
      prompt: item.prompt,
      status: item.status,
      imageContexts: (item.imageContexts as string[]) ?? [],
      videoContexts: (item.videoContexts as string[]) ?? [],
      audioContexts: (item.audioContexts as string[]) ?? [],
      imageUrl: item.imageUrl ?? undefined,
      thumbnailUrl: item.thumbnailUrl ?? undefined,
      optimizedUrl: item.optimizedUrl ?? undefined,
      error: item.error ?? undefined,
      createdAt: item.createdAt instanceof Date ? item.createdAt.getTime() : item.createdAt,
      providerId: item.providerId ?? undefined,
      modelConfigId: item.modelConfigId ?? undefined,
      aspectRatio: item.aspectRatio ?? undefined,
      quality: item.quality ?? undefined,
      format: item.format ?? undefined,
      duration: item.duration ?? undefined,
      resolution: item.resolution ?? undefined,
      taskId: item.taskId ?? undefined,
      filename: item.filename ?? undefined,
      tags: Array.isArray(item.tags) ? item.tags : undefined,
      sourceItems: Array.isArray(item.sourceItems) ? item.sourceItems : undefined,
      size: item.size != null ? Number(item.size) : undefined,
      civitaiParams: item.civitaiParams && typeof item.civitaiParams === 'object' ? item.civitaiParams : undefined,
    };
  }
}
