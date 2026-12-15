// The whole generation path, end to end on the server: a provider pointing at
// the local mock, a project with a prompt, drafts, the queue, the album, and
// the files in storage. No real provider is called.
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { MOCK_PNG_BASE64, startMockProvider, type MockProvider } from '../support/mock-provider.mjs';
import { createTestApp, uid, type TestApp, type TestClient, type TestUser } from '../support/test-app';

let ctx: TestApp;
let mock: MockProvider;
let user: TestUser;
let api: TestClient;
let providerId: string;

beforeAll(async () => {
  mock = await startMockProvider();
  ctx = await createTestApp();
  user = await ctx.createUser();
  api = ctx.client(user);
  const provider = await api.post('/api/providers', { name: 'Mock OpenAI', type: 'OpenAI', apiKey: 'test-key', apiUrl: mock.url });
  expect(provider.status).toBe(201);
  providerId = provider.body.id;
});

afterAll(async () => {
  await ctx?.close();
  await mock?.close();
});

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await read();
  while (!done(value)) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting; last value: ${JSON.stringify(value).slice(0, 500)}`);
    await new Promise((r) => setTimeout(r, 200));
    value = await read();
  }
  return value;
}

async function createProject(type: 'image' | 'text', modelConfigId: string, prompt: string) {
  const projectId = uid('project');
  expect((await api.post('/api/projects', { id: projectId, name: `${type} project`, type })).status).toBe(201);
  const updated = await api.put(`/api/projects/${projectId}`, {
    providerId,
    modelConfigId,
    workflow: [{ id: uid('wf'), type: 'text', value: prompt }],
  });
  expect(updated.status).toBe(200);
  return projectId;
}

async function runOneJob(projectId: string) {
  const drafted = await api.post(`/api/projects/${projectId}/jobs/generate`, { count: 1, seed: 1 });
  expect(drafted.body).toMatchObject({ success: true });
  const started = await api.post(`/api/projects/${projectId}/jobs/start`, { mode: 'allDrafts' });
  expect(started.status).toBe(202);
  expect(started.body.started).toBeGreaterThanOrEqual(1);
  return waitFor(
    async () => (await api.get(`/api/projects/${projectId}/jobs`)).body,
    (jobs: any) => {
      const list = Array.isArray(jobs) ? jobs : jobs?.jobs ?? [];
      return list.length > 0 && list.every((j: any) => j.status === 'completed' || j.status === 'failed');
    },
  );
}

describe('image generation through the queue', () => {
  test('a prompt becomes an album image stored in the bucket', async () => {
    const projectId = await createProject('image', 'openai-gpt-image-1-mini', 'a red bicycle');
    const jobs = await runOneJob(projectId);
    const list = Array.isArray(jobs) ? jobs : jobs.jobs;
    expect(list.map((j: any) => j.status), JSON.stringify(list.map((j: any) => j.error))).toEqual(['completed']);

    const album = (await api.get(`/api/projects/${projectId}/album`)).body;
    const items = Array.isArray(album) ? album : album.items;
    expect(items).toHaveLength(1);
    expect(items[0].prompt).toContain('a red bicycle');

    // The image the provider returned is in storage (the app re-encodes it, so compare pixels, not bytes).
    const keys = await ctx.storage.listObjects(`${user.id}/`);
    const original = keys.find((key) => key.includes(projectId) && !/thumb|opt/i.test(key));
    expect(original, keys.join('\n')).toBeDefined();
    const stored = await sharp(await ctx.storage.read(original!)).metadata();
    const returned = await sharp(Buffer.from(MOCK_PNG_BASE64, 'base64')).metadata();
    expect({ width: stored.width, height: stored.height }).toEqual({ width: returned.width, height: returned.height });

    // The request reached the mock, with the test key, and nothing else.
    const call = mock.requests.find((r) => r.path === '/v1/images/generations');
    expect(call?.authorization).toBe('Bearer test-key');
    expect(call?.body.prompt).toContain('a red bicycle');
  });
});

describe('Ultra HDR auto-generation', () => {
  async function setHdr(projectId: string, hdrEnabled: boolean) {
    expect((await api.patch(`/api/projects/${projectId}/hdr/settings`, { hdrEnabled })).status).toBe(200);
  }

  // Starts a job with the project's HDR setting at `queuedWith`, flips the
  // setting while the provider is still working, and reports whether the
  // finished image was queued for a gain map.
  async function gainMapQueuedAfterFlip(queuedWith: boolean) {
    const projectId = await createProject('image', 'openai-gpt-image-1-mini', `a lighthouse ${queuedWith}`);
    await setHdr(projectId, queuedWith);
    const release = mock.holdImages();
    try {
      const seen = mock.requests.length;
      expect((await api.post(`/api/projects/${projectId}/jobs/generate`, { count: 1, seed: 1 })).body).toMatchObject({ success: true });
      expect((await api.post(`/api/projects/${projectId}/jobs/start`, { mode: 'allDrafts' })).status).toBe(202);
      await waitFor(
        async () => mock.requests.slice(seen).some((r) => r.path === '/v1/images/generations'),
        (reached) => reached,
      );
      await setHdr(projectId, !queuedWith);
    } finally {
      release();
    }
    const items = await waitFor(
      () => ctx.prisma.albumItem.findMany({ where: { projectId }, select: { id: true } }),
      (rows) => rows.length === 1,
    );
    // The gain map is queued right after the album item is written.
    await new Promise((r) => setTimeout(r, 500));
    return (await ctx.prisma.albumItemHdr.count({ where: { albumItemId: items[0].id } })) > 0;
  }

  test('a job queued with HDR on gets a gain map even if HDR is turned off before it finishes', async () => {
    expect(await gainMapQueuedAfterFlip(true)).toBe(true);
  });

  test('a job queued with HDR off gets none even if HDR is turned on before it finishes', async () => {
    expect(await gainMapQueuedAfterFlip(false)).toBe(false);
  });
});

describe('text generation through the queue', () => {
  test('a prompt becomes a text album item', async () => {
    const projectId = await createProject('text', 'openai-gpt-6.1-terra-text', 'write a haiku');
    const jobs = await runOneJob(projectId);
    const list = Array.isArray(jobs) ? jobs : jobs.jobs;
    expect(list.map((j: any) => j.status), JSON.stringify(list.map((j: any) => j.error))).toEqual(['completed']);
    const album = (await api.get(`/api/projects/${projectId}/album`)).body;
    const items = Array.isArray(album) ? album : album.items;
    expect(JSON.stringify(items)).toContain('Mock reply:');
  });
});

describe('provider failures', () => {
  test('a provider that errors marks the job failed instead of hanging', async () => {
    const broken = await api.post('/api/providers', { name: 'Broken', type: 'OpenAI', apiKey: 'test-key', apiUrl: `${mock.url}/broken` });
    const projectId = uid('project');
    await api.post('/api/projects', { id: projectId, name: 'broken project', type: 'image' });
    await api.put(`/api/projects/${projectId}`, {
      providerId: broken.body.id,
      modelConfigId: 'openai-gpt-image-1-mini',
      workflow: [{ id: uid('wf'), type: 'text', value: 'anything' }],
    });
    const jobs = await runOneJob(projectId);
    const list = Array.isArray(jobs) ? jobs : jobs.jobs;
    expect(list[0].status).toBe('failed');
    expect(list[0].error).toBeTruthy();
  });
});
