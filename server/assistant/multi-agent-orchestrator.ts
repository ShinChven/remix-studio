import { z } from 'zod';
import {
  AssistantRepository,
  type AssistantPendingConfirmationRecord,
  type AssistantAgentRecord,
  type AssistantAgentStatus,
  type AssistantMultiAgentRunRecord,
  type AssistantMultiAgentRunStatus,
  type AssistantMultiAgentToolScope,
} from '../db/assistant-repository';
import type { AssistantToolDefinition, ToolResult } from '../mcp/tool-definitions';
import type {
  AssistantRunner,
  AssistantStatusEvent,
  ScopedLoopOptions,
  MultiAgentCoordinatorToolProvider,
  TurnResult,
} from './assistant-runner';
import { buildMultiAgentWorkerSystemPrompt } from './system-prompt';

const READ_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const MULTI_AGENT_ANNOTATIONS = {
  // Multi-agent orchestration & blackboard tools never mutate Remix Studio workspace
  // entities directly — workspace writes remain confirmation-gated separately.
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

export const MULTI_AGENT_LIMITS = {
  MAX_CONCURRENT_WORKERS: 4,
  MAX_WORKERS_PER_RUN: 12,
  MAX_WORKER_ITERATIONS: 20,
  MAX_WORKER_TOOL_CALLS: 40,
  MAX_MULTI_AGENT_WALL_CLOCK_MS: 10 * 60 * 1000,
};

/**
 * In-memory async mutex keyed by entity (`project:<id>`, `library:<id>`,
 * `post:<id>`, `campaign:<id>`). Serializes concurrent write mutations from
 * multiple workers to the same entity — especially full-replacement
 * tools like `update_project` (`workflowItems`).
 */
class EntityMutexMap {
  private tails = new Map<string, Promise<void>>();

  async acquire(keys: string[]): Promise<() => void> {
    const unique = Array.from(new Set(keys)).sort();
    if (unique.length === 0) return () => {};

    const releases: Array<() => void> = [];
    for (const key of unique) {
      const prev = this.tails.get(key) ?? Promise.resolve();
      let release!: () => void;
      const next = new Promise<void>((resolve) => {
        release = resolve;
      });
      const chained = prev.then(() => next);
      this.tails.set(key, chained);
      await prev;
      releases.push(() => {
        release();
        if (this.tails.get(key) === chained) {
          this.tails.delete(key);
        }
      });
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (let i = releases.length - 1; i >= 0; i--) {
        releases[i]();
      }
    };
  }
}

/**
 * Extract entity lock keys from a write tool's arguments so concurrent workers
 * cannot race on the same workspace entity.
 */
export function extractEntityLockKeys(toolName: string, args: unknown): string[] {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return [];
  const obj = args as Record<string, unknown>;
  const keys: string[] = [];
  const add = (prefix: string, value: unknown) => {
    if (typeof value === 'string' && value.trim()) keys.push(`${prefix}:${value.trim()}`);
  };
  add('project', obj.projectId);
  add('library', obj.library_id);
  add('library', obj.libraryId);
  add('campaign', obj.campaignId);
  add('post', obj.postId);
  if (keys.length === 0 && (toolName === 'create_library' || toolName === 'create_project_with_workflow' || toolName === 'create_campaign')) {
    // Creation of a brand-new entity has no existing ID to contend on.
    return [];
  }
  return keys;
}

/** Simple bounded concurrency semaphore for per-run worker execution. */
class ConcurrencyPool {
  private running = 0;
  private queue: Array<() => void> = [];

  constructor(private readonly maxConcurrent: number) {}

  async run<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    if (signal?.aborted) {
      throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
    }
    if (this.running >= this.maxConcurrent) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const idx = this.queue.indexOf(grant);
          if (idx >= 0) this.queue.splice(idx, 1);
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        };
        const grant = () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        this.queue.push(grant);
      });
    }
    this.running += 1;
    try {
      return await fn();
    } finally {
      this.running -= 1;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

interface WorkerRuntime {
  agent: AssistantAgentRecord;
  abortController: AbortController;
  promise: Promise<void> | null;
}

interface ActiveMultiAgentSession {
  multiAgentRunId: string;
  conversationId: string;
  userId: string;
  startedAt: number;
  pool: ConcurrencyPool;
  workers: Map<string, WorkerRuntime>;
  workersByName: Map<string, WorkerRuntime>;
}

function jsonResult(payload: unknown, isError = false): ToolResult {
  return {
    text: JSON.stringify(payload),
    structuredContent: typeof payload === 'object' && payload !== null && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : { result: payload },
    ...(isError ? { isError: true } : {}),
  };
}

function summarizeWorkerResult(result: TurnResult): { status: AssistantAgentStatus; summary: string } {
  if (result.kind === 'final') {
    const raw = (result.finalMessage.content || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    const summary = raw.length > 1200 ? `${raw.slice(0, 1197)}...` : (raw || 'Completed.');
    return { status: 'completed', summary };
  }
  if (result.kind === 'awaiting_confirmation') {
    return {
      status: 'awaiting_confirmation',
      summary: `Awaiting confirmation: ${result.confirmation.summary || result.confirmation.toolName}`,
    };
  }
  if (result.kind === 'stopped') {
    return { status: 'stopped', summary: 'Stopped at user request.' };
  }
  if (result.kind === 'awaiting_input') {
    // Workers are never offered `ask_user`; treat a stray pause as a failure.
    return { status: 'failed', summary: 'Worker tried to ask the user a question.' };
  }
  return { status: 'failed', summary: result.error || 'Worker failed.' };
}

/** A run's status, derived from where its agents stand. */
function deriveRunStatus(agents: Pick<AssistantAgentRecord, 'status'>[]): AssistantMultiAgentRunStatus {
  if (agents.some((a) => a.status === 'queued' || a.status === 'running')) return 'running';
  if (agents.some((a) => a.status === 'awaiting_confirmation')) return 'awaiting_confirmation';
  if (agents.length > 0 && agents.every((a) => a.status === 'stopped')) return 'stopped';
  if (agents.some((a) => a.status === 'failed') && agents.every((a) => a.status === 'failed' || a.status === 'stopped')) {
    return 'failed';
  }
  return 'completed';
}

function isSettledRunStatus(status: AssistantMultiAgentRunStatus): boolean {
  return status === 'completed' || status === 'stopped' || status === 'failed';
}

/** Whether any worker of a session is still queued or running. */
function hasLiveWorkers(session: ActiveMultiAgentSession): boolean {
  return Array.from(session.workers.values()).some(
    (w) => w.agent.status === 'queued' || w.agent.status === 'running',
  );
}

export class MultiAgentOrchestrator implements MultiAgentCoordinatorToolProvider {
  private sessionsByConversation = new Map<string, ActiveMultiAgentSession>();
  private entityLocks = new EntityMutexMap();
  /** Workers resumed after an approval, by agent id, so they can still be stopped. */
  private resumedWorkerAborts = new Map<string, AbortController>();

  constructor(
    private repo: AssistantRepository,
    private runner: AssistantRunner,
  ) {}

  private acquireEntityLocks = (toolName: string, args: unknown): Promise<() => void> => {
    const keys = extractEntityLockKeys(toolName, args);
    return this.entityLocks.acquire(keys);
  };

  private createBlackboardTools(ctx: {
    multiAgentRunId: string;
    conversationId: string;
    authorAgentId?: string | null;
    authorName: string;
    allowWrite: boolean;
  }): AssistantToolDefinition[] {
    const readTool: AssistantToolDefinition = {
      name: 'read_blackboard',
      title: 'Read Blackboard',
      description: 'Read shared draft entries and artifacts written by the Coordinator or workers for the current multi-agent run.',
      category: 'read',
      annotations: READ_ANNOTATIONS,
      inputSchema: {
        key: z.string().optional().describe('Optional exact entry key to fetch. Omit to list all entries in this multi-agent run.'),
      },
      handler: async () => jsonResult({ entries: [] }),
    };
    readTool.handler = async (_userId, rawArgs) => {
      const args = (rawArgs ?? {}) as { key?: string };
      const entries = await this.repo.listBlackboardEntries(ctx.conversationId, ctx.multiAgentRunId);
      const filtered = args.key ? entries.filter((e) => e.key === args.key) : entries;
      return jsonResult({
        multiAgentRunId: ctx.multiAgentRunId,
        count: filtered.length,
        entries: filtered.map((e) => ({
          id: e.id,
          key: e.key,
          title: e.title,
          content: e.content,
          dataJson: e.dataJson,
          authorName: e.authorName,
          updatedAt: e.updatedAt,
        })),
      });
    };

    if (!ctx.allowWrite) return [readTool];

    const writeTool: AssistantToolDefinition = {
      name: 'write_blackboard',
      title: 'Write Blackboard',
      description: 'Save or update a shared draft or structured artifact on the shared blackboard so the Coordinator and peer workers can read it.',
      category: 'read', // Never workspace-mutating; always allowed without confirmation.
      annotations: MULTI_AGENT_ANNOTATIONS,
      inputSchema: {
        key: z.string().min(1).max(120).describe('Unique key for this entry within the multi-agent run (e.g. "prompts-batch-1", "campaign-outline").'),
        title: z.string().max(200).optional().describe('Short human-readable title.'),
        content: z.string().min(1).max(40000).describe('Markdown or plain text draft content.'),
        dataJson: z.unknown().optional().describe('Optional structured JSON payload.'),
      },
      handler: async (_userId, rawArgs) => {
        const args = rawArgs as { key: string; title?: string; content: string; dataJson?: unknown };
        const entry = await this.repo.upsertBlackboardEntry({
          multiAgentRunId: ctx.multiAgentRunId,
          conversationId: ctx.conversationId,
          key: args.key.trim(),
          title: args.title?.trim() || null,
          content: args.content,
          dataJson: args.dataJson,
          authorAgentId: ctx.authorAgentId ?? null,
          authorName: ctx.authorName,
        });
        return jsonResult({
          saved: true,
          entry: {
            id: entry.id,
            key: entry.key,
            title: entry.title,
            authorName: entry.authorName,
            updatedAt: entry.updatedAt,
          },
        });
      },
    };

    return [readTool, writeTool];
  }

  createCoordinatorTools(ctx: {
    userId: string;
    conversationId: string;
    defaultProviderId: string;
    defaultModelId: string;
    workerProviderId?: string | null;
    workerModelId?: string | null;
    abortSignal?: AbortSignal;
    onStatusEvent?: (event: AssistantStatusEvent) => void;
  }): AssistantToolDefinition[] {
    const emit = (event: AssistantStatusEvent) => {
      try { ctx.onStatusEvent?.(event); } catch { /* best-effort */ }
    };

    // The session this turn started or joined. A session left over from an
    // earlier turn is only joined while its workers are still running;
    // otherwise its clock and worker count would carry into new work.
    let turnSession: ActiveMultiAgentSession | null = null;
    const getOrCreateSession = async (goal?: string): Promise<ActiveMultiAgentSession> => {
      const existing = this.sessionsByConversation.get(ctx.conversationId);
      if (existing && (existing === turnSession || hasLiveWorkers(existing))) {
        turnSession = existing;
        return existing;
      }
      if (existing) this.sessionsByConversation.delete(ctx.conversationId);

      const runGoal = (goal || 'Multi-agent task').trim().slice(0, 500);
      const run = await this.repo.createMultiAgentRun({
        conversationId: ctx.conversationId,
        goal: runGoal,
      });
      const session: ActiveMultiAgentSession = {
        multiAgentRunId: run.id,
        conversationId: ctx.conversationId,
        userId: ctx.userId,
        startedAt: Date.now(),
        pool: new ConcurrencyPool(MULTI_AGENT_LIMITS.MAX_CONCURRENT_WORKERS),
        workers: new Map(),
        workersByName: new Map(),
      };
      this.sessionsByConversation.set(ctx.conversationId, session);
      turnSession = session;
      emit({ type: 'multi_agent_started', multiAgentRunId: run.id, goal: run.goal });
      return session;
    };

    const launchWorker = (
      session: ActiveMultiAgentSession,
      runtime: WorkerRuntime,
      providerId: string,
      modelConfigId: string,
    ) => {
      const parentAbort = () => runtime.abortController.abort();
      if (ctx.abortSignal) {
        if (ctx.abortSignal.aborted) runtime.abortController.abort();
        else ctx.abortSignal.addEventListener('abort', parentAbort, { once: true });
      }

      const task = session.pool.run(runtime.abortController.signal, async () => {
        if (Date.now() - session.startedAt > MULTI_AGENT_LIMITS.MAX_MULTI_AGENT_WALL_CLOCK_MS) {
          runtime.agent = await this.repo.updateAgent(runtime.agent.id, {
            status: 'failed',
            summary: 'Multi-agent wall-clock time budget exceeded.',
          });
          emit({
            type: 'agent_completed',
            multiAgentRunId: session.multiAgentRunId,
            agentId: runtime.agent.id,
            agentName: runtime.agent.name,
            status: 'failed',
            summary: runtime.agent.summary,
          });
          return;
        }

        runtime.agent = await this.repo.updateAgent(runtime.agent.id, { status: 'running' });
        emit({
          type: 'agent_status_changed',
          multiAgentRunId: session.multiAgentRunId,
          agentId: runtime.agent.id,
          agentName: runtime.agent.name,
          status: 'running',
        });

        const loopOptions: ScopedLoopOptions = {
          userId: ctx.userId,
          conversationId: ctx.conversationId,
          providerId,
          modelId: modelConfigId,
          abortSignal: runtime.abortController.signal,
          onStatusEvent: ctx.onStatusEvent,
          systemPromptOverride: buildMultiAgentWorkerSystemPrompt(runtime.agent.role, runtime.agent.toolScope),
          extraTools: this.createBlackboardTools({
            multiAgentRunId: session.multiAgentRunId,
            conversationId: ctx.conversationId,
            authorAgentId: runtime.agent.id,
            authorName: runtime.agent.name,
            allowWrite: runtime.agent.toolScope !== 'read',
          }),
          toolScope: runtime.agent.toolScope,
          multiAgentRunId: session.multiAgentRunId,
          agentId: runtime.agent.id,
          agentName: runtime.agent.name,
          entityLockAcquire: this.acquireEntityLocks,
          maxIterations: MULTI_AGENT_LIMITS.MAX_WORKER_ITERATIONS,
          maxToolCalls: MULTI_AGENT_LIMITS.MAX_WORKER_TOOL_CALLS,
          onTokenUsage: (inTok, outTok) => {
            runtime.agent.inputTokens += inTok;
            runtime.agent.outputTokens += outTok;
            void this.repo.addAgentTokens(runtime.agent.id, inTok, outTok).catch(() => {});
          },
        };

        const result = await this.runner.runScopedLoop(loopOptions);
        const { status, summary } = summarizeWorkerResult(result);
        runtime.agent = await this.repo.updateAgent(runtime.agent.id, { status, summary });
        emit({
          type: 'agent_completed',
          multiAgentRunId: session.multiAgentRunId,
          agentId: runtime.agent.id,
          agentName: runtime.agent.name,
          status,
          summary,
        });
      }).catch(async (err: any) => {
        const stopped = err?.name === 'AbortError' || runtime.abortController.signal.aborted;
        const status: AssistantAgentStatus = stopped ? 'stopped' : 'failed';
        const summary = stopped ? 'Stopped at user request.' : (err?.message || 'Worker failed');
        runtime.agent = await this.repo.updateAgent(runtime.agent.id, { status, summary });
        emit({
          type: 'agent_completed',
          multiAgentRunId: session.multiAgentRunId,
          agentId: runtime.agent.id,
          agentName: runtime.agent.name,
          status,
          summary,
        });
      }).finally(() => {
        ctx.abortSignal?.removeEventListener('abort', parentAbort);
      });

      runtime.promise = task;
    };

    const syncMultiAgentRunStatus = async (session: ActiveMultiAgentSession): Promise<AssistantMultiAgentRunStatus> => {
      const status = deriveRunStatus(Array.from(session.workers.values()).map((w) => w.agent));
      const completedAt = isSettledRunStatus(status) ? new Date() : null;
      await this.repo.updateMultiAgentRun(session.multiAgentRunId, { status, completedAt });
      if (completedAt) {
        emit({ type: 'multi_agent_completed', multiAgentRunId: session.multiAgentRunId, status });
        if (this.sessionsByConversation.get(ctx.conversationId) === session) {
          this.sessionsByConversation.delete(ctx.conversationId);
        }
      }
      return status;
    };

    const formatRosterPayload = async (session: ActiveMultiAgentSession) => {
      const pendingConfirmations = await this.repo.listActivePendingConfirmations(ctx.conversationId);
      const workerConfirmations = pendingConfirmations.filter((c) => c.agentId !== null);
      const blackboard = await this.repo.listBlackboardEntries(ctx.conversationId, session.multiAgentRunId);
      return {
        multiAgentRunId: session.multiAgentRunId,
        workers: Array.from(session.workers.values()).map(({ agent }) => ({
          id: agent.id,
          name: agent.name,
          role: agent.role,
          toolScope: agent.toolScope,
          status: agent.status,
          summary: agent.summary,
          inputTokens: agent.inputTokens,
          outputTokens: agent.outputTokens,
        })),
        pendingConfirmations: workerConfirmations.map((c) => ({
          id: c.id,
          agentId: c.agentId,
          agentName: c.agentName,
          toolName: c.toolName,
          summary: c.summary,
        })),
        blackboardKeys: blackboard.map((b) => ({ key: b.key, title: b.title, authorName: b.authorName })),
      };
    };

    const spawnWorkersTool: AssistantToolDefinition = {
      name: 'spawn_workers',
      title: 'Spawn Workers',
      description: 'Spawn 1 to 12 specialist worker agents in parallel to execute independent shards or role-specialized tasks. By default waits for all spawned workers to settle and returns their handoff summaries.',
      category: 'read',
      annotations: MULTI_AGENT_ANNOTATIONS,
      inputSchema: {
        goal: z.string().min(1).max(500).optional().describe('High-level goal of this multi-agent run.'),
        wait: z.boolean().optional().describe('Whether to wait for the spawned workers to finish before returning (default: true).'),
        workers: z.array(
          z.object({
            name: z.string().min(1).max(48).describe('Short unique worker name, e.g. "prompt-writer-1" or "qa-reviewer".'),
            role: z.string().min(1).max(80).describe('Role title, e.g. "Prompt Engineer", "Copywriter", "Workflow Builder", "Reviewer".'),
            brief: z.string().min(1).max(16000).describe('Self-contained task instructions, IDs, constraints, and expected output format.'),
            toolScope: z.enum(['read', 'propose', 'write']).optional().describe('Capability scope (default: "propose").'),
            providerId: z.string().optional().describe('Optional provider ID override.'),
            modelConfigId: z.string().optional().describe('Optional model config ID override.'),
          }),
        ).min(1).max(MULTI_AGENT_LIMITS.MAX_WORKERS_PER_RUN),
      },
      handler: async (_userId, rawArgs) => {
        const args = rawArgs as {
          goal?: string;
          wait?: boolean;
          workers: Array<{
            name: string;
            role: string;
            brief: string;
            toolScope?: AssistantMultiAgentToolScope;
            providerId?: string;
            modelConfigId?: string;
          }>;
        };

        const session = await getOrCreateSession(args.goal);
        if (session.workers.size + args.workers.length > MULTI_AGENT_LIMITS.MAX_WORKERS_PER_RUN) {
          return jsonResult(
            { error: `Worker limit (${MULTI_AGENT_LIMITS.MAX_WORKERS_PER_RUN}) exceeded.` },
            true,
          );
        }

        const spawned: WorkerRuntime[] = [];
        for (const spec of args.workers) {
          const baseName = spec.name.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 40) || 'worker';
          let uniqueName = baseName;
          let suffix = 2;
          while (session.workersByName.has(uniqueName)) {
            uniqueName = `${baseName}-${suffix++}`;
          }

          const providerId = spec.providerId || ctx.workerProviderId || ctx.defaultProviderId;
          const modelConfigId = spec.modelConfigId || ctx.workerModelId || ctx.defaultModelId;
          const toolScope: AssistantMultiAgentToolScope = spec.toolScope ?? 'propose';

          const agent = await this.repo.createAgent({
            multiAgentRunId: session.multiAgentRunId,
            name: uniqueName,
            role: spec.role.trim(),
            brief: spec.brief.trim(),
            providerId,
            modelConfigId,
            toolScope,
            status: 'queued',
          });

          // Seed the worker's isolated transcript with its assignment brief.
          await this.repo.appendMessage({
            conversationId: ctx.conversationId,
            agentId: agent.id,
            role: 'user',
            content: spec.brief.trim(),
          });

          const runtime: WorkerRuntime = {
            agent,
            abortController: new AbortController(),
            promise: null,
          };
          session.workers.set(agent.id, runtime);
          session.workersByName.set(agent.name, runtime);
          spawned.push(runtime);

          emit({
            type: 'agent_spawned',
            multiAgentRunId: session.multiAgentRunId,
            agentId: agent.id,
            agentName: agent.name,
            role: agent.role,
            toolScope: agent.toolScope,
            modelConfigId: agent.modelConfigId,
          });

          launchWorker(session, runtime, providerId, modelConfigId);
        }

        const shouldWait = args.wait !== false;
        if (shouldWait) {
          await Promise.allSettled(spawned.map((w) => w.promise).filter(Boolean));
          const runStatus = await syncMultiAgentRunStatus(session);
          return jsonResult({
            status: runStatus,
            ...(await formatRosterPayload(session)),
          });
        }

        return jsonResult({
          status: 'running',
          spawned: spawned.map((w) => ({ id: w.agent.id, name: w.agent.name, role: w.agent.role })),
          multiAgentRunId: session.multiAgentRunId,
        });
      },
    };

    const waitForWorkersTool: AssistantToolDefinition = {
      name: 'wait_for_workers',
      title: 'Wait for Workers',
      description: 'Wait for running workers in the current multi-agent run to finish (or pause for confirmation) and return their summaries.',
      category: 'read',
      annotations: READ_ANNOTATIONS,
      inputSchema: {
        workerNames: z.array(z.string()).optional().describe('Optional list of specific worker names to wait for. Omit to wait for all active workers.'),
      },
      handler: async (_userId, rawArgs) => {
        const session = this.sessionsByConversation.get(ctx.conversationId);
        if (!session) return jsonResult({ error: 'No active multi-agent run in this conversation.' }, true);
        const args = (rawArgs ?? {}) as { workerNames?: string[] };
        const targets = args.workerNames && args.workerNames.length > 0
          ? args.workerNames.map((n) => session.workersByName.get(n)).filter((w): w is WorkerRuntime => Boolean(w))
          : Array.from(session.workers.values());
        await Promise.allSettled(targets.map((w) => w.promise).filter(Boolean));
        const runStatus = await syncMultiAgentRunStatus(session);
        return jsonResult({
          status: runStatus,
          ...(await formatRosterPayload(session)),
        });
      },
    };

    const getMultiAgentStatusTool: AssistantToolDefinition = {
      name: 'get_multi_agent_status',
      title: 'Get Multi-Agent Status',
      description: 'Inspect the current agent roster, worker statuses, token usage, blackboard keys, and pending confirmations.',
      category: 'read',
      annotations: READ_ANNOTATIONS,
      inputSchema: {},
      handler: async () => {
        const session = this.sessionsByConversation.get(ctx.conversationId);
        if (session) {
          return jsonResult(await formatRosterPayload(session));
        }
        const runs = await this.repo.listMultiAgentRuns(ctx.conversationId, 1);
        const latest = runs[0];
        if (!latest) return jsonResult({ multiAgentRunId: null, workers: [], pendingConfirmations: [], blackboardKeys: [] });
        return jsonResult({
          multiAgentRunId: latest.id,
          status: latest.status,
          workers: latest.agents.map((a) => ({
            id: a.id,
            name: a.name,
            role: a.role,
            toolScope: a.toolScope,
            status: a.status,
            summary: a.summary,
            inputTokens: a.inputTokens,
            outputTokens: a.outputTokens,
          })),
          blackboardKeys: latest.blackboardEntries.map((b) => ({
            key: b.key,
            title: b.title,
            authorName: b.authorName,
          })),
        });
      },
    };

    const messageWorkerTool: AssistantToolDefinition = {
      name: 'message_worker',
      title: 'Message Worker',
      description: 'Send follow-up instructions to an existing worker in the current multi-agent run and resume it.',
      category: 'read',
      annotations: MULTI_AGENT_ANNOTATIONS,
      inputSchema: {
        workerName: z.string().min(1).describe('Name of the worker to message.'),
        message: z.string().min(1).max(16000).describe('Follow-up instruction for the worker.'),
        wait: z.boolean().optional().describe('Whether to wait for the worker to finish (default: true).'),
      },
      handler: async (_userId, rawArgs) => {
        const args = rawArgs as { workerName: string; message: string; wait?: boolean };
        const session = this.sessionsByConversation.get(ctx.conversationId);
        if (!session) return jsonResult({ error: 'No active multi-agent run in this conversation.' }, true);
        const runtime = session.workersByName.get(args.workerName);
        if (!runtime) return jsonResult({ error: `Worker '${args.workerName}' not found.` }, true);
        if (runtime.agent.status === 'running' || runtime.agent.status === 'queued') {
          return jsonResult({ error: `Worker '${args.workerName}' is still running.` }, true);
        }

        await this.repo.appendMessage({
          conversationId: ctx.conversationId,
          agentId: runtime.agent.id,
          role: 'user',
          content: args.message.trim(),
        });

        runtime.abortController = new AbortController();
        const providerId = runtime.agent.providerId || ctx.workerProviderId || ctx.defaultProviderId;
        const modelConfigId = runtime.agent.modelConfigId || ctx.workerModelId || ctx.defaultModelId;
        launchWorker(session, runtime, providerId, modelConfigId);

        if (args.wait !== false && runtime.promise) {
          await runtime.promise;
          const runStatus = await syncMultiAgentRunStatus(session);
          return jsonResult({
            status: runStatus,
            worker: {
              id: runtime.agent.id,
              name: runtime.agent.name,
              status: runtime.agent.status,
              summary: runtime.agent.summary,
            },
          });
        }
        return jsonResult({ sent: true, workerName: runtime.agent.name, status: 'running' });
      },
    };

    const stopWorkerTool: AssistantToolDefinition = {
      name: 'stop_worker',
      title: 'Stop Worker',
      description: 'Cancel a specific running worker in the current multi-agent run.',
      category: 'read',
      annotations: MULTI_AGENT_ANNOTATIONS,
      inputSchema: {
        workerName: z.string().min(1).describe('Name of the worker to stop.'),
      },
      handler: async (_userId, rawArgs) => {
        const args = rawArgs as { workerName: string };
        const session = this.sessionsByConversation.get(ctx.conversationId);
        const runtime = session?.workersByName.get(args.workerName);
        if (!runtime) return jsonResult({ error: `Worker '${args.workerName}' not found.` }, true);
        runtime.abortController.abort();
        return jsonResult({ stopping: true, workerName: runtime.agent.name });
      },
    };

    // Blackboard tools for the Coordinator (attach to active session or latest multi-agent run).
    const coordBlackboardTools: AssistantToolDefinition[] = [
      {
        name: 'read_blackboard',
        title: 'Read Blackboard',
        description: 'Read shared draft entries and artifacts from the shared blackboard.',
        category: 'read',
        annotations: READ_ANNOTATIONS,
        inputSchema: {
          key: z.string().optional().describe('Optional exact entry key to fetch.'),
        },
        handler: async (_userId, rawArgs) => {
          const args = (rawArgs ?? {}) as { key?: string };
          const session = this.sessionsByConversation.get(ctx.conversationId);
          const entries = await this.repo.listBlackboardEntries(ctx.conversationId, session?.multiAgentRunId);
          const filtered = args.key ? entries.filter((e) => e.key === args.key) : entries;
          return jsonResult({
            count: filtered.length,
            entries: filtered.map((e) => ({
              id: e.id,
              multiAgentRunId: e.multiAgentRunId,
              key: e.key,
              title: e.title,
              content: e.content,
              dataJson: e.dataJson,
              authorName: e.authorName,
              updatedAt: e.updatedAt,
            })),
          });
        },
      },
      {
        name: 'write_blackboard',
        title: 'Write Blackboard',
        description: 'Save or update a shared draft or structured artifact on the shared blackboard.',
        category: 'read',
        annotations: MULTI_AGENT_ANNOTATIONS,
        inputSchema: {
          key: z.string().min(1).max(120),
          title: z.string().max(200).optional(),
          content: z.string().min(1).max(40000),
          dataJson: z.unknown().optional(),
        },
        handler: async (_userId, rawArgs) => {
          const args = rawArgs as { key: string; title?: string; content: string; dataJson?: unknown };
          const session = await getOrCreateSession('Shared blackboard');
          const entry = await this.repo.upsertBlackboardEntry({
            multiAgentRunId: session.multiAgentRunId,
            conversationId: ctx.conversationId,
            key: args.key.trim(),
            title: args.title?.trim() || null,
            content: args.content,
            dataJson: args.dataJson,
            authorAgentId: null,
            authorName: 'Coordinator',
          });
          return jsonResult({ saved: true, key: entry.key, id: entry.id });
        },
      },
    ];

    return [
      spawnWorkersTool,
      waitForWorkersTool,
      getMultiAgentStatusTool,
      messageWorkerTool,
      stopWorkerTool,
      ...coordBlackboardTools,
    ];
  }

  /** Stop a specific worker by agentId (invoked from the Agent Side Panel UI). */
  stopWorkerById(conversationId: string, agentId: string): boolean {
    const session = this.sessionsByConversation.get(conversationId);
    const runtime = session?.workers.get(agentId);
    const resumed = this.resumedWorkerAborts.get(agentId);
    if (!runtime && !resumed) return false;
    runtime?.abortController.abort();
    resumed?.abort();
    return true;
  }

  /** Stop and forget a conversation's workers — used when it is deleted. */
  discardConversation(conversationId: string): void {
    const session = this.sessionsByConversation.get(conversationId);
    if (!session) return;
    for (const runtime of session.workers.values()) {
      runtime.abortController.abort();
      this.resumedWorkerAborts.get(runtime.agent.id)?.abort();
    }
    this.sessionsByConversation.delete(conversationId);
  }

  /**
   * Resolve one or more pending confirmations (the Coordinator's or workers'),
   * resuming each paused worker under per-entity write locks and updating its
   * multi-agent run. Runs as a turn of the conversation, so `abortSignal` is
   * the turn's Stop and `onStatusEvent` feeds its live frames.
   */
  async resolveConfirmations(input: {
    userId: string;
    conversationId: string;
    confirmationIds: string[];
    decision: 'confirm' | 'confirm_tool' | 'cancel';
    multiAgentMode?: boolean;
    webSearch?: boolean;
    workerProviderId?: string | null;
    workerModelId?: string | null;
    abortSignal?: AbortSignal;
    onStatusEvent?: (event: AssistantStatusEvent) => void;
  }): Promise<{
    resolved: Array<{ confirmationId: string; agentId: string | null; status: string; summary?: string }>;
  }> {
    const conversation = await this.repo.getConversation(input.userId, input.conversationId);
    if (!conversation) throw new Error('Conversation not found');

    const emit = (event: AssistantStatusEvent) => {
      try { input.onStatusEvent?.(event); } catch { /* best-effort */ }
    };

    const resolved: Array<{ confirmationId: string; agentId: string | null; status: string; summary?: string }> = [];

    // Load all requested confirmations and validate ownership. The runner
    // claims each one atomically, so a confirmation decided elsewhere in the
    // meantime is skipped there rather than run twice.
    const confirmations: AssistantPendingConfirmationRecord[] = [];
    for (const id of input.confirmationIds) {
      const conf = await this.repo.getPendingConfirmation(id);
      if (conf && conf.conversationId === input.conversationId && conf.status === 'pending') {
        confirmations.push(conf);
      }
    }

    // Run worker confirmations concurrently (entity locks serialize overlapping writes).
    await Promise.all(confirmations.map(async (conf) => {
      if (!conf.agentId) {
        // Coordinator confirmation — delegate to standard runner path.
        const result = await this.runner.resumeAfterConfirmation({
          userId: input.userId,
          conversationId: input.conversationId,
          confirmationId: conf.id,
          decision: input.decision,
          multiAgentMode: input.multiAgentMode,
          webSearch: input.webSearch,
          workerProviderId: input.workerProviderId,
          workerModelId: input.workerModelId,
          abortSignal: input.abortSignal,
          onStatusEvent: input.onStatusEvent,
        });
        resolved.push({
          confirmationId: conf.id,
          agentId: null,
          status: result.kind,
        });
        return;
      }

      const agent = await this.repo.getAgent(conf.agentId);
      if (!agent) return;

      const providerId = agent.providerId || conversation.providerId;
      const modelId = agent.modelConfigId || conversation.modelConfigId;
      if (!providerId || !modelId) return;

      // Stoppable on its own (agent panel) and with the whole turn (Stop).
      const abortController = new AbortController();
      const onTurnAbort = () => abortController.abort();
      if (input.abortSignal?.aborted) abortController.abort();
      else input.abortSignal?.addEventListener('abort', onTurnAbort, { once: true });
      this.resumedWorkerAborts.get(agent.id)?.abort();
      this.resumedWorkerAborts.set(agent.id, abortController);

      // Keep the Coordinator's roster in step while the worker runs again, so
      // `message_worker` will not start a second loop on the same transcript.
      const session = this.sessionsByConversation.get(input.conversationId);
      const runtime = session?.multiAgentRunId === agent.multiAgentRunId
        ? session.workers.get(agent.id)
        : undefined;

      const resume = async (): Promise<void> => {
        const running = await this.repo.updateAgent(agent.id, { status: 'running' });
        if (runtime) runtime.agent = running;
        emit({
          type: 'agent_status_changed',
          multiAgentRunId: agent.multiAgentRunId,
          agentId: agent.id,
          agentName: agent.name,
          status: 'running',
        });

        const loopOptions: ScopedLoopOptions = {
          userId: input.userId,
          conversationId: input.conversationId,
          providerId,
          modelId,
          abortSignal: abortController.signal,
          onStatusEvent: input.onStatusEvent,
          systemPromptOverride: buildMultiAgentWorkerSystemPrompt(agent.role, agent.toolScope),
          extraTools: this.createBlackboardTools({
            multiAgentRunId: agent.multiAgentRunId,
            conversationId: input.conversationId,
            authorAgentId: agent.id,
            authorName: agent.name,
            allowWrite: agent.toolScope !== 'read',
          }),
          toolScope: agent.toolScope,
          multiAgentRunId: agent.multiAgentRunId,
          agentId: agent.id,
          agentName: agent.name,
          entityLockAcquire: this.acquireEntityLocks,
          maxIterations: MULTI_AGENT_LIMITS.MAX_WORKER_ITERATIONS,
          maxToolCalls: MULTI_AGENT_LIMITS.MAX_WORKER_TOOL_CALLS,
          onTokenUsage: (inTok, outTok) => {
            void this.repo.addAgentTokens(agent.id, inTok, outTok).catch(() => {});
          },
        };

        let status: AssistantAgentStatus;
        let summary: string;
        try {
          const result = await this.runner.resumeWorkerConfirmation({
            userId: input.userId,
            conversationId: input.conversationId,
            confirmation: conf,
            decision: input.decision,
            loopOptions,
          });
          ({ status, summary } = summarizeWorkerResult(result));
        } catch (err: any) {
          const stopped = err?.name === 'AbortError' || abortController.signal.aborted;
          status = stopped ? 'stopped' : 'failed';
          summary = stopped ? 'Stopped at user request.' : (err?.message || 'Worker failed');
        }
        const settled = await this.repo.updateAgent(agent.id, { status, summary });
        if (runtime) runtime.agent = settled;
        emit({
          type: 'agent_completed',
          multiAgentRunId: agent.multiAgentRunId,
          agentId: agent.id,
          agentName: agent.name,
          status,
          summary,
        });

        // Refresh parent multi-agent run status.
        const run = await this.repo.getMultiAgentRun(agent.multiAgentRunId);
        if (run) {
          const nextStatus = deriveRunStatus(run.agents);
          const done = isSettledRunStatus(nextStatus);
          await this.repo.updateMultiAgentRun(run.id, {
            status: nextStatus,
            completedAt: done ? new Date() : null,
          });
          if (done) {
            emit({ type: 'multi_agent_completed', multiAgentRunId: run.id, status: nextStatus });
            if (session && this.sessionsByConversation.get(input.conversationId) === session
              && session.multiAgentRunId === run.id && !hasLiveWorkers(session)) {
              this.sessionsByConversation.delete(input.conversationId);
            }
          }
        }

        resolved.push({
          confirmationId: conf.id,
          agentId: agent.id,
          status,
          summary,
        });
      };

      const task = resume().finally(() => {
        input.abortSignal?.removeEventListener('abort', onTurnAbort);
        if (this.resumedWorkerAborts.get(agent.id) === abortController) {
          this.resumedWorkerAborts.delete(agent.id);
        }
      });
      if (runtime) {
        runtime.abortController = abortController;
        runtime.promise = task.catch(() => {});
      }
      await task;
    }));

    return { resolved };
  }
}
