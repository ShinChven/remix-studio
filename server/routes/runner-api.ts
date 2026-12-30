import crypto from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { PrismaClient, Runner } from '@prisma/client';
import { hasAnyScope, resolveBearer } from '../auth/bearer';
import { RUNNER_SCOPE } from '../auth/scopes';
import {
  claimRequestSchema,
  completeRequestSchema,
  eventsRequestSchema,
  failRequestSchema,
  heartbeatRequestSchema,
  RunnerApiError,
  sessionRequestSchema,
  type RunnerTaskRequest,
  type TaskInput,
} from '../runners/protocol';
import type { RunnerService } from '../runners/runner-service';
import { taskFileKey } from '../runners/task-files';
import { detectMediaType } from '../services/media-ingest';
import type { S3Storage } from '../storage/s3-storage';

const INPUT_LINK_SECONDS = 600;
const MAX_LOG_LINES = 500;
/** How long before its access ends a runner starts to say so. */
const EXPIRY_NOTICE_MS = 3 * 24 * 60 * 60 * 1000;
const MAX_JSON_BYTES = 4 * 1024 * 1024;
const MAX_OUTPUT_BYTES = { image: 200 * 1024 * 1024, video: 2 * 1024 * 1024 * 1024 };
const OUTPUT_TYPES = { image: ['image/png', 'image/jpeg', 'image/webp'], video: ['video/mp4'] };

type Variables = { runner: Runner };
type RunnerContext = Context<{ Variables: Variables }>;

export interface RunnerApiDeps {
  prisma: PrismaClient;
  storage: S3Storage;
  service: RunnerService;
}

