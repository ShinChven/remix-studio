import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient, type Runner, type RunnerTask } from '@prisma/client';
import { loraKeyOf, modelKeyOf, isOlderVersion } from './models';
import { RunnerApiError, sessionGone, taskGone, type CompleteRequest, type FailRequest, type HeldTask, type RunnerProgress, type SessionRequest } from './protocol';
import type { RunnerSettingsStore } from './settings';

/** Times a task may fail, or lose its runner, before the job fails. */
const MAX_FAILURES = 3;
/** Different jobs a runner may fail in a row before it is paused. */
const MAX_FAILED_JOBS = 3;
/** A task the runner does not list this long after claiming it never reached the runner, or was forgotten by it. */
const UNLISTED_TASK_SECONDS = 30;
/** Failures that say nothing about the runner: the request itself is wrong. */
const REQUEST_FAILURES = new Set(['invalid_request']);
/** The runner was stopped by its owner: the task goes back unharmed. */
const RELEASE_CODE = 'runner_stopped';

/** Columns hold UTC without a time zone, whatever zone the database session is in. */
const UTC_NOW = Prisma.sql`(clock_timestamp() AT TIME ZONE 'UTC')`;

/** Whether runner `r` can take work: online, not paused, not disabled, new enough. */
const isAvailable = (leaseSeconds: number) => Prisma.sql`(
  r."sessionId" IS NOT NULL AND r."pauseReason" IS NULL AND NOT r."disabled" AND NOT r."updateNeeded"
  AND r."lastSeenAt" > ${UTC_NOW} - make_interval(secs => ${leaseSeconds}::int))`;

export type TaskChange = 'queued' | 'running' | 'failed' | 'completed';

export interface TaskQueueEvents {
  /** A task moved to another state, after the database was updated. */
  onTaskChange(task: RunnerTask, change: TaskChange): Promise<void> | void;
  /** A runner's state, models or current job changed. */
  onRunnerChange(userId: string): void;
}

interface Waiter {
  runnerId: string;
  sessionId: string;
  idleSince: number;
  done: boolean;
  settle(task: RunnerTask | null, error?: unknown): void;
}

/**
 * The queue of tasks for users' own runners. All of it lives in PostgreSQL, so a
 * restart loses nothing; only the open claim requests are held in memory, and a
 * new task wakes just its owner's.
 */
export class RunnerTaskQueue {
  private waiters = new Map<string, Set<Waiter>>();
  private chains = new Map<string, Promise<unknown>>();
  private closed = false;

  constructor(private prisma: PrismaClient, private settings: RunnerSettingsStore, private events: TaskQueueEvents) {}

  // ── Sessions ──────────────────────────────────────────────────────────────

  async openSession(runnerId: string, request: SessionRequest): Promise<{ sessionId: string; modelsChanged: boolean }> {
    const { leaseSeconds, minRunnerVersion } = await this.settings.get();
    const sessionId = randomUUID();
    const models = request.models as unknown as Prisma.InputJsonValue;
    const result = await this.prisma.$transaction(async (tx) => {
      const [runner] = await tx.$queryRaw<(Runner & { online: boolean })[]>`
        SELECT r.*, COALESCE(r."sessionId" IS NOT NULL AND r."lastSeenAt" > ${UTC_NOW} - make_interval(secs => ${leaseSeconds}::int), false) AS "online"
        FROM "Runner" r WHERE r."id" = ${runnerId} FOR UPDATE`;
      if (!runner) throw sessionGone();
      if (runner.online && runner.installationId !== request.installationId) {
        throw new RunnerApiError(409, 'credential_in_use', 'This credential is already online on another machine.');
      }
      const previousModels = JSON.stringify(sortKeys(runner.models));
      await tx.runner.update({
        where: { id: runnerId },
        data: {
          sessionId,
          installationId: request.installationId,
          version: request.runnerVersion,
          updateNeeded: isOlderVersion(request.runnerVersion, minRunnerVersion),
          hardware: request.hardware,
          slots: request.slots,
          models,
          modelKeys: request.models.map(modelKeyOf),
          loraKeys: request.models.flatMap((model) => (model.loras?.items ?? []).map((lora) => loraKeyOf(modelKeyOf(model), lora))),
        },
      });
      await tx.$executeRaw`UPDATE "Runner" SET "lastSeenAt" = ${UTC_NOW}${runner.online ? Prisma.empty : Prisma.sql`, "idleSince" = ${UTC_NOW}`} WHERE "id" = ${runnerId}`;
      return { userId: runner.userId, modelsChanged: previousModels !== JSON.stringify(sortKeys(request.models)) };
    });
    this.dropWaiters(result.userId, (waiter) => waiter.runnerId === runnerId);
    await this.refreshAvailability(result.userId);
    this.events.onRunnerChange(result.userId);
    return { sessionId, modelsChanged: result.modelsChanged };
  }

