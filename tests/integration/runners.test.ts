// Remix Runner on the server: sign-in, the queue, load balancing, recovery and
// the album, with fake runners that use the real API.
import crypto from 'node:crypto';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { createAssistantToolDefinitions } from '../../server/mcp/tool-definitions';
import { resetRateLimit } from '../../server/utils/rate-limiter';
import { FRAMES_MODEL, FakeRunner, IMAGE_MODEL, UPSCALE_MODEL, VIDEO_MODEL, modelKey, sha256 } from '../support/fake-runner';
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

  test('sends a start and end frame model its images as the first and last frame', async () => {
    const { user, api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'frame-box', [FRAMES_MODEL]);
    const keys = await Promise.all([0, 1, 2].map(async () => {
      const key = `${user.id}/${uid('ref')}.png`;
      await ctx.storage.save(key, PNG, 'image/png');
      return key;
    }));
    const project = (count: number) => startJobs(user, api, 1, {
      type: 'video',
      model: modelKey(FRAMES_MODEL),
      workflow: keys.slice(0, count).map((value) => ({ id: uid('wf'), type: 'image', value })),
      settings: { duration: 2, resolution: '720p' },
    });

    const tooMany = await project(3);
    expect((await jobsOf(tooMany))[0]).toMatchObject({ status: 'failed', error: 'Made-up Start/End Video takes a start frame and an end frame: attach at most 2 images.' });

    await project(2);
    const task = (await runner.claim())!;
    expect(task.inputs.map((input) => input.role)).toEqual(['first_frame', 'last_frame']);
  });

  test.each([[undefined, 'first_frame'], ['end', 'last_frame']] as const)('sends a single image with singleFrame %s as the %s', async (singleFrame, role) => {
    const { user, api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'frame-box', [FRAMES_MODEL]);
    const key = `${user.id}/${uid('ref')}.png`;
    await ctx.storage.save(key, PNG, 'image/png');
    await startJobs(user, api, 1, {
      type: 'video',
      model: modelKey(FRAMES_MODEL),
      workflow: [{ id: uid('wf'), type: 'image', value: key }],
      settings: { duration: 2, resolution: '720p', singleFrame },
    });
    const task = (await runner.claim())!;
    expect(task.inputs.map((input) => input.role)).toEqual([role]);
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

describe('LoRAs', () => {
  const neon = { key: 'a'.repeat(64), name: 'Neon', strength: 0.8 };
  const clay = { key: 'b'.repeat(64), name: 'Clay', strength: 1 };
  const withLoras = (...loras: (typeof neon)[]) => ({ ...IMAGE_MODEL, loras: { max: 4, items: loras.map((lora) => ({ ...lora, partial: false })) } });
  const loraStep = (...options: (typeof neon)[]) => ({ id: uid('wf'), type: 'lora', value: 'LoRA', runnerLora: { options } });

  test('a job goes only to a runner with its LoRA, and the album remembers it', async () => {
    const { user, api } = await newUser();
    const without = await FakeRunner.online(ctx, api, 'plain', [withLoras(clay)]);
    const runner = await FakeRunner.online(ctx, api, 'styled', [withLoras(neon)]);
    const [provider] = (await api.get('/api/providers')).body.filter((item: { type: string }) => item.type === 'RemixRunner');
    expect(JSON.stringify(provider)).toContain('Neon');
    const projectId = await startJobs(user, api, 1, { workflow: [loraStep({ ...neon, strength: 0.5 })] });

    expect(await without.claim()).toBeNull();
    const task = (await runner.claim())!;
    expect(task.options.loras).toEqual([{ key: neon.key, strength: 0.5 }]);
    expect(JSON.stringify(task)).not.toContain('Neon');
    await runner.finish(task, PNG);
    const [item] = await albumWith(projectId, 1);
    expect(item.runner).toEqual({ name: 'styled', seed: 7, loras: [{ ...neon, strength: 0.5 }] });
  });

  test('a job without LoRAs says nothing about them, for runners too old to know', async () => {
    const { user, api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'styled', [withLoras(neon)]);
    await startJobs(user, api);
    expect((await runner.claim())!.options).not.toHaveProperty('loras');
  });

  test('a job whose LoRA is gone waits, then fails with its name', async () => {
    const { user, api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'styled', [withLoras(neon)]);
    const projectId = await startJobs(user, api, 1, { workflow: [loraStep(neon)] });
    runner.models = [withLoras()];
    await runner.open();
    expect(await runner.claim()).toBeNull();
    await ctx.runnerService.sweep();
    await ctx.prisma.runnerTask.updateMany({ where: { projectId }, data: { noRunnerSince: minutesAgo(24 * 60) } });
    await ctx.runnerService.sweep();
    const [job] = await waitFor(() => jobsOf(projectId), ([found]) => found.status === 'failed');
    expect(job.error).toContain('with the LoRA Neon came online within');
  });

  test('an agent can find a LoRA and put it in a workflow, and only a real one', async () => {
    const { user, api } = await newUser();
    await FakeRunner.online(ctx, api, 'styled', [withLoras(neon)]);
    const call = (name: string, input: Record<string, unknown>) =>
      createAssistantToolDefinitions(ctx.toolDeps).find((tool) => tool.name === name)!.handler(user.id, input);
    const provider = await providerOf(user);
    expect((await call('list_available_models', { includeUnusable: false, page: 1, limit: 25 })).text).toContain(neon.key);
    const create = (item: object) => call('create_project_with_workflow', {
      name: 'LoRA project', type: 'image', providerId: provider, modelConfigId: modelKey(IMAGE_MODEL),
      workflowItems: [{ itemType: 'text', value: 'a boat' }, item],
    });
    expect((await create({ itemType: 'runner_lora', loras: [{ key: clay.key }] })).isError).toBe(true);
    expect((await create({ itemType: 'runner_lora' })).isError).toBe(true);
    expect((await create({ itemType: 'runner_lora', loras: [{ key: neon.key }] })).isError).toBeFalsy();
    const [stored] = await ctx.prisma.workflowItem.findMany({ where: { project: { userId: user.id }, type: 'lora' } });
    expect(stored.runnerLora).toEqual({ options: [neon] });
  });

  test('drafts are refused for a model that does not have the LoRA', async () => {
    const { user, api } = await newUser();
    await FakeRunner.online(ctx, api, 'styled', [withLoras(neon), OTHER_VERSION]);
    const projectId = uid('project');
    await api.post('/api/projects', { id: projectId, name: 'LoRA project', type: 'image' });
    await api.put(`/api/projects/${projectId}`, {
      providerId: await providerOf(user), modelConfigId: modelKey(OTHER_VERSION),
      workflow: [{ id: uid('wf'), type: 'text', value: 'a boat' }, loraStep(neon)],
    });
    const drafted = await api.post(`/api/projects/${projectId}/jobs/generate`, { count: 1 });
    expect(drafted.text).toContain('lora_not_offered');
    expect(await jobsOf(projectId)).toHaveLength(0);
  });
});

describe('upscaling', () => {
  async function upscaleProject(images: number) {
    const { user, api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'upscale-box', [UPSCALE_MODEL, IMAGE_MODEL]);
    const projectId = uid('project');
    await api.post('/api/projects', { id: projectId, name: 'Upscale project', type: 'image' });
    const keys = await Promise.all(Array.from({ length: images }, async () => {
      const key = `${user.id}/${projectId}/${uid('ref')}.png`;
      await ctx.storage.save(key, PNG, 'image/png');
      return key;
    }));
    const updated = await api.put(`/api/projects/${projectId}`, {
      providerId: await providerOf(user), modelConfigId: modelKey(UPSCALE_MODEL), aspectRatio: '1:1', quality: '2K',
      workflow: [
        { id: uid('wf'), type: 'text', value: 'left from another model' },
        ...keys.map((value) => ({ id: uid('wf'), type: 'image', value })),
      ],
    });
    expect(updated.status, updated.text).toBe(200);
    return { user, api, runner, projectId };
  }
  const start = (api: TestClient, projectId: string) => api.post(`/api/projects/${projectId}/jobs/start`, { mode: 'allDrafts' });

  test('sends one image and a scale without a prompt or shape, and records the shape it got', async () => {
    const { api, runner, projectId } = await upscaleProject(1);
    const [provider] = (await api.get('/api/providers')).body.filter((candidate: { type: string }) => candidate.type === 'RemixRunner');
    expect(provider.models.map((model: { id: string; task?: string }) => [model.id, model.task])).toEqual([[modelKey(UPSCALE_MODEL), 'upscale'], [modelKey(IMAGE_MODEL), undefined]]);
    expect((await api.post(`/api/projects/${projectId}/jobs/generate`, { count: 1, seed: 1 })).body).toMatchObject({ success: true });
    await start(api, projectId);
    const task = (await runner.claim(5000))!;
    expect(task).toMatchObject({ prompt: '', options: { quality: '4x' }, output: { type: 'image' } });
    expect(task.options).not.toHaveProperty('aspectRatio');
    expect(task.inputs.map((input) => input.role)).toEqual(['reference']);
    const wide = await sharp({ create: { width: 96, height: 54, channels: 3, background: '#336699' } }).png().toBuffer();
    await runner.finish(task, wide, { width: 96, height: 54 });
    const [item] = await albumWith(projectId, 1);
    expect(item).toMatchObject({ width: 96, height: 54, aspectRatio: '16:9', quality: '4x', prompt: '' });
  });

  test.each([0, 2])('refuses drafts with %i images', async (images) => {
    const { api, projectId } = await upscaleProject(images);
    const drafted = await api.post(`/api/projects/${projectId}/jobs/generate`, { count: 1, seed: 1 });
    expect(drafted.body.problem).toEqual({ code: 'upscale_one_input', input: 'image', model: UPSCALE_MODEL.name });
    expect(await jobsOf(projectId)).toEqual([]);
  });

  test('remixes album images without a prompt, which other models still need', async () => {
    const { user, api, runner, projectId } = await upscaleProject(1);
    await api.post(`/api/projects/${projectId}/jobs/generate`, { count: 1, seed: 1 });
    await start(api, projectId);
    await runner.finish((await runner.claim(5000))!, PNG);
    const [item] = await albumWith(projectId, 1);
    const remix = (model: typeof IMAGE_MODEL) => providerOf(user).then((providerId) => api.post(`/api/projects/${projectId}/album/remix`, {
      itemIds: [item.id], prompt: '', providerId, modelConfigId: modelKey(model), quality: '2x', format: 'source',
    }));
    expect((await remix(IMAGE_MODEL)).body.error).toBe('prompt is required');
    const remixed = await remix(UPSCALE_MODEL);
    expect(remixed.status, remixed.text).toBe(200);
    const draft = (await jobsOf(projectId)).find((job) => job.status === 'draft')!;
    expect(draft).toMatchObject({ prompt: '', quality: '2x', aspectRatio: null });
    await start(api, projectId);
    expect(await runner.claim(5000)).toMatchObject({ prompt: '', options: { quality: '2x' } });
  });

  test('sends 4K as it is, and starts from 4x when the project has a size the model lacks', async () => {
    for (const [quality, sent] of [['4K', '4K'], ['2K', '4x']]) {
      const { api, runner, projectId } = await upscaleProject(1);
      await api.put(`/api/projects/${projectId}`, { quality });
      await api.post(`/api/projects/${projectId}/jobs/generate`, { count: 1, seed: 1 });
      await start(api, projectId);
      expect((await runner.claim(5000))!.options.quality).toBe(sent);
    }
  });
});

describe('cancelling', () => {
  const cancel = (api: TestClient, jobIds: string[]) => api.post('/api/runners/jobs/cancel', { jobIds });

  test('stops a running job, which becomes a draft that can run again', async () => {
    const { user, api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'studio-mac');
    const projectId = await startJobs(user, api);
    const task = (await runner.claim())!;
    const [{ id: jobId }] = await jobsOf(projectId);

    expect((await cancel(api, [jobId])).body).toEqual({ cancelled: [jobId] });
    expect((await jobsOf(projectId))[0]).toMatchObject({ status: 'draft', taskId: null });
    expect((await api.get('/api/runners')).body.runners[0]).toMatchObject({ state: 'idle', currentJobs: [] });
    expect((await runner.heartbeat([task])).body.cancelled).toEqual([{ id: task.id, attempt: 1 }]);
    for (const response of [await runner.upload(task, PNG), await runner.complete(task), await runner.fail(task)]) expect(response.status).toBe(410);
    expect((await cancel(api, [jobId])).body).toEqual({ cancelled: [] });
    expect(await runner.claim()).toBeNull();
    // Being cancelled is not the runner's failure.
    expect(await runnerRow(runner.id)).toMatchObject({ failedJobIds: [], lastError: null });

    expect((await api.post(`/api/projects/${projectId}/jobs/start`, { mode: 'selected', jobIds: [jobId] })).status).toBe(202);
    const again = (await runner.claim(5000))!;
    expect(again.id).not.toBe(task.id);
    await runner.finish(again, PNG);
    await albumWith(projectId, 1);
  });

  test('takes only the chosen job out of the queue', async () => {
    const { user, api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'studio-mac');
    const projectId = await startJobs(user, api, 2);
    const [first, second] = await ctx.prisma.runnerTask.findMany({ where: { projectId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    expect((await cancel(api, [first.jobId])).body).toEqual({ cancelled: [first.jobId] });
    expect((await runner.claim())!.id).toBe(second.id);
  });

  test('keeps a result that already arrived', async () => {
    const { user, api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'studio-mac');
    const projectId = await startJobs(user, api);
    await runner.finish((await runner.claim())!, PNG);
    const [{ id: jobId }] = await jobsOf(projectId);
    expect((await cancel(api, [jobId])).body).toEqual({ cancelled: [] });
    await albumWith(projectId, 1);
  });

  test('leaves the jobs of other users alone', async () => {
    const [a, b] = [await newUser(), await newUser()];
    await FakeRunner.online(ctx, a.api, 'a');
    const projectId = await startJobs(a.user, a.api);
    const [{ id: jobId }] = await jobsOf(projectId);
    expect((await cancel(b.api, [jobId])).body).toEqual({ cancelled: [] });
    expect((await jobsOf(projectId))[0].status).toBe('pending');
    expect((await cancel(b.api, [])).status).toBe(400);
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

describe('authorizing a runner from its command line', () => {
  const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

  async function form(path: string, fields: Record<string, string>, headers: Record<string, string> = {}) {
    const response = await ctx.app.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
      body: new URLSearchParams(fields).toString(),
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, body: text.startsWith('{') ? JSON.parse(text) : null };
  }

  const VERIFIER = crypto.randomBytes(32).toString('base64url');
  const DAY_MS = 24 * 60 * 60 * 1000;

  const requestFields = (changes: Record<string, string> = {}) => ({
    client_id: 'remix-runner', runner_name: 'studio-mac', runner_version: '0.1.0', installation_id: uid('install'),
    platform: 'macos-arm64', device: 'Apple M1 Max', memory_gb: '64',
    code_challenge: crypto.createHash('sha256').update(VERIFIER).digest('base64url'), code_challenge_method: 'S256', ...changes,
  });

  async function start(changes: Record<string, string> = {}) {
    const started = await form('/authorize/device', requestFields(changes));
    expect(started.status, started.text).toBe(200);
    const link = new URL(started.body.verification_uri_complete);
    return { deviceCode: started.body.device_code as string, link, requestId: link.searchParams.get('request')! };
  }

  const collect = (deviceCode: string, changes: Record<string, string> = {}) =>
    form('/token', { grant_type: DEVICE_GRANT, client_id: 'remix-runner', device_code: deviceCode, code_verifier: VERIFIER, ...changes });
  const answer = (user: TestUser, requestId: string, action: string, accessDays?: string) =>
    form('/authorize/runner', { request: requestId, action, ...(accessDays && { access_days: accessDays }) }, { Cookie: user.cookie });

  /** Authorizes a machine from start to finish, and returns what it got. */
  async function authorize(user: TestUser, changes: Record<string, string> = {}, accessDays?: string) {
    const { deviceCode, requestId } = await start(changes);
    expect((await answer(user, requestId, 'approve', accessDays)).status).toBe(200);
    const collected = await collect(deviceCode);
    expect(collected.status, collected.text).toBe(200);
    return collected.body as { client_id: string; client_secret: string; access_token: string; client_secret_expires_at: number; runner_name: string };
  }

  async function tokenFor(runner: FakeRunner) {
    const response = await runner.requestToken();
    return { status: response.status, body: await response.json() as { error?: string; error_description?: string; expires_in: number } };
  }

  const clientRow = (clientId: string) => ctx.prisma.oAuthClient.findUniqueOrThrow({ where: { clientId } });
  const endAccess = (clientId: string, at: Date) => ctx.prisma.oAuthClient.update({ where: { clientId }, data: { clientSecretExpiresAt: at } });
  const open = (link: URL, user?: TestUser) => ctx.app.request(link.pathname + link.search, { headers: user ? { Cookie: user.cookie } : {} });

  // The limit counts by address, and every request here comes from the same one.
  beforeEach(() => resetRateLimit({ bucket: 'runner-authorization', keyParts: [''] }));

  test('the user opens the link, authorizes, and the runner goes online with its own credential', async () => {
    const { user, api } = await newUser();
    const installationId = uid('install');
    const { deviceCode, link, requestId } = await start({ installation_id: installationId });
    expect((await collect(deviceCode)).body.error).toBe('authorization_pending');

    const signIn = await open(link);
    expect(signIn.status).toBe(302);
    expect(new URL(signIn.headers.get('location')!).searchParams.get('next')).toBe(link.pathname + link.search);
    const page = await open(link, user);
    expect(page.status).toBe(200);
    expect(page.headers.get('x-frame-options')).toBe('DENY');
    const html = await page.text();
    for (const shown of ['studio-mac', 'Apple M1 Max, 64 GB', user.email]) expect(html).toContain(shown);
    // Opening the page changes nothing.
    expect((await collect(deviceCode)).body.error).toBe('authorization_pending');

    const answered = await answer(user, requestId, 'approve');
    expect(answered.status).toBe(200);
    expect(answered.text).toContain('Runner authorized');
    expect((await api.get('/api/runners')).body.runners).toEqual([]);

    const collected = await collect(deviceCode);
    expect(collected.status).toBe(200);
    expect(collected.headers.get('cache-control')).toBe('no-store');
    expect(collected.body).toMatchObject({ token_type: 'Bearer', scope: 'runner:work', runner_name: 'studio-mac' });
    expect((await api.get('/api/runners')).body.runners).toMatchObject([{ name: 'studio-mac', clientId: collected.body.client_id }]);

    const row = await ctx.prisma.runner.findUniqueOrThrow({ where: { clientId: collected.body.client_id } });
    const runner = new FakeRunner(ctx, row.id, collected.body.client_id, collected.body.client_secret, [IMAGE_MODEL]);
    runner.installationId = installationId;
    runner.token = collected.body.access_token;
    expect((await runner.open()).status).toBe(200);
    await runner.signIn();
    await startJobs(user, api);
    expect(await runner.claim()).toMatchObject({ model: 'minimax-h3-image' });

    // The link and the device code each work once.
    expect((await collect(deviceCode)).body.error).toBe('expired_token');
    expect((await open(link, user)).status).toBe(404);
  });

  test('a declined, expired or unknown request gives nothing', async () => {
    const { user, api } = await newUser();
    const declined = await start();
    expect((await answer(user, declined.requestId, 'deny')).text).toContain('Request declined');
    expect((await answer(user, declined.requestId, 'approve')).status).toBe(404);
    expect((await collect(declined.deviceCode)).body.error).toBe('access_denied');

    const unclear = await start();
    await answer(user, unclear.requestId, '');
    expect((await collect(unclear.deviceCode)).body.error).toBe('access_denied');

    const late = await start();
    await ctx.prisma.runnerAuthorization.update({ where: { requestId: late.requestId }, data: { expiresAt: minutesAgo(1) } });
    expect((await answer(user, late.requestId, 'approve')).status).toBe(404);
    expect((await collect(late.deviceCode)).body.error).toBe('expired_token');
    await ctx.runnerService.cleanUp();
    expect(await ctx.prisma.runnerAuthorization.count({ where: { requestId: late.requestId } })).toBe(0);

    expect((await collect('made-up')).body.error).toBe('expired_token');
    expect((await api.get('/api/runners')).body.runners).toEqual([]);
  });

  test('the link does not give the credential away, and nobody authorizes without signing in', async () => {
    const { user } = await newUser();
    const { deviceCode, requestId } = await start();
    const unsigned = await form('/authorize/runner', { request: requestId, action: 'approve' });
    expect(unsigned.status).toBe(302);
    expect(new URL(unsigned.headers.get('location')!).pathname).toBe('/login');
    await answer(user, requestId, 'approve');
    expect((await collect(requestId)).body.error).toBe('expired_token');
    expect((await collect(deviceCode, { client_id: 'another-app' })).body.error).toBe('unauthorized_client');
    const row = await ctx.prisma.runnerAuthorization.findUniqueOrThrow({ where: { requestId } });
    for (const secret of [deviceCode, VERIFIER]) expect(JSON.stringify(row)).not.toContain(secret);
    // Someone who copied the device code still lacks the verifier, and does not use it up.
    expect((await collect(deviceCode, { code_verifier: crypto.randomBytes(32).toString('base64url') })).body.error).toBe('invalid_grant');
    expect((await collect(deviceCode, { code_verifier: '' })).body.error).toBe('invalid_request');
    expect((await collect(deviceCode)).status).toBe(200);
  });

  test('two requests at once: only one gets the credential', async () => {
    const { user, api } = await newUser();
    const { deviceCode, requestId } = await start();
    await answer(user, requestId, 'approve');
    const statuses = (await Promise.all([collect(deviceCode), collect(deviceCode), collect(deviceCode)])).map(({ status }) => status);
    expect(statuses.sort()).toEqual([200, 400, 400]);
    expect((await api.get('/api/runners')).body.runners).toHaveLength(1);
  });

  test('a machine that is already a runner signs in again as the same one', async () => {
    const { user, api } = await newUser();
    const runner = await FakeRunner.online(ctx, api, 'my-mac');
    const { deviceCode, link, requestId } = await start({ installation_id: runner.installationId, runner_name: 'other-name' });
    expect(await (await open(link, user)).text()).toContain('sign in to your account again');
    await answer(user, requestId, 'approve');
    expect((await collect(deviceCode)).body).toMatchObject({ client_id: runner.clientId, runner_name: 'my-mac' });
    expect((await api.get('/api/runners')).body.runners).toHaveLength(1);
    expect((await runner.requestToken()).status).toBe(401);

    // For anyone else that installation is a new runner.
    const { user: other, api: otherApi } = await newUser();
    const again = await start({ installation_id: runner.installationId });
    await answer(other, again.requestId, 'approve');
    expect((await collect(again.deviceCode)).body.client_id).not.toBe(runner.clientId);
    expect((await otherApi.get('/api/runners')).body.runners).toHaveLength(1);
    expect((await api.get('/api/runners')).body.runners).toHaveLength(1);
  });

  test('the page says why a runner cannot be authorized', async () => {
    const { user, api } = await newUser();
    const { maxRunnersPerUser } = await ctx.runnerService.settings.get();
    const first = await FakeRunner.online(ctx, api, 'first');
    for (let i = 1; i < maxRunnersPerUser; i++) await api.post('/api/runners', { name: `runner-${i}` });
    const full = await start();
    expect(await (await open(full.link, user)).text()).toContain(`at most ${maxRunnersPerUser} runners`);
    expect((await answer(user, full.requestId, 'approve')).status).toBe(409);
    expect((await collect(full.deviceCode)).body.error).toBe('authorization_pending');

    // Signing in again adds no runner, so the limit does not matter.
    const again = await start({ installation_id: first.installationId });
    expect((await answer(user, again.requestId, 'approve')).status).toBe(200);
    await ctx.prisma.runner.update({ where: { id: first.id }, data: { disabled: true } });
    const disabled = await start({ installation_id: first.installationId });
    expect((await answer(user, disabled.requestId, 'approve')).text).toContain('disabled by the administrator');
  });

  test('refuses other clients, bad values and too many requests, and escapes what the machine sends', async () => {
    const { user } = await newUser();
    const bad: Record<string, string>[] = [
      { client_id: 'another-app' }, { runner_name: '<b>x</b>' }, { runner_name: 'a\u0007b' }, { runner_name: 'x'.repeat(101) }, { memory_gb: 'lots' },
      { code_challenge: '' }, { code_challenge_method: 'plain' },
    ];
    for (const changes of bad) {
      const refused = await form('/authorize/device', requestFields(changes));
      expect(refused.body, JSON.stringify(changes)).toMatchObject({ error: 'invalid_request' });
    }
    const quoted = await start({ runner_name: 'a"&b' });
    expect(await (await open(quoted.link, user)).text()).toContain('a&quot;&amp;b');
    for (let i = 1; i < 20; i++) await start();
    expect((await form('/authorize/device', requestFields())).status).toBe(429);
  });

  test('access ends after a month unless the user picks something else', async () => {
    const { user, api } = await newUser();
    const { link } = await start();
    expect(await (await open(link, user)).text()).toMatch(/<option value="30" selected>/);
    for (const [picked, days] of [[undefined, 30], ['7', 7], ['365', 365], ['36500', 30]] as const) {
      const { client_id: clientId, client_secret_expires_at: endsAt } = await authorize(user, {}, picked);
      expect(Math.abs(endsAt * 1000 - (Date.now() + days * DAY_MS)), String(picked)).toBeLessThan(60_000);
      expect(Math.floor((await clientRow(clientId)).clientSecretExpiresAt!.getTime() / 1000)).toBe(endsAt);
      await api.delete(`/api/runners/${(await ctx.prisma.runner.findUniqueOrThrow({ where: { clientId } })).id}`);
    }
    const never = await authorize(user, {}, 'never');
    expect(never.client_secret_expires_at).toBe(0);
    expect((await clientRow(never.client_id)).clientSecretExpiresAt).toBeNull();

    // One added by hand never expires.
    const added = await api.post('/api/runners', { name: 'by-hand' });
    expect((await clientRow(added.body.clientId)).clientSecretExpiresAt).toBeNull();
    expect((await api.get('/api/runners')).body.runners.map((runner: { expiresAt?: number }) => runner.expiresAt ?? null)).toEqual([null, null]);
  });

  test('a runner whose access ended is refused, says so, and works again once renewed', async () => {
    const { user, api } = await newUser();
    const installationId = uid('install');
    const first = await authorize(user, { installation_id: installationId });
    const { id } = await ctx.prisma.runner.findUniqueOrThrow({ where: { clientId: first.client_id } });
    const runner = new FakeRunner(ctx, id, first.client_id, first.client_secret, [IMAGE_MODEL]);
    runner.installationId = installationId;
    await runner.signIn();
    expect((await runner.open()).status).toBe(200);
    expect((await runner.heartbeat()).body.notice).toBeUndefined();

    // Tokens end with the access they were issued for.
    await endAccess(first.client_id, new Date(Date.now() + 10 * 60_000));
    const short = await tokenFor(runner);
    expect(short.body.expires_in).toBeGreaterThan(500);
    expect(short.body.expires_in).toBeLessThanOrEqual(600);
    expect((await runner.heartbeat()).body.notice).toContain('remix-runner register');

    await endAccess(first.client_id, minutesAgo(1));
    expect(await tokenFor(runner)).toMatchObject({ status: 401, body: { error: 'invalid_client', error_description: expect.stringContaining('expired') } });
    const wrong = new FakeRunner(ctx, id, first.client_id, 'wrong', [IMAGE_MODEL]);
    expect((await tokenFor(wrong)).body.error_description).not.toContain('expired');
    expect((await api.get('/api/runners')).body.runners[0]).toMatchObject({ state: 'expired', expiresAt: expect.any(Number) });

    const renewed = await authorize(user, { installation_id: installationId }, '90');
    expect(renewed.client_id).toBe(first.client_id);
    runner.clientSecret = renewed.client_secret;
    expect((await tokenFor(runner)).status).toBe(200);
    expect((await api.get('/api/runners')).body.runners).toMatchObject([{ id, state: expect.not.stringMatching('expired') }]);

    // A secret made by hand has no end.
    expect((await api.post(`/api/runners/${id}/rotate-secret`)).status).toBe(200);
    expect((await clientRow(first.client_id)).clientSecretExpiresAt).toBeNull();
  });

  test('a temporary machine takes over its offline runner, never one that is online', async () => {
    const { user, api } = await newUser();
    const colab = () => ({ installation_id: `temporary-${uid('install')}`, runner_name: 'Google Colab' });
    const mac = await authorize(user);
    const first = await authorize(user, colab());
    const row = await ctx.prisma.runner.findUniqueOrThrow({ where: { clientId: first.client_id } });
    const session = new FakeRunner(ctx, row.id, first.client_id, first.client_secret, [IMAGE_MODEL]);
    session.installationId = row.installationId!;
    await session.signIn();
    expect((await session.open()).status).toBe(200);

    const second = await authorize(user, colab());
    expect(second.client_id).not.toBe(first.client_id);
    await loseContact(row.id);
    const next = colab();
    const { link } = await start(next);
    expect(await (await open(link, user)).text()).toContain('sign in to your account again');
    const third = await authorize(user, next);
    expect([first.client_id, second.client_id]).toContain(third.client_id);
    expect(third.client_id).not.toBe(mac.client_id);
    expect((await api.get('/api/runners')).body.runners).toHaveLength(3);

    // Another user's runner is never taken over.
    const { user: other } = await newUser();
    expect((await authorize(other, colab())).client_id).not.toBe(first.client_id);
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