/** The API runners work through. The runner and its owner always come from the credential, never from the request. */
export function createRunnerApiRouter({ prisma, storage, service }: RunnerApiDeps) {
  const { queue, jobs, settings } = service;
  const router = new Hono<{ Variables: Variables }>();
  const api = new Hono<{ Variables: Variables }>();

  api.onError((error, c) => {
    if (error instanceof RunnerApiError) return c.json({ error: error.code, message: error.message }, error.status);
    if (error instanceof z.ZodError) {
      const [issue] = error.issues;
      return c.json({ error: 'invalid_request', message: `${issue.path.join('.') || 'body'}: ${issue.message}` }, 400);
    }
    console.error(`[${c.req.method} ${c.req.path}]`, error);
    return c.json({ error: 'server_error', message: 'Something went wrong on the server.' }, 500);
  });

  api.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    const principal = await resolveBearer(prisma, c.req.header('authorization'));
    if (!principal?.clientId) throw new RunnerApiError(401, 'invalid_token', 'The access token is missing, expired or revoked.');
    if (!hasAnyScope(principal, [RUNNER_SCOPE])) throw new RunnerApiError(403, 'insufficient_scope', 'This token is not for a runner.');
    const runner = await prisma.runner.findFirst({ where: { clientId: principal.clientId, userId: principal.userId } });
    if (!runner) throw new RunnerApiError(401, 'invalid_token', 'This runner was removed.');
    if (runner.disabled) throw new RunnerApiError(403, 'runner_disabled', 'This runner was disabled by the administrator.');
    c.set('runner', runner);
    await next();
  });

  api.post('/sessions', async (c) => {
    const runner = c.get('runner');
    const request = sessionRequestSchema.parse(await readJson(c));
    const { sessionId, modelsChanged } = await queue.openSession(runner.id, request);
    if (modelsChanged) await service.refreshProviderModels(runner.userId, runner.providerId);
    return c.json({ sessionId, timings: await timings(), ...await runnerNotice(runner.id) });
  });

  api.post('/sessions/:id/heartbeat', async (c) => {
    const { tasks } = heartbeatRequestSchema.parse(await readJson(c));
    const runner = c.get('runner');
    const cancelled = await queue.heartbeat(runner.id, c.req.param('id'), tasks);
    return c.json({ timings: await timings(), cancelled, ...await runnerNotice(runner.id) });
  });

  api.delete('/sessions/:id', async (c) => {
    await queue.closeSession(c.get('runner').id, c.req.param('id'));
    return c.body(null, 204);
  });

  api.post('/tasks/claim', async (c) => {
    const { sessionId } = claimRequestSchema.parse(await readJson(c));
    const task = await queue.claim(c.get('runner'), sessionId, c.req.raw.signal);
    if (!task) return c.body(null, 204);
    const { model, version } = service.modelOf(task.modelKey);
    const request = task.request as unknown as RunnerTaskRequest;
    return c.json({
      id: task.id, attempt: task.attempt, model, version, prompt: request.prompt, options: request.options,
      inputs: request.inputs.map(({ storageKey: _storageKey, ...input }): TaskInput => input),
      output: request.output,
    });
  });

  api.get('/tasks/:id/inputs/:n', async (c) => {
    const task = await queue.held(c.get('runner').id, { id: c.req.param('id'), attempt: attemptOf(c) });
    const input = (task.request as unknown as RunnerTaskRequest).inputs[Number(c.req.param('n'))];
    if (!input) throw new RunnerApiError(404, 'input_not_found', 'This task has no such input file.');
    // A runner that cannot reach the storage server asks for the file itself.
    if (c.req.query('direct') !== '1') {
      return c.json({
        url: await storage.getPresignedUrl(input.storageKey, INPUT_LINK_SECONDS),
        expiresAt: new Date(Date.now() + INPUT_LINK_SECONDS * 1000).toISOString(),
      });
    }
    const stream = await storage.readStream(input.storageKey, { signal: c.req.raw.signal });
    return new Response(Readable.toWeb(stream) as ReadableStream, { headers: { 'Content-Type': input.mimeType, 'Content-Length': String(input.bytes) } });
  });

  api.post('/tasks/:id/events', async (c) => {
    const { attempt, events } = eventsRequestSchema.parse(await readJson(c));
    const task = await queue.held(c.get('runner').id, { id: c.req.param('id'), attempt });

    const logs = events.filter((event) => event.kind === 'log');
    if (logs.length > 0) {
      const stored = await prisma.runnerTaskLog.count({ where: { taskId: task.id } });
      await prisma.runnerTaskLog.createMany({
        data: logs.slice(0, Math.max(0, MAX_LOG_LINES - stored))
          .map(({ seq, level, message, time }) => ({ taskId: task.id, attempt, seq, level, message, time: new Date(time) })),
        skipDuplicates: true,
      });
    }
    const latest = events.filter((event) => event.kind === 'progress').sort((a, b) => a.seq - b.seq).at(-1);
    if (latest && latest.seq > ((task.progress as { seq?: number } | null)?.seq ?? 0)) {
      const progress = { seq: latest.seq, stage: latest.stage, step: latest.step, total: latest.total };
      await queue.saveProgress(task.id, attempt, progress);
      jobs.progressed(task, progress);
    }
    return c.body(null, 204);
  });

  api.put('/tasks/:id/outputs/:n', async (c) => {
    const attempt = attemptOf(c);
    const runner = c.get('runner');
    const task = await queue.held(runner.id, { id: c.req.param('id'), attempt });
    if (c.req.param('n') !== '0') throw new RunnerApiError(404, 'output_not_found', 'This task makes one file.');
    const kind = (task.request as unknown as RunnerTaskRequest).output.type;
    const sha256 = c.req.header('x-content-sha256') ?? '';
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new RunnerApiError(400, 'invalid_request', 'X-Content-SHA256 must be the file\'s SHA-256.');
    if (Number(c.req.header('content-length') ?? 0) > MAX_OUTPUT_BYTES[kind]) throw new RunnerApiError(413, 'output_too_large', 'The file is too large.');
    if (!c.req.raw.body) throw new RunnerApiError(400, 'invalid_request', 'Send the file as the request body.');

    const key = taskFileKey(task.userId, task.id, `output-${attempt}-${crypto.randomUUID()}`);
    const check = new UploadCheck(MAX_OUTPUT_BYTES[kind]);
    const source = Readable.fromWeb(c.req.raw.body as any);
    source.on('error', (error) => check.destroy(error));
    try {
      await storage.uploadStream(key, source.pipe(check), 'application/octet-stream', undefined, c.req.raw.signal);
      const detected = detectMediaType(check.head);
      if (!detected || !OUTPUT_TYPES[kind].includes(detected.mimeType)) throw new RunnerApiError(422, 'wrong_file_type', `The file is not ${kind === 'image' ? 'an image' : 'a video'} this server accepts.`);
      if (check.hash.digest('hex') !== sha256) throw new RunnerApiError(422, 'hash_mismatch', 'The file does not match its SHA-256.');
      const { count } = await prisma.runnerTask.updateMany({
        where: { id: task.id, runnerId: runner.id, attempt, state: 'running' },
        data: { outputKey: key, outputMimeType: detected.mimeType },
      });
      if (count === 0) throw new RunnerApiError(410, 'task_not_found', 'Task not found, or no longer held by this runner.');
    } catch (error) {
      source.destroy();
      await storage.delete(key).catch(() => {});
      throw check.tooLarge ? new RunnerApiError(413, 'output_too_large', 'The file is too large.') : error;
    }
    if (task.outputKey) await storage.delete(task.outputKey).catch(() => {});
    return c.body(null, 204);
  });

  api.post('/tasks/:id/complete', async (c) => {
    await queue.complete(c.get('runner').id, c.req.param('id'), completeRequestSchema.parse(await readJson(c)));
    service.runnerChanged(c.get('runner').userId);
    return c.body(null, 204);
  });

  api.post('/tasks/:id/fail', async (c) => {
    await queue.fail(c.get('runner').id, c.req.param('id'), failRequestSchema.parse(await readJson(c)));
    return c.body(null, 204);
  });

  async function timings() {
    const { heartbeatSeconds, leaseSeconds, claimWaitSeconds } = await settings.get();
    return { heartbeatSeconds, leaseSeconds, claimWaitSeconds };
  }

  /** Why the runner gets no work, or soon will not, so it can say so in its terminal. */
  async function runnerNotice(runnerId: string) {
    const runner = await prisma.runner.findUnique({ where: { id: runnerId }, select: { pauseReason: true, updateNeeded: true, client: { select: { clientSecretExpiresAt: true } } } });
    if (runner?.updateNeeded) return { notice: `Update needed: this server accepts version ${(await settings.get()).minRunnerVersion} or newer.` };
    if (runner?.pauseReason) return { notice: runner.pauseReason === 'failures' ? 'Paused after failing several jobs. Resume it in Connected apps.' : 'Paused in Connected apps.' };
    const expiresAt = runner?.client.clientSecretExpiresAt;
    if (expiresAt && expiresAt.getTime() - Date.now() < EXPIRY_NOTICE_MS) {
      return { notice: `This runner's access ends on ${expiresAt.toISOString().slice(0, 10)}. To renew it, run: remix-runner register` };
    }
    return {};
  }

  router.route('/api/runner/v1', api);
  return router;
}

function attemptOf(c: RunnerContext): number {
  return z.coerce.number().int().min(1).parse(c.req.query('attempt'));
}

async function readJson(c: RunnerContext): Promise<unknown> {
  if (Number(c.req.header('content-length') ?? 0) > MAX_JSON_BYTES) throw new RunnerApiError(413, 'request_too_large', 'The request is too large.');
  try {
    return await c.req.json();
  } catch {
    throw new RunnerApiError(400, 'invalid_request', 'The body must be JSON.');
  }
}

/** Hashes a file while it streams to storage, keeps its first bytes, and stops it at the size limit. */
class UploadCheck extends Transform {
  readonly hash = crypto.createHash('sha256');
  head = Buffer.alloc(0);
  tooLarge = false;
  private bytes = 0;

  constructor(private limit: number) {
    super();
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null, data?: Buffer) => void) {
    this.bytes += chunk.length;
    if (this.bytes > this.limit) {
      this.tooLarge = true;
      done(new Error('The file is too large.'));
      return;
    }
    if (this.head.length < 4096) this.head = Buffer.concat([this.head, chunk.subarray(0, 4096 - this.head.length)]);
    this.hash.update(chunk);
    done(null, chunk);
  }
}
