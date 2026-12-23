// What the Queue Monitor reads: counts for everything, but only a page of jobs
// at a time, however many failed ones have piled up.
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createAssistantToolDefinitions } from '../../server/mcp/tool-definitions';
import type { QueueMonitorJob, QueueMonitorJobPage, QueueMonitorStatus } from '../../src/types';
import { createTestApp, uid, type TestApp, type TestClient, type TestUser } from '../support/test-app';

const FAILED = 60;
const START = Date.UTC(2026, 0, 1);

let ctx: TestApp;
let user: TestUser;
let api: TestClient;
let providerId: string;
let otherProviderId: string;
/** 60 failed jobs and three unfinished ones, all of the project's provider. */
let busy: string;
/** Two failed jobs: one names the other provider, one names none. */
let mixed: string;
let binned: string;

async function createProvider(name: string) {
  const res = await api.post('/api/providers', { name, type: 'OpenAI', apiKey: 'test-key' });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

async function createProject(name: string, more: { deletedAt?: Date } = {}) {
  const id = uid('proj');
  await ctx.prisma.project.create({ data: { id, userId: user.id, name, type: 'image', providerId, ...more } });
  return id;
}

const job = (projectId: string, prompt: string, status: string, minute: number, more: object = {}) => ({
  id: uid('job'), projectId, userId: user.id, prompt, status, providerId, createdAt: new Date(START + minute * 60_000), ...more,
});

beforeAll(async () => {
  ctx = await createTestApp();
  user = await ctx.createUser();
  api = ctx.client(user);
  providerId = await createProvider('Main');
  otherProviderId = await createProvider('Other');
  busy = await createProject('Busy');
  mixed = await createProject('Mixed');
  binned = await createProject('Binned', { deletedAt: new Date() });

  await ctx.prisma.job.createMany({
    data: [
      ...Array.from({ length: FAILED }, (_, n) => job(busy, `failed ${n}`, 'failed', n, { error: 'No luck', workflowSnapshot: [{ type: 'text', value: 'big' }] })),
      // Unfinished jobs older than every failed one, and out of order.
      job(busy, 'waiting 2', 'pending', -1),
      job(busy, 'waiting 1', 'pending', -2),
      job(busy, 'remote', 'processing', -3, { taskId: 'task-1' }),
      job(busy, 'finished', 'completed', 500),
      job(busy, 'a draft', 'draft', 500),
      job(mixed, 'other provider', 'failed', 100, { providerId: otherProviderId }),
      job(mixed, 'no provider', 'failed', 101, { providerId: null }),
      job(binned, 'in the bin', 'failed', 200),
    ],
  });
});
afterAll(async () => { await ctx?.close(); });

const newestFailed = (from: number, to: number) => Array.from({ length: to - from }, (_, n) => `failed ${FAILED - 1 - from - n}`);
const prompts = (jobs: QueueMonitorJob[]) => jobs.map((item) => item.prompt);

async function monitor(view: string): Promise<QueueMonitorStatus> {
  const res = await api.get(`/api/queue-status?view=${view}`);
  expect(res.status).toBe(200);
  return res.body;
}

async function page(query: string, client = api): Promise<QueueMonitorJobPage> {
  const res = await client.get(`/api/queue-status/jobs?${query}`);
  expect(res.status).toBe(200);
  return res.body;
}

describe('GET /api/queue-status', () => {
  test('counts every job of a project but sends one page, unfinished jobs first', async () => {
    const status = await monitor('projects');
    expect(status.totals).toMatchObject({ projects: 2, providers: 2, pendingJobs: 2, processingJobs: 1, failedJobs: FAILED + 2, waitingJobs: 2, detachedJobs: 1, runningJobs: 0, queuedJobs: 0 });

    const items = status.projects;
    expect(items.map((item) => item.name)).toEqual(['Busy', 'Mixed']);
    expect(items[0]).toMatchObject({ id: busy, providerId, providerName: 'Main', pendingJobs: 2, processingJobs: 1, failedJobs: FAILED, latestJobAt: START + (FAILED - 1) * 60_000 });
    expect(prompts(items[0].jobs)).toEqual(['remote', 'waiting 1', 'waiting 2', ...newestFailed(0, 22)]);
    expect(items[0].jobs[0]).toMatchObject({ queueState: 'detached', taskId: 'task-1', projectName: 'Busy', providerName: 'Main' });
    expect(items[0].jobs[3]).toMatchObject({ queueState: 'failed', error: 'No luck' });
    expect(items[0].jobs[3]).not.toHaveProperty('workflowSnapshot');
    expect(prompts(items[1].jobs)).toEqual(['no provider', 'other provider']);
  });

  test('a job that names no provider counts for its project\'s', async () => {
    const items = (await monitor('providers')).providers;
    const main = items.find((item) => item.id === providerId)!;
    expect(main).toMatchObject({ pendingJobs: 2, processingJobs: 1, failedJobs: FAILED + 1, waitingJobs: 2, detachedJobs: 1 });
    expect(prompts(main.jobs)).toEqual(['remote', 'waiting 1', 'waiting 2', 'no provider', ...newestFailed(0, 21)]);
    expect(prompts(items.find((item) => item.id === otherProviderId)!.jobs)).toEqual(['other provider']);
  });

  test('the MCP tool reports the same counts', async () => {
    const tool = createAssistantToolDefinitions(ctx.toolDeps).find((candidate) => candidate.name === 'get_queue_status')!;
    const { totals } = JSON.parse((await tool.handler(user.id, {})).text);
    expect(totals).toMatchObject({ projects: 2, providers: 2, running: 1, detached: 1, queued: 2, pending: 2, failed: FAILED + 2 });
  });
});

describe('GET /api/queue-status/jobs', () => {
  test('pages through a project\'s jobs, each one once', async () => {
    const pages = await Promise.all([1, 2, 3].map((n) => page(`projectId=${busy}&page=${n}`)));
    expect(pages.map(({ total, page: current, pages: count }) => ({ total, current, count })))
      .toEqual([1, 2, 3].map((current) => ({ total: FAILED + 3, current, count: 3 })));
    expect(pages.flatMap((entry) => prompts(entry.items))).toEqual(['remote', 'waiting 1', 'waiting 2', ...newestFailed(0, FAILED)]);
  });

  test('the first page is the one the overview sends', async () => {
    const [projects, providers] = await Promise.all([monitor('projects'), monitor('providers')]);
    for (const project of projects.projects) expect((await page(`projectId=${project.id}`)).items).toEqual(project.jobs);
    for (const provider of providers.providers) expect((await page(`providerId=${provider.id}`)).items).toEqual(provider.jobs);
  });

  test('a page past the end is the last one', async () => {
    expect(await page(`projectId=${busy}&page=99`)).toMatchObject({ page: 3, pages: 3 });
    expect(await page(`projectId=${busy}&page=nonsense`)).toMatchObject({ page: 1 });
    expect(await page(`projectId=${binned}`)).toEqual({ items: [], total: 0, page: 1, pages: 1 });
  });

  test('takes exactly one of projectId and providerId', async () => {
    expect((await api.get('/api/queue-status/jobs')).status).toBe(400);
    expect((await api.get(`/api/queue-status/jobs?projectId=${busy}&providerId=${providerId}`)).status).toBe(400);
  });

  test('shows nothing of another account', async () => {
    const stranger = ctx.client(await ctx.createUser());
    expect((await page(`projectId=${busy}`, stranger)).total).toBe(0);
    expect((await page(`providerId=${providerId}`, stranger)).total).toBe(0);
  });
});

test('clearing a provider\'s failed jobs includes the ones that name no provider', async () => {
  const res = await api.delete(`/api/queue-status/failed?providerId=${otherProviderId}`);
  expect(res).toMatchObject({ status: 200, body: { cleared: 1 } });
  expect((await page(`projectId=${mixed}`)).items.map((item) => item.prompt)).toEqual(['no provider']);
  expect((await api.delete(`/api/queue-status/failed?projectId=${mixed}`)).body.cleared).toBe(1);
  expect((await monitor('projects')).totals).toMatchObject({ projects: 1, failedJobs: FAILED });
});
