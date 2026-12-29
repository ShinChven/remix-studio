// Remix Runner on the server: sign-in, the queue, load balancing, recovery and
// the album, with fake runners that use the real API.
import crypto from 'node:crypto';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { FakeRunner, IMAGE_MODEL, VIDEO_MODEL, modelKey, sha256 } from '../support/fake-runner';
import { MOCK_PNG_BASE64 } from '../support/mock-provider.mjs';
import { createTestApp, uid, type TestApp, type TestClient, type TestUser } from '../support/test-app';

const PNG = Buffer.from(MOCK_PNG_BASE64, 'base64');
const OTHER_VERSION = { ...IMAGE_MODEL, version: 'bf16', name: 'MiniMax H3 Image (BF16)' };

let ctx: TestApp;

beforeAll(async () => {
  ctx = await createTestApp();
});
afterAll(async () => {
  await ctx?.close();
});

/** A user of their own for each test, so queues never mix. */
async function newUser() {
  const user = await ctx.createUser();
  return { user, api: ctx.client(user) };
}

async function providerOf(user: TestUser): Promise<string> {
  return (await ctx.prisma.provider.findFirstOrThrow({ where: { userId: user.id, type: 'RemixRunner' } })).id;
}

async function startJobs(user: TestUser, api: TestClient, count = 1, options: { model?: string; workflow?: unknown[]; settings?: object; type?: string } = {}) {
  const projectId = uid('project');
  expect((await api.post('/api/projects', { id: projectId, name: 'Runner project', type: options.type ?? 'image' })).status).toBe(201);
  const updated = await api.put(`/api/projects/${projectId}`, {
    providerId: await providerOf(user),
    modelConfigId: options.model ?? modelKey(IMAGE_MODEL),
    workflow: [{ id: uid('wf'), type: 'text', value: 'a paper boat' }, ...(options.workflow ?? [])],
    ...options.settings,
  });
  expect(updated.status, updated.text).toBe(200);
  const drafted = await api.post(`/api/projects/${projectId}/jobs/generate`, { count, seed: 1 });
  expect(drafted.body).toMatchObject({ success: true });
  expect((await api.post(`/api/projects/${projectId}/jobs/start`, { mode: 'allDrafts' })).status).toBe(202);
  // Jobs join the queue in the background.
  await waitFor(() => ctx.prisma.job.count({ where: { projectId, status: 'pending', taskId: null } }), (left) => left === 0);
  return projectId;
}

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`Timed out; last value: ${JSON.stringify(value).slice(0, 500)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const jobsOf = (projectId: string) => ctx.prisma.job.findMany({ where: { projectId }, orderBy: { createdAt: 'asc' } });
const albumOf = (projectId: string) => ctx.prisma.albumItem.findMany({ where: { projectId } });
const albumWith = (projectId: string, count: number) => waitFor(() => albumOf(projectId), (items) => items.length === count);
const taskRow = (id: string) => ctx.prisma.runnerTask.findUniqueOrThrow({ where: { id } });
const runnerRow = (id: string) => ctx.prisma.runner.findUniqueOrThrow({ where: { id } });
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
const loseLease = (taskId: string) => ctx.prisma.runnerTask.update({ where: { id: taskId }, data: { leaseExpiresAt: minutesAgo(1) } });
const loseContact = (runnerId: string) => ctx.prisma.runner.update({ where: { id: runnerId }, data: { lastSeenAt: minutesAgo(5) } });

describe('a job on a runner', () => {
  test('reaches the album with its prompt, runner and seed, and is saved once', async () => {
    const { user, api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'studio-mac');
    const projectId = await startJobs(user, api);
    const task = (await runner.claim())!;
    expect(task).toMatchObject({ model: 'minimax-h3-image', version: 'int8', attempt: 1, inputs: [], output: { type: 'image' } });
    expect(task.prompt).toContain('a paper boat');
    expect((await jobsOf(projectId))[0].status).toBe('processing');

    const events = [
      { seq: 1, kind: 'log', level: 'info', message: 'Loading', time: new Date().toISOString() },
      { seq: 2, kind: 'progress', stage: 'denoise', step: 3, total: 6, time: new Date().toISOString() },
    ];
    for (let sent = 0; sent < 2; sent++) {
      expect((await runner.call('POST', `/tasks/${task.id}/events`, { attempt: 1, events })).status).toBe(204);
    }
    const jobId = (await jobsOf(projectId))[0].id;
    expect((await api.get(`/api/runners/jobs/${jobId}/logs`)).body.logs).toHaveLength(1);
    expect((await api.get(`/api/runners/jobs?projectId=${projectId}`)).body.jobs).toEqual([
      { jobId, state: 'running', runnerName: 'studio-mac', stage: 'denoise', step: 3, total: 6 },
    ]);
    expect((await api.get('/api/runners')).body.runners[0]).toMatchObject({ state: 'busy', online: true, currentJobs: [{ jobId, projectName: 'Runner project' }] });

    await runner.finish(task, PNG);
    expect((await runner.complete(task)).status).toBe(204);
    const [item] = await albumWith(projectId, 1);
    expect(item.prompt).toContain('a paper boat');
    expect(item.runner).toEqual({ name: 'studio-mac', seed: 7 });
    expect((await sharp(await ctx.storage.read(item.imageUrl!)).metadata()).width).toBe(64);
    await waitFor(() => taskRow(task.id), (row) => row.savedAt !== null && row.outputKey === null);
    expect((await runner.heartbeat([task])).body.cancelled).toEqual([]);
  });

  test('gives the runner the reference images, converting formats it cannot read', async () => {
    const { user, api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'studio-mac');
    const png = await sharp({ create: { width: 90, height: 60, channels: 3, background: '#2563eb' } }).png().toBuffer();
    const avif = await sharp(png).avif().toBuffer();
    const keys = [`${user.id}/${uid('ref')}.png`, `${user.id}/${uid('ref')}.avif`];
    await ctx.storage.save(keys[0], png, 'image/png');
    await ctx.storage.save(keys[1], avif, 'image/avif');
    const projectId = await startJobs(user, api, 1, { workflow: keys.map((value) => ({ id: uid('wf'), type: 'image', value })) });
    const [job] = await jobsOf(projectId);
    expect(job.error).toBeNull();

    const task = (await runner.claim())!;
    expect(task.inputs).toHaveLength(2);
    expect(task.inputs[0]).toEqual({ index: 0, type: 'image', role: 'reference', mimeType: 'image/png', bytes: png.length, sha256: sha256(png) });
    expect(task.inputs[1].mimeType).toBe('image/png');
    expect(JSON.stringify(task)).not.toContain(user.id);

    const link = await runner.call('GET', `/tasks/${task.id}/inputs/0?attempt=1`);
    expect(link.status).toBe(200);
    expect(Buffer.from(await (await fetch(link.body.url)).arrayBuffer()).equals(png)).toBe(true);
    const direct = await ctx.app.request(`/api/runner/v1/tasks/${task.id}/inputs/1?attempt=1&direct=1`, { headers: { Authorization: `Bearer ${runner.token}` } });
    const converted = Buffer.from(await direct.arrayBuffer());
    expect(sha256(converted)).toBe(task.inputs[1].sha256);
    expect((await sharp(converted).metadata()).width).toBe(90);
    expect((await runner.call('GET', `/tasks/${task.id}/inputs/2?attempt=1`)).status).toBe(404);

    await runner.finish(task, PNG);
    await albumWith(projectId, 1);
    // The same image again: its hash is known, so the stored file is not read.
    expect(await ctx.prisma.mediaFingerprint.count({ where: { key: keys[0] } })).toBe(1);
  });

  test('works the same for a video model with image, video and audio inputs', async () => {
    const { user, api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'video-box', [VIDEO_MODEL]);
    const { mp4, m4a } = await makeClips();
    const files = { png: PNG, mp4, m4a };
    const keys = Object.fromEntries(Object.keys(files).map((extension) => [extension, `${user.id}/${uid('ref')}.${extension}`]));
    for (const [extension, bytes] of Object.entries(files)) await ctx.storage.save(keys[extension], bytes, 'application/octet-stream');
    const projectId = await startJobs(user, api, 1, {
      type: 'video',
      model: modelKey(VIDEO_MODEL),
      workflow: [
        { id: uid('wf'), type: 'image', value: keys.png },
        { id: uid('wf'), type: 'video', value: keys.mp4 },
        { id: uid('wf'), type: 'audio', value: keys.m4a },
      ],
      settings: { duration: 2, resolution: '720p' },
    });
    expect((await jobsOf(projectId))[0].error).toBeNull();
    const task = (await runner.claim())!;
    expect(task.output).toEqual({ type: 'video' });
    expect(task.options).toMatchObject({ resolution: '720p', duration: 2 });
    expect(task.inputs.map((input) => input.type)).toEqual(['image', 'video', 'audio']);
    expect(task.inputs[1].durationSeconds).toBeCloseTo(1, 0);

    expect((await runner.upload(task, PNG)).body.error).toBe('wrong_file_type');
    await runner.finish(task, mp4);
    const [item] = await albumWith(projectId, 1);
    expect(item.runner).toMatchObject({ name: 'video-box' });
  });

  test('records the real size of an image, and reads it for older ones', async () => {
    const { user, api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'studio-mac');
    const projectId = await startJobs(user, api);
    const wide = await sharp({ create: { width: 96, height: 54, channels: 3, background: '#336699' } }).png().toBuffer();
    await runner.finish((await runner.claim())!, wide);
    const [item] = await albumWith(projectId, 1);
    expect(item).toMatchObject({ width: 96, height: 54 });

    await ctx.prisma.albumItem.update({ where: { id: item.id }, data: { width: null, height: null } });
    const read = await api.get(`/api/projects/${projectId}/album/${item.id}/dimensions`);
    expect(read.body).toEqual({ width: 96, height: 54 });
    expect(await ctx.prisma.albumItem.findUnique({ where: { id: item.id } })).toMatchObject({ width: 96, height: 54 });
    const { api: stranger } = await newUser();
    expect((await stranger.get(`/api/projects/${projectId}/album/${item.id}/dimensions`)).status).toBe(404);
  });

  test('an image keeps its runner, seed and size through the recycle bin', async () => {
    const { user, api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'studio-mac');
    const projectId = await startJobs(user, api);
    await runner.finish((await runner.claim())!, PNG);
    const [before] = await albumWith(projectId, 1);
    const kept = { runner: before.runner, width: before.width, height: before.height };
    expect(before.runner).toBeTruthy();
    const trashed = await api.post(`/api/projects/${projectId}/album/${before.id}/trash`, {});
    expect(trashed.status, trashed.text).toBeLessThan(300);
    const restored = await api.post(`/api/trash/${before.id}/restore`, {});
    expect(restored.status, restored.text).toBeLessThan(300);
    expect(await ctx.prisma.albumItem.findUnique({ where: { id: before.id } })).toMatchObject(kept);
  });

  test('refuses a damaged upload and completing without a file', async () => {
    const { user, api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'studio-mac');
    await startJobs(user, api);
    const task = (await runner.claim())!;
    expect((await runner.complete(task)).body.error).toBe('output_missing');
    expect((await runner.upload(task, PNG, 'a'.repeat(64))).body.error).toBe('hash_mismatch');
    expect((await runner.upload(task, Buffer.from('not an image'))).body.error).toBe('wrong_file_type');
  });

  test('Retry saves a finished image again instead of rendering it again', async () => {
    const { user, api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'studio-mac');
    const projectId = await startJobs(user, api);
    const task = (await runner.claim())!;
    await runner.upload(task, PNG);
    // Storage loses the file for a moment, so saving fails.
    const { outputKey } = await taskRow(task.id);
    await ctx.storage.delete(outputKey!);
    await runner.complete(task);
    const [failed] = await waitFor(() => jobsOf(projectId), ([job]) => job.status === 'failed');
    expect(failed.taskId).toBe(task.id);
    await ctx.storage.save(outputKey!, PNG, 'image/png');
    expect((await api.post(`/api/projects/${projectId}/jobs/start`, { mode: 'selected', jobIds: [failed.id] })).status).toBeLessThan(300);
    await albumWith(projectId, 1);
    expect(await ctx.prisma.runnerTask.count({ where: { projectId } })).toBe(1);
  });
});

describe('sharing work between runners', () => {
  test('two runners claiming at once: only one gets the task', async () => {
    const { user, api } = await newUser();
    const runners = await Promise.all(['a', 'b'].map((name) => FakeRunner.online(ctx, api, name)));
    await startJobs(user, api);
    const claims = await Promise.all(runners.map((runner) => runner.claim()));
    expect(claims.filter(Boolean)).toHaveLength(1);
  });

  test('ten jobs, two runners: both work and no job runs twice', async () => {
    const { user, api } = await newUser();
    const runners = await Promise.all(['a', 'b'].map((name) => FakeRunner.online(ctx, api, name)));
    const projectId = await startJobs(user, api, 10);
    const done = await Promise.all(runners.map(async (runner) => {
      const ids: string[] = [];
      for (let task = await runner.claim(); task; task = await runner.claim()) {
        ids.push(task.id);
        await runner.finish(task, PNG);
      }
      return ids;
    }));
    expect(done.every((ids) => ids.length > 0)).toBe(true);
    expect(new Set(done.flat()).size).toBe(10);
    expect(done.flat()).toHaveLength(10);
    await albumWith(projectId, 10);
  });

  test('a new job wakes the waiting runner that has been idle longest', async () => {
    const { user, api } = await newUser();
    const [recent, longest] = await Promise.all(['recent', 'longest'].map((name) => FakeRunner.online(ctx, api, name)));
    await ctx.prisma.runner.update({ where: { id: longest.id }, data: { idleSince: minutesAgo(30) } });
    const claims = [recent.claim(4000), longest.claim(4000)];
    await new Promise((resolve) => setTimeout(resolve, 100));
    await startJobs(user, api);
    const second = await claims[1];
    expect(second).not.toBeNull();
    expect(await Promise.race([claims[0], new Promise((resolve) => setTimeout(resolve, 200, 'waiting'))])).toBe('waiting');
  });

  test('a runner with one slot holds one task at a time', async () => {
    const { user, api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'a');
    await startJobs(user, api, 2);
    expect(await runner.claim()).not.toBeNull();
    expect(await runner.claim()).toBeNull();
  });

  test('runners with different versions get only the jobs they can run', async () => {
    const { user, api } = await newUser();
    const int8 = await FakeRunner.online(ctx, api, 'int8');
    const bf16 = await FakeRunner.online(ctx, api, 'bf16', [OTHER_VERSION]);
    const models = (await api.get(`/api/providers/${await providerOf(user)}`)).body.models;
    const [listed] = (await api.get('/api/runners')).body.runners[0].models;
    expect(listed).toMatchObject({ key: expect.stringContaining('@'), aspectRatios: expect.any(Array), qualities: expect.any(Array), inputs: { image: expect.any(Number) } });
    expect(models.map((model: any) => model.id).sort()).toEqual(['minimax-h3-image@bf16', 'minimax-h3-image@int8']);
    await startJobs(user, api, 1, { model: modelKey(OTHER_VERSION) });
    expect(await int8.claim()).toBeNull();
    expect((await bf16.claim())?.version).toBe('bf16');
  });

  test('two users never get each other\'s jobs, and guessed ids are not found', async () => {
    const [a, b] = [await newUser(), await newUser()];
    const runnerA = await FakeRunner.online(ctx, a.api, 'a');
    const runnerB = await FakeRunner.online(ctx, b.api, 'b');
    await startJobs(a.user, a.api);
    expect(await runnerB.claim()).toBeNull();
    const task = (await runnerA.claim())!;
    for (const response of [
      await runnerB.call('GET', `/tasks/${task.id}/inputs/0?attempt=1`),
      await runnerB.upload(task, PNG),
      await runnerB.complete(task),
      await runnerB.fail(task),
    ]) expect(response.status).toBe(410);
    expect((await runnerB.heartbeat([task])).body.cancelled).toEqual([{ id: task.id, attempt: 1 }]);
    expect((await taskRow(task.id)).state).toBe('running');

    for (const [method, path] of [['PATCH', ''], ['POST', '/pause'], ['POST', '/resume'], ['POST', '/rotate-secret'], ['DELETE', '']]) {
      expect((await b.api.request(method, `/api/runners/${runnerA.id}${path}`, { name: 'mine' })).status, `${method} ${path}`).toBe(404);
    }
    expect((await b.api.get('/api/runners')).body.runners).toHaveLength(1);
    const jobId = (await taskRow(task.id)).jobId;
    expect((await b.api.get(`/api/runners/jobs/${jobId}/logs`)).body.logs).toEqual([]);
  });

  test('500 jobs of one user do not delay another user\'s job', async () => {
    const [busy, other] = [await newUser(), await newUser()];
    await FakeRunner.online(ctx, busy.api, 'busy');
    const runner = await FakeRunner.online(ctx, other.api, 'other');
    const projectId = await startJobs(busy.user, busy.api);
    const template = await ctx.prisma.runnerTask.findFirstOrThrow({ where: { projectId } });
    await ctx.prisma.runnerTask.createMany({
      data: Array.from({ length: 499 }, () => ({ ...template, id: crypto.randomUUID(), request: template.request as object, progress: undefined, result: undefined })),
    });
    const claim = runner.claim(5000);
    const started = Date.now();
    await startJobs(other.user, other.api);
    expect(await claim).not.toBeNull();
    expect(Date.now() - started).toBeLessThan(2000);
  }, 60_000);
});

describe('recovery', () => {
  test('a runner lost mid-task: the task goes back to the queue, and another finishes it', async () => {
    const { user, api } = await newUser();
    const [lost, spare] = [await FakeRunner.online(ctx, api, 'lost'), await FakeRunner.online(ctx, api, 'spare')];
    const projectId = await startJobs(user, api);
    const task = (await lost.claim())!;
    await loseLease(task.id);
    await loseContact(lost.id);
    await ctx.runnerService.sweep();
    expect((await jobsOf(projectId))[0].status).toBe('pending');
    const again = (await spare.claim())!;
    expect(again).toMatchObject({ id: task.id, attempt: 2 });
    // The first runner comes back too late: its work is refused.
    expect((await lost.upload(task, PNG)).status).toBe(410);
    expect((await lost.heartbeat([task])).body.cancelled).toEqual([{ id: task.id, attempt: 1 }]);
    await spare.finish(again, PNG);
    await albumWith(projectId, 1);
  });

  test('back after five minutes offline: the task is resumed, and saved once', async () => {
    const { user, api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'a');
    const projectId = await startJobs(user, api);
    const task = (await runner.claim())!;
    await loseLease(task.id);
    await loseContact(runner.id);
    await ctx.runnerService.sweep();
    expect((await taskRow(task.id)).state).toBe('queued');
    expect((await runner.heartbeat([task])).body.cancelled).toEqual([]);
    expect(await taskRow(task.id)).toMatchObject({ state: 'running', attempt: 1, failures: 0 });
    await runner.finish(task, PNG);
    await albumWith(projectId, 1);
  });

  test('a restarted runner opens a new session and keeps the task it lists', async () => {
    const { user, api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'a');
    await startJobs(user, api);
    const task = (await runner.claim())!;
    const oldSession = runner.sessionId;
    expect((await runner.open()).status).toBe(200);
    expect((await runner.call('POST', `/sessions/${oldSession}/heartbeat`, { tasks: [] })).status).toBe(410);
    expect((await runner.heartbeat([task])).body.cancelled).toEqual([]);
    // It no longer lists the task, long after claiming it: the task is given away without a failure.
    await ctx.prisma.runnerTask.update({ where: { id: task.id }, data: { claimedAt: minutesAgo(2) } });
    await runner.heartbeat([]);
    expect(await taskRow(task.id)).toMatchObject({ state: 'queued', failures: 0, runnerId: null });
  });

  test('a server restart gives running tasks a full lease', async () => {
    const { user, api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'a');
    await startJobs(user, api);
    const task = (await runner.claim())!;
    await loseLease(task.id);
    await ctx.runnerService.queue.resumeLeases();
    await ctx.runnerService.sweep();
    expect((await taskRow(task.id)).state).toBe('running');
  });

  test('every result left unsaved by a restart is saved, however many there are', async () => {
    const { user, api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'a');
    const projectId = await startJobs(user, api, 23);
    const task = (await runner.claim())!;
    expect((await runner.upload(task, PNG)).status).toBe(204);
    const { outputKey } = await taskRow(task.id);
    const image = await ctx.storage.read(outputKey!);
    // As if the server had stopped right after the runner reported each of them finished.
    for (const { id, jobId } of await ctx.prisma.runnerTask.findMany({ where: { projectId } })) {
      const key = `${outputKey}-${id}`;
      await ctx.storage.save(key, image, 'image/png');
      await ctx.prisma.runnerTask.update({ where: { id }, data: { state: 'completed', outputKey: key, outputMimeType: 'image/png', finishedAt: new Date(), leaseExpiresAt: null } });
      await ctx.prisma.job.update({ where: { id: jobId }, data: { status: 'processing' } });
    }
    await ctx.runnerService.sweep();
    await waitFor(() => ctx.prisma.albumItem.count({ where: { projectId } }), (count) => count === 23);
  });

  test('a deleted job is cancelled on its runner', async () => {
    const { user, api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'a');
    const projectId = await startJobs(user, api);
    const task = (await runner.claim())!;
    const [job] = await jobsOf(projectId);
    const deleted = await api.delete(`/api/projects/${projectId}/jobs/${job.id}`);
    expect(deleted.status, deleted.text).toBeLessThan(300);
    expect((await runner.heartbeat([task])).body.cancelled).toEqual([{ id: task.id, attempt: 1 }]);
    expect((await runner.upload(task, PNG)).status).toBe(410);
  });

  test('a project in the recycle bin stops its tasks and keeps its jobs as drafts', async () => {
    const { user, api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'a');
    const projectId = await startJobs(user, api, 2);
    const task = (await runner.claim())!;
    const trashed = await api.delete(`/api/projects/${projectId}`);
    expect(trashed.status, trashed.text).toBeLessThan(300);
    expect((await runner.heartbeat([task])).body.cancelled).toHaveLength(1);
    expect((await jobsOf(projectId)).map((job) => job.status)).toEqual(['draft', 'draft']);
  });

  test('stopping a runner returns its task without counting a failure', async () => {
    const { user, api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'a');
    await startJobs(user, api, 2);
    const task = (await runner.claim())!;
    await runner.fail(task, 'runner_stopped');
    expect(await taskRow(task.id)).toMatchObject({ state: 'queued', failures: 0 });
    const next = (await runner.claim())!;
    await runner.close();
    expect(await taskRow(next.id)).toMatchObject({ state: 'queued', failures: 0 });
    expect((await api.get('/api/runners')).body.runners[0].state).toBe('offline');
  });
});

describe('waiting for a suitable runner', () => {
  test('the clock runs only while there is none, then the job fails with a clear message', async () => {
    const { user, api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'a');
    await runner.close();
    const projectId = await startJobs(user, api);
    const [job] = await jobsOf(projectId);
    const [status] = (await api.get(`/api/runners/jobs?projectId=${projectId}`)).body.jobs;
    expect(status.state).toBe('waiting_for_runner');
    expect(status.deadlineAt).toBeGreaterThan(Date.now() + 119 * 60_000);

    // One comes online just before the time is up: the job runs.
    await ctx.prisma.runnerTask.update({ where: { id: job.taskId! }, data: { noRunnerSince: minutesAgo(119) } });
    await ctx.runnerService.sweep();
    await runner.open();
    expect(await taskRow(job.taskId!)).toMatchObject({ state: 'queued', noRunnerSince: null });
    await runner.close();

    await ctx.prisma.runnerTask.update({ where: { id: job.taskId! }, data: { noRunnerSince: minutesAgo(121) } });
    await ctx.runnerService.sweep();
    const [failed] = await jobsOf(projectId);
    expect(failed).toMatchObject({ status: 'failed', error: 'No runner supporting MiniMax H3 Image (INT8) came online within 2 hours.' });
  });

  test('a job behind others on a busy runner never times out', async () => {
    const { user, api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'a');
    const projectId = await startJobs(user, api, 2);
    await runner.claim();
    await ctx.prisma.runnerTask.updateMany({ where: { projectId }, data: { createdAt: minutesAgo(300) } });
    await ctx.runnerService.sweep();
    expect((await ctx.prisma.runnerTask.findMany({ where: { projectId } })).map((task) => task.state).sort()).toEqual(['queued', 'running']);
  });

  test('users choose how long jobs wait', async () => {
    const { user, api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'a');
    await runner.close();
    expect((await api.put('/api/runners/settings', { waitMinutes: 0 })).status).toBe(400);
    expect((await api.put('/api/runners/settings', { waitMinutes: 45 })).status).toBe(200);
    const projectId = await startJobs(user, api);
    const [{ taskId }] = await jobsOf(projectId);
    await ctx.prisma.runnerTask.update({ where: { id: taskId! }, data: { noRunnerSince: minutesAgo(46) } });
    await ctx.runnerService.sweep();
    expect((await jobsOf(projectId))[0].error).toContain('within 45 minutes');
  });
});

describe('failures', () => {
  test('a runner that fails three different jobs in a row is paused, and its jobs go elsewhere', async () => {
    const { user, api } = await newUser();
    const bad = await FakeRunner.online(ctx, api, 'bad');
    await startJobs(user, api, 3);
    for (let count = 0; count < 3; count++) await bad.fail((await bad.claim())!, 'generation_failed');
    // With no other runner, a job is offered to the same one again: it must be three different jobs.
    let row = await runnerRow(bad.id);
    for (let count = 0; count < 6 && !row.pauseReason; count++) {
      const task = await bad.claim();
      if (!task) break;
      await bad.fail(task);
      row = await runnerRow(bad.id);
    }
    expect(row).toMatchObject({ pauseReason: 'failures', lastError: 'Failed: generation_failed' });
    expect(await bad.claim()).toBeNull();
    const good = await FakeRunner.online(ctx, api, 'good');
    expect(await good.claim()).not.toBeNull();
    expect((await api.post(`/api/runners/${bad.id}/resume`)).status).toBe(200);
    expect(await runnerRow(bad.id)).toMatchObject({ pauseReason: null, failedJobIds: [] });
  });

  test('one bad job tries several runners, then fails without pausing any', async () => {
    const { user, api } = await newUser();
    const runners = await Promise.all(['a', 'b', 'c'].map((name) => FakeRunner.online(ctx, api, name)));
    const projectId = await startJobs(user, api);
    const tried: string[] = [];
    for (let round = 0; round < 3; round++) {
      for (const runner of runners) {
        const task = await runner.claim(150);
        if (!task) continue;
        tried.push(runner.id);
        await runner.fail(task);
        break;
      }
    }
    expect(new Set(tried).size).toBe(3);
    expect((await jobsOf(projectId))[0]).toMatchObject({ status: 'failed', error: 'Failed: generation_failed' });
    for (const runner of runners) expect((await runnerRow(runner.id)).pauseReason).toBeNull();
  });

  test('a request the runner refuses fails at once and says nothing about the runner', async () => {
    const { user, api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'a');
    const projectId = await startJobs(user, api);
    await runner.fail((await runner.claim())!, 'invalid_request', false);
    expect((await jobsOf(projectId))[0].status).toBe('failed');
    expect((await runnerRow(runner.id)).failedJobIds).toEqual([]);
  });

  test('a job over the model\'s limits fails before it reaches a runner', async () => {
    const { user, api } = await newUser();
    await FakeRunner.online(ctx, api, 'a', [{ ...IMAGE_MODEL, inputLimits: { maxFiles: 0 } }]);
    const key = `${user.id}/${uid('ref')}.png`;
    await ctx.storage.save(key, PNG, 'image/png');
    const projectId = await startJobs(user, api, 1, { workflow: [{ id: uid('wf'), type: 'image', value: key }] });
    expect((await jobsOf(projectId))[0]).toMatchObject({ status: 'failed', error: 'MiniMax H3 Image (INT8) does not accept reference images.' });
  });

  test('too many waiting jobs: a clear message, and the others carry on', async () => {
    const { user, api } = await newUser();
    await FakeRunner.online(ctx, api, 'a');
    const admin = ctx.client(await ctx.createUser({ role: 'admin' }));
    const before = (await admin.get('/api/admin/runner-settings')).body;
    try {
      expect((await admin.put('/api/admin/runner-settings', { maxWaitingJobsPerUser: 2 })).status).toBe(200);
      const projectId = await startJobs(user, api, 3);
      const jobs = await jobsOf(projectId);
      expect(jobs.filter((job) => job.status === 'pending')).toHaveLength(2);
      expect(jobs.find((job) => job.status === 'failed')?.error).toContain('limit');
    } finally {
      await admin.put('/api/admin/runner-settings', before);
    }
  });
});

describe('credentials', () => {
  test('rotating the secret stops the old one and its tokens, and other runners do not notice', async () => {
    const { api } = await newUser();
    const [a, b] = [await FakeRunner.online(ctx, api, 'a'), await FakeRunner.online(ctx, api, 'b')];
    const rotated = (await api.post(`/api/runners/${a.id}/rotate-secret`)).body;
    expect((await a.heartbeat()).status).toBe(401);
    expect((await a.requestToken()).status).toBe(401);
    expect((await b.heartbeat()).status).toBe(200);
    a.clientSecret = rotated.clientSecret;
    await a.signIn();
    expect((await a.open()).status).toBe(200);
  });

  test('a second machine is refused while the first is online', async () => {
    const { api } = await newUser();
    const first = await FakeRunner.online(ctx, api, 'a');
    const second = new FakeRunner(ctx, first.id, first.clientId, first.clientSecret, [IMAGE_MODEL]);
    await second.signIn();
    expect(await second.open()).toMatchObject({ status: 409, body: { error: 'credential_in_use' } });
    await first.close();
    expect((await second.open()).status).toBe(200);
  });

  test('a runner token opens only the runner API, and other tokens do not open it', async () => {
    const { user, api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'a');
    const auth = { Authorization: `Bearer ${runner.token}` };
    for (const [method, path] of [['POST', '/mcp'], ['GET', '/api/open/v1/me'], ['GET', '/api/projects'], ['GET', '/api/runners']]) {
      const response = await ctx.app.request(path, { method, headers: { ...auth, 'Content-Type': 'application/json' }, body: method === 'POST' ? '{}' : undefined });
      expect([401, 403, 404], `${method} ${path}`).toContain(response.status);
    }
    expect((await api.post('/api/runner/v1/tasks/claim', { sessionId: 'x' })).status).toBe(401);
    expect(await ctx.prisma.oAuthAccessToken.count({ where: { userId: user.id, scope: 'runner:work' } })).toBe(1);
    // Runner credentials stay out of the list of connected apps, and cannot be changed there.
    expect(JSON.stringify((await api.get('/api/oauth/clients')).body)).not.toContain(runner.clientId);
  });

  test('nobody can register for the runner scope', async () => {
    const register = (body: object) => ctx.client().post('/register', { client_name: 'x', redirect_uris: ['http://localhost/cb'], ...body });
    expect((await register({ grant_types: ['client_credentials'] })).status).toBe(400);
    expect((await register({ scope: 'runner:work' })).status).toBe(400);
  });

  test('a disabled user\'s runner gets no job and cannot sign in', async () => {
    const { user, api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'a');
    await startJobs(user, api);
    await ctx.prisma.user.update({ where: { id: user.id }, data: { status: 'disabled' } });
    expect(await runner.claim().catch(() => null)).toBeNull();
    expect((await runner.requestToken()).status).toBe(401);
  });

  test('the secret is stored only as a hash', async () => {
    const { api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'a');
    const client = await ctx.prisma.oAuthClient.findUniqueOrThrow({ where: { clientId: runner.clientId } });
    expect(client.clientSecretHash).toBe(sha256(Buffer.from(runner.clientSecret)));
    expect((await api.get('/api/runners')).text).not.toContain(runner.clientSecret);
  });
});

describe('managing runners', () => {
  test('pausing lets the current job finish and takes no more', async () => {
    const { user, api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'a');
    const projectId = await startJobs(user, api, 2);
    const task = (await runner.claim())!;
    await api.post(`/api/runners/${runner.id}/pause`);
    await runner.finish(task, PNG);
    await albumWith(projectId, 1);
    expect(await runner.claim()).toBeNull();
    expect((await runner.heartbeat()).body.notice).toContain('Paused');
    await api.post(`/api/runners/${runner.id}/resume`);
    expect(await runner.claim()).not.toBeNull();
  });

  test('a runner that is too old finishes its job and gets no more', async () => {
    const { user, api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'a');
    const projectId = await startJobs(user, api, 2);
    const task = (await runner.claim())!;
    const admin = ctx.client(await ctx.createUser({ role: 'admin' }));
    try {
      expect((await admin.put('/api/admin/runner-settings', { minRunnerVersion: '0.2.0' })).status).toBe(200);
      await runner.finish(task, PNG);
      await albumWith(projectId, 1);
      expect(await runner.claim()).toBeNull();
      expect((await api.get('/api/runners')).body.runners[0].state).toBe('update_needed');
    } finally {
      await admin.put('/api/admin/runner-settings', { minRunnerVersion: '0.1.0' });
    }
  });

  test('changed timings reach online runners, and only admins change them', async () => {
    const { api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'a');
    expect((await api.put('/api/admin/runner-settings', { heartbeatSeconds: 10 })).status).toBe(403);
    const admin = ctx.client(await ctx.createUser({ role: 'admin' }));
    try {
      expect((await admin.put('/api/admin/runner-settings', { heartbeatSeconds: 40 })).status).toBe(400);
      expect((await admin.put('/api/admin/runner-settings', { heartbeatSeconds: 10 })).status).toBe(200);
      expect((await runner.heartbeat()).body.timings).toEqual({ heartbeatSeconds: 10, leaseSeconds: 90, claimWaitSeconds: 25 });
    } finally {
      await admin.put('/api/admin/runner-settings', { heartbeatSeconds: 20 });
    }
  });

  test('removing a runner returns its job and its models, and its provider goes last', async () => {
    const { user, api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'a');
    const providerId = await providerOf(user);
    expect((await api.delete(`/api/providers/${providerId}`)).status).toBe(409);
    await startJobs(user, api);
    const task = (await runner.claim())!;
    expect((await api.delete(`/api/runners/${runner.id}`)).status).toBe(200);
    expect(await taskRow(task.id)).toMatchObject({ state: 'queued', runnerId: null });
    expect((await runner.heartbeat()).status).toBe(401);
    expect((await api.get(`/api/providers/${providerId}`)).body.models).toEqual([]);
    expect((await api.delete(`/api/providers/${providerId}`)).status).toBeLessThan(300);
  });

  test('the provider cannot be made or changed by hand', async () => {
    const { user, api } = await newUser();
    expect((await api.post('/api/providers', { name: 'x', type: 'RemixRunner' })).status).toBe(400);
    await FakeRunner.online(ctx, api, 'a');
    const path = `/api/providers/${await providerOf(user)}`;
    expect((await api.put(path, { type: 'OpenAI' })).status).toBe(400);
    expect((await api.put(path, { name: 'My machines' })).status).toBe(200);
    expect((await api.get(path)).body).toMatchObject({ name: 'My machines', models: [{ id: modelKey(IMAGE_MODEL) }] });
  });

  test('the runner limit has a clear message', async () => {
    const { api } = await newUser();
    for (let count = 0; count < 10; count++) expect((await api.post('/api/runners', { name: `r${count}` })).status).toBe(201);
    expect(await api.post('/api/runners', { name: 'one more' })).toMatchObject({ status: 409, body: { error: expect.stringContaining('at most 10') } });
  });

  test('the queue page shows runner jobs with their state', async () => {
    const { user, api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'a');
    await startJobs(user, api, 2);
    await runner.claim();
    const monitor = await api.get('/api/queue-status');
    expect(monitor.status, monitor.text).toBe(200);
    expect(monitor.body.totals).toMatchObject({ activeSlots: 1 });
  });

  test('clean-up removes old results and logs, and keeps recent ones', async () => {
    const { user, api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'a');
    await startJobs(user, api);
    const task = (await runner.claim())!;
    await runner.upload(task, PNG);
    const { outputKey } = await taskRow(task.id);
    await ctx.runnerService.cleanUp(Date.now() + 2 * 60 * 60 * 1000);
    expect(await ctx.storage.exists(outputKey!)).toBe(true);
    await ctx.prisma.runnerTask.update({ where: { id: task.id }, data: { state: 'failed', finishedAt: minutesAgo(26 * 60) } });
    await ctx.runnerService.cleanUp(Date.now() + 2 * 60 * 60 * 1000);
    expect(await ctx.storage.exists(outputKey!)).toBe(false);
  });
});

/** One second of video with sound, and one of sound alone. */
async function makeClips(): Promise<{ mp4: Buffer; m4a: Buffer }> {
  const { execFileSync } = await import('node:child_process');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const ffmpeg = (await import('ffmpeg-static')).default as unknown as string;
  const dir = await mkdtemp(path.join(tmpdir(), 'runner-test-'));
  try {
    const run = (...args: string[]) => execFileSync(ffmpeg, ['-v', 'error', '-y', ...args]);
    run('-f', 'lavfi', '-i', 'testsrc=size=128x128:rate=10:duration=1', '-pix_fmt', 'yuv420p', path.join(dir, 'clip.mp4'));
    run('-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'aac', path.join(dir, 'clip.m4a'));
    return { mp4: await readFile(path.join(dir, 'clip.mp4')), m4a: await readFile(path.join(dir, 'clip.m4a')) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