  /** Go offline. Tasks the runner still holds go back to the queue. */
  async closeSession(runnerId: string, sessionId?: string): Promise<void> {
    const runner = await this.prisma.runner.findUnique({ where: { id: runnerId }, select: { userId: true, sessionId: true } });
    if (!runner?.sessionId || (sessionId && runner.sessionId !== sessionId)) return;
    await this.prisma.runner.updateMany({ where: { id: runnerId, sessionId: runner.sessionId }, data: { sessionId: null } });
    this.dropWaiters(runner.userId, (waiter) => waiter.runnerId === runnerId);
    await this.releaseTasks(runner.userId, Prisma.sql`"runnerId" = ${runnerId}`);
    await this.refreshAvailability(runner.userId);
    this.events.onRunnerChange(runner.userId);
    void this.dispatch(runner.userId);
  }

  /** Extend the leases of the tasks the runner holds. Returns the ones it must stop. */
  async heartbeat(runnerId: string, sessionId: string, held: HeldTask[]): Promise<HeldTask[]> {
    const { leaseSeconds } = await this.settings.get();
    const [runner] = await this.prisma.$queryRaw<{ userId: string; wasOnline: boolean }[]>`
      UPDATE "Runner" r SET "lastSeenAt" = ${UTC_NOW}
      FROM (SELECT "id", "lastSeenAt" AS "seen" FROM "Runner" WHERE "id" = ${runnerId}) before
      WHERE r."id" = before."id" AND r."sessionId" = ${sessionId}
      RETURNING r."userId", before."seen" > ${UTC_NOW} - make_interval(secs => ${leaseSeconds}::int) AS "wasOnline"`;
    if (!runner) throw sessionGone();

    const cancelled: HeldTask[] = [];
    for (const task of held) {
      if (await this.renew(runnerId, task, leaseSeconds)) continue;
      // Finished while this heartbeat was on its way: nothing to stop.
      const finished = await this.prisma.runnerTask.count({ where: { id: task.id, runnerId, attempt: task.attempt, state: 'completed' } });
      if (!finished) cancelled.push(task);
    }

    const ids = held.map((task) => task.id);
    const released = await this.releaseTasks(runner.userId, Prisma.sql`"runnerId" = ${runnerId} AND NOT ("id" = ANY(${ids}::text[]))
      AND "claimedAt" < ${UTC_NOW} - make_interval(secs => ${UNLISTED_TASK_SECONDS}::int)`);
    if (!runner.wasOnline) {
      await this.refreshAvailability(runner.userId);
      this.events.onRunnerChange(runner.userId);
    }
    if (released > 0) void this.dispatch(runner.userId);
    return cancelled;
  }

  // ── Tasks ─────────────────────────────────────────────────────────────────

  /** Tell the queue about a task that was just added for a user. */
  async taskAdded(task: Pick<RunnerTask, 'id' | 'userId'>): Promise<void> {
    await this.refreshAvailability(task.userId, task.id);
    void this.dispatch(task.userId);
  }

