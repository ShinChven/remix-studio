import { Prisma, type PrismaClient, type Runner } from '@prisma/client';
import type { RunnerInfo, RunnerOverview, RunnerState } from '../../src/types';
import { RUNNER_SCOPE } from '../auth/scopes';
import type { LiveEventPublisher } from '../live/user-live-hub';
import { hashSecret, newSecret } from './credentials';
import { combineManifests, describeModel, isOlderVersion, modelKeyOf, splitModelKey } from './models';
import type { ModelManifest } from './protocol';
import { toJobStatus, type RunnerJobs } from './runner-jobs';
import type { RunnerSettingsStore } from './settings';
import type { RunnerTaskFiles } from './task-files';
import type { RunnerTaskQueue } from './task-queue';

const SWEEP_INTERVAL_MS = 5_000;
const CLEAN_UP_INTERVAL_MS = 60 * 60 * 1000;
/** How long finished tasks and their log lines are kept. */
const KEEP_TASKS_MS = 14 * 24 * 60 * 60 * 1000;
const PROVIDER_NAME = 'Remix Runner';

/** A request a user can put right, with the status to answer it with. */
export class RunnerRequestError extends Error {
  constructor(readonly status: 400 | 404 | 409, message: string) {
    super(message);
    this.name = 'RunnerRequestError';
  }
}

export interface RunnerCredential {
  id: string;
  clientId: string;
  /** Shown once: only its hash is stored. */
  clientSecret: string;
}

/** The user's side of runners: adding and managing them, and the upkeep of their queue. */
export class RunnerService {
  private timers: ReturnType<typeof setInterval>[] = [];
  private sweeping = false;

  constructor(
    private prisma: PrismaClient,
    readonly queue: RunnerTaskQueue,
    readonly jobs: RunnerJobs,
    readonly settings: RunnerSettingsStore,
    private files: RunnerTaskFiles,
    private liveEvents: LiveEventPublisher,
  ) {}

  // ── Managing runners. Every query is limited to the user's own. ───────────