  /** Wait for a task this runner can do, or null when none came in time. */
  async claim(runner: Pick<Runner, 'id' | 'userId' | 'idleSince'>, sessionId: string, signal?: AbortSignal): Promise<RunnerTask | null> {
    const { claimWaitSeconds } = await this.settings.get();
    if (this.closed || signal?.aborted) return null;
    const { userId } = runner;
    const task = await new Promise<RunnerTask | null>((resolve, reject) => {
      const onAbort = () => waiter.settle(null);
      const timer = setTimeout(onAbort, claimWaitSeconds * 1000);
      const waiter: Waiter = {
        runnerId: runner.id,
        sessionId,
        idleSince: runner.idleSince.getTime(),
        done: false,
        settle: (result, error) => {
          if (waiter.done) return;
          waiter.done = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          const waiting = this.waiters.get(userId);
          waiting?.delete(waiter);
          if (waiting?.size === 0) this.waiters.delete(userId);
          if (error) reject(error);
          else resolve(result);
        },
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const waiting = this.waiters.get(userId) ?? new Set<Waiter>();
      waiting.add(waiter);
      this.waiters.set(userId, waiting);
      void this.exclusive(userId, () => this.offer(waiter));
    });
    if (task && signal?.aborted) {
      await this.releaseTasks(userId, Prisma.sql`"id" = ${task.id} AND "attempt" = ${task.attempt}`);
      void this.dispatch(userId);
      return null;
    }
    return task;
  }

  /** Offer waiting tasks to the user's waiting runners, the one idle longest first. */
  dispatch(userId: string): Promise<void> {
    if (!this.waiters.has(userId)) return Promise.resolve();
    return this.exclusive(userId, async () => {
      const waiting = Array.from(this.waiters.get(userId) ?? []).sort((a, b) => a.idleSince - b.idleSince);
      for (const waiter of waiting) await this.offer(waiter);
    });
  }

  /** The task, if this runner holds that attempt of it. Extends its lease. */
  async held(runnerId: string, task: HeldTask): Promise<RunnerTask> {
    const { leaseSeconds } = await this.settings.get();
    const renewed = await this.renew(runnerId, task, leaseSeconds);
    if (!renewed) throw taskGone();
    return renewed;
  }

  async saveProgress(taskId: string, attempt: number, progress: RunnerProgress): Promise<void> {
    await this.prisma.runnerTask.updateMany({
      where: { id: taskId, attempt, state: 'running' },
      data: { progress: progress as unknown as Prisma.InputJsonValue },
    });
  }

  /** Returns false when this attempt had already been completed. */
  async complete(runnerId: string, taskId: string, request: CompleteRequest): Promise<boolean> {
    const { attempt, ...result } = request;
    const done = await this.prisma.runnerTask.findFirst({ where: { id: taskId, runnerId, attempt, state: 'completed' }, select: { id: true } });
    if (done) return false;
    const task = await this.held(runnerId, { id: taskId, attempt });
    if (!task.outputKey) throw new RunnerApiError(409, 'output_missing', 'Upload the result before completing the task.');
    const { count } = await this.prisma.runnerTask.updateMany({
      where: { id: taskId, runnerId, attempt, state: 'running' },
      data: { state: 'completed', result, finishedAt: new Date(), leaseExpiresAt: null, error: null },
    });
    if (count === 0) throw taskGone();
    await this.prisma.$executeRaw`UPDATE "Runner" SET "failedJobIds" = '{}', "lastError" = NULL, "idleSince" = ${UTC_NOW} WHERE "id" = ${runnerId}`;
    await this.announce(taskId, 'completed');
    return true;
  }

  async fail(runnerId: string, taskId: string, request: FailRequest): Promise<void> {
    const task = await this.held(runnerId, { id: taskId, attempt: request.attempt });
    if (request.code === RELEASE_CODE) {
      await this.releaseTasks(task.userId, Prisma.sql`"id" = ${taskId} AND "attempt" = ${request.attempt}`);
    } else {
      const final = !request.retryable || task.failures + 1 >= MAX_FAILURES;
      const { count } = await this.prisma.runnerTask.updateMany({
        where: { id: taskId, runnerId, attempt: request.attempt, state: 'running' },
        data: {
          state: final ? 'failed' : 'queued',
          failures: { increment: 1 },
          triedRunnerIds: { push: runnerId },
          error: request.message,
          progress: Prisma.DbNull,
          leaseExpiresAt: null,
          outputKey: null,
          // Kept on a failed task, for its history. A queued one must not be resumed by this attempt.
          ...(final ? { finishedAt: new Date() } : { runnerId: null, runnerName: null }),
        },
      });
      if (count === 0) throw taskGone();
      await this.recordRunnerFailure(runnerId, task.jobId, request);
      await this.refreshAvailability(task.userId);
      await this.announce(taskId, final ? 'failed' : 'queued');
    }
    await this.prisma.$executeRaw`UPDATE "Runner" SET "idleSince" = ${UTC_NOW} WHERE "id" = ${runnerId}`;
    this.events.onRunnerChange(task.userId);
    void this.dispatch(task.userId);
  }

  /** A runner was paused, resumed or otherwise changed by its owner, or had its task cancelled. */
  async runnerChanged(userId: string): Promise<void> {
    await this.refreshAvailability(userId);
    this.events.onRunnerChange(userId);
    void this.dispatch(userId);
  }

  // ── Upkeep ────────────────────────────────────────────────────────────────

  /** After a restart, runners get a full lease to reconnect before their tasks are given away. */
  async resumeLeases(): Promise<void> {
    const { leaseSeconds } = await this.settings.get();
    const until = Prisma.sql`${UTC_NOW} + make_interval(secs => ${leaseSeconds}::int)`;
    await this.prisma.$executeRaw`UPDATE "RunnerTask" SET "leaseExpiresAt" = ${until} WHERE "state" = 'running'`;
  }

  /** Requeue the tasks of lost runners, and fail those that waited too long for a suitable one. */
  async sweep(): Promise<void> {
    const lost = await this.prisma.$queryRaw<{ id: string; userId: string; state: TaskChange }[]>`
      UPDATE "RunnerTask" SET
        "failures" = "failures" + 1,
        "state" = CASE WHEN "failures" + 1 >= ${MAX_FAILURES}::int THEN 'failed' ELSE 'queued' END,
        "finishedAt" = CASE WHEN "failures" + 1 >= ${MAX_FAILURES}::int THEN ${UTC_NOW} END,
        "triedRunnerIds" = array_append("triedRunnerIds", "runnerId"),
        "leaseExpiresAt" = NULL, "progress" = NULL, "updatedAt" = ${UTC_NOW},
        "error" = 'Lost contact with runner ' || COALESCE("runnerName", '') || ' while it was working on this.'
      WHERE "state" = 'running' AND "leaseExpiresAt" < ${UTC_NOW}
      RETURNING "id", "userId", "state"`;
    await this.refreshAvailability();
    for (const task of lost) await this.announce(task.id, task.state);
    for (const userId of new Set(lost.map((task) => task.userId))) {
      this.events.onRunnerChange(userId);
      void this.dispatch(userId);
    }

    const expired = await this.prisma.$queryRaw<{ id: string }[]>`
      UPDATE "RunnerTask" t SET
        "state" = 'failed', "finishedAt" = ${UTC_NOW}, "updatedAt" = ${UTC_NOW},
        "error" = 'No runner supporting ' || t."modelName" ||
          COALESCE(' with ' || (SELECT string_agg('the LoRA ' || lora, ' and ') FROM jsonb_array_elements_text(t."request"->'loraNames') lora), '') ||
          ' came online within ' ||
          CASE WHEN u."runnerWaitMinutes" % 60 = 0
            THEN (u."runnerWaitMinutes" / 60) || CASE WHEN u."runnerWaitMinutes" = 60 THEN ' hour' ELSE ' hours' END
            ELSE u."runnerWaitMinutes" || CASE WHEN u."runnerWaitMinutes" = 1 THEN ' minute' ELSE ' minutes' END END || '.'
      FROM "User" u
      WHERE u."id" = t."userId" AND t."state" = 'queued'
        AND t."noRunnerSince" < ${UTC_NOW} - make_interval(mins => u."runnerWaitMinutes")
      RETURNING t."id"`;
    for (const task of expired) await this.announce(task.id, 'failed');
  }

  /** Answer every waiting claim, so the server can shut down. */
  close(): void {
    this.closed = true;
    for (const userId of Array.from(this.waiters.keys())) this.dropWaiters(userId, () => true);
  }

  /**
   * Start or stop the wait clock of queued tasks: it runs only while no runner
   * that could take the task is available.
   */
  private async refreshAvailability(userId?: string, taskId?: string): Promise<void> {
    const { leaseSeconds } = await this.settings.get();
    await this.prisma.$executeRaw`
      UPDATE "RunnerTask" t SET "noRunnerSince" = CASE WHEN s."available" THEN NULL ELSE ${UTC_NOW} END
      FROM (
        SELECT q."id", EXISTS (
          SELECT 1 FROM "Runner" r WHERE r."userId" = q."userId" AND q."modelKey" = ANY(r."modelKeys") AND q."loraKeys" <@ r."loraKeys" AND ${isAvailable(leaseSeconds)}
        ) AS "available"
        FROM "RunnerTask" q
        WHERE q."state" = 'queued'
          ${userId ? Prisma.sql`AND q."userId" = ${userId}` : Prisma.empty}
          ${taskId ? Prisma.sql`AND q."id" = ${taskId}` : Prisma.empty}
      ) s
      WHERE t."id" = s."id" AND t."state" = 'queued' AND s."available" = (t."noRunnerSince" IS NOT NULL)`;
  }

  /**
   * Extend one lease. A task whose lease ran out but which nobody else took yet
   * goes back to the runner, so a dropped connection does not cost its work.
   */
  private async renew(runnerId: string, task: HeldTask, leaseSeconds: number): Promise<RunnerTask | null> {
    const rows = await this.prisma.$queryRaw<{ id: string; resumed: boolean }[]>`
      UPDATE "RunnerTask" t SET
        "leaseExpiresAt" = ${UTC_NOW} + make_interval(secs => ${leaseSeconds}::int),
        "state" = 'running', "noRunnerSince" = NULL,
        "failures" = CASE WHEN before."state" = 'queued' THEN GREATEST(t."failures" - 1, 0) ELSE t."failures" END,
        "triedRunnerIds" = CASE WHEN before."state" = 'queued' THEN array_remove(t."triedRunnerIds", ${runnerId}) ELSE t."triedRunnerIds" END,
        "error" = CASE WHEN before."state" = 'queued' THEN NULL ELSE t."error" END
      FROM (SELECT "id", "state" FROM "RunnerTask"
        WHERE "id" = ${task.id} AND "runnerId" = ${runnerId} AND "attempt" = ${task.attempt} AND "state" IN ('running', 'queued') FOR UPDATE) before
      WHERE t."id" = before."id"
      RETURNING t."id", before."state" = 'queued' AS "resumed"`;
    if (rows.length === 0) return null;
    if (rows[0].resumed) await this.announce(task.id, 'running');
    return this.prisma.runnerTask.findUnique({ where: { id: task.id } });
  }

  private async offer(waiter: Waiter): Promise<void> {
    if (waiter.done) return;
    try {
      const task = await this.take(waiter.runnerId, waiter.sessionId);
      if (!task) return;
      // Before the runner hears of it, so its first reports find the job in step.
      await this.announce(task.id, 'running');
      if (waiter.done) {
        // The request ended while the task was being claimed.
        await this.releaseTasks(task.userId, Prisma.sql`"id" = ${task.id} AND "attempt" = ${task.attempt}`);
        return;
      }
      waiter.settle(task);
      this.events.onRunnerChange(task.userId);
    } catch (error) {
      waiter.settle(null, error);
    }
  }

  /** Move the oldest suitable task to this runner. Locks the runner's row, so its slots cannot be overbooked. */
  private async take(runnerId: string, sessionId: string): Promise<RunnerTask | null> {
    const { leaseSeconds } = await this.settings.get();
    return this.prisma.$transaction(async (tx) => {
      const [runner] = await tx.$queryRaw<(Runner & { userStatus: string })[]>`
        SELECT r.*, u."status" AS "userStatus" FROM "Runner" r JOIN "User" u ON u."id" = r."userId"
        WHERE r."id" = ${runnerId} FOR UPDATE OF r`;
      if (!runner || runner.sessionId !== sessionId) throw sessionGone();
      if (runner.userStatus === 'disabled' || runner.disabled || runner.pauseReason || runner.updateNeeded) return null;
      const running = await tx.runnerTask.count({ where: { runnerId, state: 'running' } });
      if (running >= runner.slots) return null;

      const claimed = await tx.$queryRaw<{ id: string }[]>`
        UPDATE "RunnerTask" SET
          "state" = 'running', "attempt" = "attempt" + 1, "runnerId" = ${runnerId}, "runnerName" = ${runner.name},
          "claimedAt" = ${UTC_NOW}, "leaseExpiresAt" = ${UTC_NOW} + make_interval(secs => ${leaseSeconds}::int),
          "noRunnerSince" = NULL, "progress" = NULL, "outputKey" = NULL, "updatedAt" = ${UTC_NOW}
        WHERE "id" = (
          SELECT t."id" FROM "RunnerTask" t
          WHERE t."userId" = ${runner.userId} AND t."state" = 'queued' AND t."modelKey" = ANY(${runner.modelKeys}::text[])
            AND t."loraKeys" <@ ${runner.loraKeys}::text[]
            -- A task that failed here goes to a runner that has not tried it, while there is one.
            AND (NOT (${runnerId} = ANY(t."triedRunnerIds")) OR NOT EXISTS (
              SELECT 1 FROM "Runner" r WHERE r."userId" = t."userId" AND t."modelKey" = ANY(r."modelKeys")
                AND t."loraKeys" <@ r."loraKeys" AND ${isAvailable(leaseSeconds)} AND NOT (r."id" = ANY(t."triedRunnerIds"))))
          ORDER BY t."createdAt", t."id" LIMIT 1
          FOR UPDATE OF t SKIP LOCKED)
        RETURNING "id"`;
      return claimed.length > 0 ? tx.runnerTask.findUnique({ where: { id: claimed[0].id } }) : null;
    });
  }

  /** Put running tasks back in the queue without counting a failure. */
  private async releaseTasks(userId: string, where: Prisma.Sql): Promise<number> {
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      UPDATE "RunnerTask" SET "state" = 'queued', "runnerId" = NULL, "runnerName" = NULL, "leaseExpiresAt" = NULL,
        "progress" = NULL, "outputKey" = NULL, "updatedAt" = ${UTC_NOW}
      WHERE "userId" = ${userId} AND "state" = 'running' AND ${where}
      RETURNING "id"`;
    if (rows.length > 0) await this.refreshAvailability(userId);
    for (const row of rows) await this.announce(row.id, 'queued');
    return rows.length;
  }

  private async recordRunnerFailure(runnerId: string, jobId: string, request: FailRequest): Promise<void> {
    await this.prisma.runner.updateMany({ where: { id: runnerId }, data: { lastError: request.message } });
    if (REQUEST_FAILURES.has(request.code)) return;
    await this.prisma.$executeRaw`
      UPDATE "Runner" SET
        "failedJobIds" = array_append("failedJobIds", ${jobId}),
        "pauseReason" = CASE WHEN cardinality("failedJobIds") + 1 >= ${MAX_FAILED_JOBS}::int THEN COALESCE("pauseReason", 'failures') ELSE "pauseReason" END
      WHERE "id" = ${runnerId} AND NOT (${jobId} = ANY("failedJobIds"))`;
  }

  private async announce(taskId: string, change: TaskChange): Promise<void> {
    const task = await this.prisma.runnerTask.findUnique({ where: { id: taskId } });
    if (!task) return;
    try {
      await this.events.onTaskChange(task, change);
    } catch (error) {
      console.error(`[RunnerTaskQueue] Handling task ${taskId} (${change}) failed:`, error);
    }
  }

  private dropWaiters(userId: string, matches: (waiter: Waiter) => boolean): void {
    for (const waiter of Array.from(this.waiters.get(userId) ?? [])) if (matches(waiter)) waiter.settle(null);
  }

  /** One claim round per user at a time, so the runner idle longest really goes first. */
  private exclusive(userId: string, run: () => Promise<void>): Promise<void> {
    const next = (this.chains.get(userId) ?? Promise.resolve()).then(run).catch((error) => {
      console.error('[RunnerTaskQueue] Claim round failed:', error);
    });
    this.chains.set(userId, next);
    void next.finally(() => {
      if (this.chains.get(userId) === next) this.chains.delete(userId);
    });
    return next;
  }
}

/** JSONB does not keep key order, so compare manifests with their keys sorted. */
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, sortKeys(item)]));
}