  async overview(userId: string): Promise<RunnerOverview> {
    const [settings, user, runners, waitingJobs] = await Promise.all([
      this.settings.get(),
      this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { runnerWaitMinutes: true } }),
      this.prisma.runner.findMany({
        where: { userId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        include: {
          client: { select: { clientSecretExpiresAt: true } },
          tasks: {
            where: { state: 'running' },
            select: {
              jobId: true, projectId: true, state: true, runnerName: true, noRunnerSince: true, progress: true,
              user: { select: { runnerWaitMinutes: true } }, job: { select: { project: { select: { name: true } } } },
            },
          },
        },
      }),
      this.prisma.runnerTask.count({ where: { userId, state: 'queued' } }),
    ]);
    return {
      runners: runners.map(({ tasks, client: { clientSecretExpiresAt: expiresAt }, ...runner }): RunnerInfo => {
        const online = isOnline(runner, settings.leaseSeconds);
        return {
          id: runner.id,
          name: runner.name,
          clientId: runner.clientId,
          state: stateOf(runner, { online, busy: tasks.length > 0, expired: !!expiresAt && expiresAt <= new Date() }),
          online,
          version: runner.version ?? undefined,
          hardware: (runner.hardware as RunnerInfo['hardware'] | null) ?? undefined,
          models: (runner.models as unknown as ModelManifest[]).map(describeModel),
          currentJobs: tasks.map((task) => ({ ...toJobStatus(task), projectId: task.projectId, projectName: task.job.project.name })),
          lastError: runner.lastError ?? undefined,
          lastSeenAt: runner.lastSeenAt?.getTime(),
          expiresAt: expiresAt?.getTime(),
          createdAt: runner.createdAt.getTime(),
        };
      }),
      maxRunners: settings.maxRunnersPerUser,
      minVersion: settings.minRunnerVersion,
      waitMinutes: user.runnerWaitMinutes,
      waitingJobs,
    };
  }

  /** Why the user cannot add another runner, if so. */
  async limitProblem(userId: string): Promise<string | undefined> {
    const { maxRunnersPerUser } = await this.settings.get();
    return await this.prisma.runner.count({ where: { userId } }) >= maxRunnersPerUser ? limitMessage(maxRunnersPerUser) : undefined;
  }

  /** Without `expiresAt` the credential works until the runner is removed. */
  async add(userId: string, name: string, { installationId, expiresAt }: { installationId?: string; expiresAt?: Date | null } = {}): Promise<RunnerCredential> {
    const { maxRunnersPerUser } = await this.settings.get();
    const clientId = `runner_${newSecret(16)}`;
    const clientSecret = newSecret(32);
    const id = await this.prisma.$transaction(async (tx) => {
      // Locks the user, so two requests at once can neither pass the limit nor create two providers.
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
      if (await tx.runner.count({ where: { userId } }) >= maxRunnersPerUser) {
        throw new RunnerRequestError(409, limitMessage(maxRunnersPerUser));
      }
      const provider = await tx.provider.findFirst({ where: { userId, type: 'RemixRunner' }, select: { id: true } })
        ?? await tx.provider.create({ data: { userId, name: PROVIDER_NAME, type: 'RemixRunner', models: [] }, select: { id: true } });
      await tx.oAuthClient.create({
        data: {
          clientId, createdByUserId: userId, clientSecretHash: hashSecret(clientSecret), clientSecretExpiresAt: expiresAt, clientName: name,
          redirectUris: [], responseTypes: [], grantTypes: ['client_credentials'], scope: RUNNER_SCOPE,
        },
      });
      return (await tx.runner.create({ data: { userId, providerId: provider.id, clientId, name, installationId }, select: { id: true } })).id;
    });
    this.runnerChanged(userId, 'created');
    return { id, clientId, clientSecret };
  }

  async rename(userId: string, id: string, name: string): Promise<void> {
    const runner = await this.own(userId, id);
    await this.prisma.runner.update({ where: { id: runner.id }, data: { name, client: { update: { clientName: name } } } });
    this.runnerChanged(userId);
  }

  /** It finishes its current job and takes no more. */
  async pause(userId: string, id: string): Promise<void> {
    await this.own(userId, id);
    await this.prisma.runner.update({ where: { id }, data: { pauseReason: 'owner' } });
    await this.queue.runnerChanged(userId);
  }

  async resume(userId: string, id: string): Promise<void> {
    await this.own(userId, id);
    await this.prisma.runner.update({ where: { id }, data: { pauseReason: null, failedJobIds: [] } });
    await this.queue.runnerChanged(userId);
  }

  /** The old secret and every token issued with it stop working at once. The new one gets an expiry of its own. */
  async rotateSecret(userId: string, id: string, expiresAt: Date | null = null): Promise<RunnerCredential> {
    const { clientId } = await this.own(userId, id);
    const clientSecret = newSecret(32);
    await this.prisma.$transaction([
      this.prisma.oAuthClient.update({ where: { clientId }, data: { clientSecretHash: hashSecret(clientSecret), clientSecretExpiresAt: expiresAt } }),
      this.prisma.oAuthAccessToken.updateMany({ where: { clientId }, data: { revoked: true } }),
    ]);
    await this.queue.closeSession(id);
    return { id, clientId, clientSecret };
  }

  async remove(userId: string, id: string): Promise<void> {
    const { clientId, providerId } = await this.own(userId, id);
    await this.queue.closeSession(id);
    // Deletes the runner and its tokens with it.
    await this.prisma.oAuthClient.delete({ where: { clientId } });
    await this.refreshProviderModels(userId, providerId);
    await this.queue.runnerChanged(userId);
    this.runnerChanged(userId, 'deleted');
  }

  async setWaitMinutes(userId: string, minutes: number): Promise<void> {
    await this.prisma.user.update({ where: { id: userId }, data: { runnerWaitMinutes: minutes } });
    this.runnerChanged(userId);
  }

  /** The log lines a job's runner sent, oldest first. */
  async jobLogs(userId: string, jobId: string) {
    const logs = await this.prisma.runnerTaskLog.findMany({
      where: { task: { userId, jobId } },
      orderBy: [{ time: 'asc' }, { attempt: 'asc' }, { seq: 'asc' }],
      select: { attempt: true, level: true, message: true, time: true, task: { select: { runnerName: true } } },
    });
    return logs.map(({ time, task, ...line }) => ({ ...line, runnerName: task.runnerName ?? undefined, time: time.getTime() }));
  }

  async updateSettings(changes: unknown) {
    const settings = await this.settings.update(changes);
    const runners = await this.prisma.runner.findMany({ where: { version: { not: null } }, select: { id: true, userId: true, version: true, updateNeeded: true } });
    for (const runner of runners) {
      const updateNeeded = isOlderVersion(runner.version!, settings.minRunnerVersion);
      if (updateNeeded === runner.updateNeeded) continue;
      await this.prisma.runner.updateMany({ where: { id: runner.id }, data: { updateNeeded } });
      await this.queue.runnerChanged(runner.userId);
    }
    return settings;
  }

  // ── Used by the runner API ────────────────────────────────────────────────

  /** Save the combined models of the user's runners on their provider, where every model picker reads them. */
  async refreshProviderModels(userId: string, providerId: string): Promise<void> {
    const runners = await this.prisma.runner.findMany({ where: { userId, providerId }, orderBy: { createdAt: 'asc' }, select: { models: true } });
    const models = combineManifests(runners.flatMap((runner) => runner.models as unknown as ModelManifest[]));
    await this.prisma.provider.updateMany({ where: { id: providerId, userId }, data: { models: models as unknown as Prisma.InputJsonValue } });
  }

  modelOf(modelKey: string): { model: string; version: string } {
    const parts = splitModelKey(modelKey);
    if (!parts) throw new Error(`Invalid model key: ${modelKey}`);
    return parts;
  }

  runnerChanged(userId: string, action: 'created' | 'updated' | 'deleted' = 'updated'): void {
    this.liveEvents.publishChange(userId, { resource: 'runner', action });
  }

  // ── Upkeep ────────────────────────────────────────────────────────────────

  start(): void {
    if (this.timers.length > 0) return;
    const run = (name: string, work: () => Promise<void>) => work().catch((error) => console.error(`[RunnerService] ${name} failed:`, error));
    this.timers.push(
      setInterval(() => void run('Sweep', () => this.sweep()), SWEEP_INTERVAL_MS),
      setInterval(() => void run('Clean-up', () => this.cleanUp()), CLEAN_UP_INTERVAL_MS),
    );
    void run('Resuming leases', () => this.queue.resumeLeases());
    void run('Clean-up', () => this.cleanUp());
  }

  stop(): void {
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
    this.queue.close();
  }

  async sweep(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      await this.queue.sweep();
      await this.jobs.saveUnsaved();
    } finally {
      this.sweeping = false;
    }
  }

  async cleanUp(now = Date.now()): Promise<void> {
    await this.prisma.oAuthAccessToken.deleteMany({ where: { client: { runner: { isNot: null } }, expiresAt: { lt: new Date(now) } } });
    await this.prisma.runnerAuthorization.deleteMany({ where: { expiresAt: { lt: new Date(now) } } });
    await this.prisma.runnerTask.deleteMany({ where: { finishedAt: { lt: new Date(now - KEEP_TASKS_MS) } } });
    await this.prisma.runnerTaskLog.deleteMany({ where: { time: { lt: new Date(now - KEEP_TASKS_MS) } } });
    await this.files.cleanUp(now);
  }

  private async own(userId: string, id: string): Promise<Runner> {
    const runner = await this.prisma.runner.findFirst({ where: { id, userId } });
    if (!runner) throw new RunnerRequestError(404, 'Runner not found');
    return runner;
  }
}

const limitMessage = (max: number) => `You can have at most ${max} runners. Remove one first.`;

export function isOnline(runner: Runner, leaseSeconds: number): boolean {
  return !!runner.sessionId && !!runner.lastSeenAt && Date.now() - runner.lastSeenAt.getTime() < leaseSeconds * 1000;
}

function stateOf(runner: Runner, { online, busy, expired }: { online: boolean; busy: boolean; expired: boolean }): RunnerState {
  if (runner.disabled) return 'disabled';
  if (expired) return 'expired';
  if (runner.pauseReason) return runner.pauseReason === 'failures' ? 'paused_failures' : 'paused';
  if (!online) return 'offline';
  if (runner.updateNeeded) return 'update_needed';
  return busy ? 'busy' : 'idle';
}
