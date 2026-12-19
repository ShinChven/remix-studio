// Projects in the recycle bin: deleting puts a project there whole, every
// other way in finds nothing, and it comes back or goes for good from the bin.
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { MediaCatalog } from '../../server/media-share/catalog';
import { createAssistantToolDefinitions } from '../../server/mcp/tool-definitions';
import { createTestApp, uid, type TestApp, type TestClient, type TestUser } from '../support/test-app';

let ctx: TestApp;
let user: TestUser;
let api: TestClient;
let pat: string;

beforeAll(async () => {
  ctx = await createTestApp();
  user = await ctx.createUser();
  api = ctx.client(user);
  const token = await api.post('/api/oauth/tokens', { name: 'project-trash', scopes: ['album:read', 'album:write'] });
  expect(token.status).toBe(201);
  pat = token.body.token;
});
afterAll(async () => { await ctx?.close(); });

const bytes = (label: string) => Buffer.from(`file:${label}`);

/** A project with a finished item, a queued job, a draft and an album item already in the bin. */
async function seedProject(name = 'Binned') {
  const id = uid('proj');
  await ctx.prisma.project.create({ data: { id, userId: user.id, name, type: 'image' } });
  const dir = `${user.id}/${id}`;
  const keys = { result: `${dir}/result.png`, thumb: `${dir}/result.thumb.jpg`, trashed: `${dir}/trashed.png` };
  for (const key of Object.values(keys)) await ctx.storage.save(key, bytes(key));
  const completed = await ctx.prisma.job.create({ data: { projectId: id, userId: user.id, prompt: 'done', status: 'completed', imageUrl: keys.result } });
  const pending = await ctx.prisma.job.create({ data: { projectId: id, userId: user.id, prompt: 'queued', status: 'pending' } });
  const draft = await ctx.prisma.job.create({ data: { projectId: id, userId: user.id, prompt: 'draft', status: 'draft' } });
  const item = await ctx.prisma.albumItem.create({
    data: { projectId: id, userId: user.id, jobId: completed.id, prompt: 'done', imageUrl: keys.result, thumbnailUrl: keys.thumb, size: 100n, thumbnailSize: 10n },
  });
  const trashed = await ctx.prisma.trashItem.create({ data: { userId: user.id, projectId: id, projectName: name, imageUrl: keys.trashed, size: 7n } });
  return { id, keys, completed, pending, draft, item, trashed };
}

async function exists(key: string) {
  return (await ctx.storage.listObjects(key)).includes(key);
}

/** Every route of a project's own, with its project id filled in and any other part made up. */
function projectRoutes(projectId: string) {
  const seen = new Set<string>();
  const routes: { method: string; path: string }[] = [];
  for (const route of ctx.app.routes) {
    if (route.method === 'ALL') continue;
    const match = route.path.match(/^\/api\/(projects|open\/albums)\/:([A-Za-z]+)(\/.*)?$/);
    if (!match) continue;
    const rest = (match[3] ?? '').replace(/:[A-Za-z]+/g, 'x').replace(/\*/g, 'x');
    const path = `/api/${match[1]}/${projectId}${rest}`;
    const key = `${route.method} ${path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    routes.push({ method: route.method, path });
  }
  return routes;
}

async function request(method: string, path: string) {
  if (!path.startsWith('/api/open/')) return api.request(method, path, method === 'GET' ? undefined : {});
  const res = await ctx.app.request(path, {
    method,
    headers: { Authorization: `Bearer ${pat}`, 'Content-Type': 'application/json' },
    ...(method === 'GET' ? {} : { body: '{}' }),
  });
  return { status: res.status };
}

describe('DELETE /api/projects/:id', () => {
  test('puts the project in the bin with its rows and files, and its queued jobs back to drafts', async () => {
    const seed = await seedProject();
    const res = await api.delete(`/api/projects/${seed.id}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, inTrash: true });

    const row = await ctx.prisma.project.findUnique({ where: { id: seed.id } });
    expect(row?.deletedAt).toBeInstanceOf(Date);
    expect(await ctx.prisma.albumItem.count({ where: { projectId: seed.id } })).toBe(1);
    expect(await ctx.prisma.trashItem.count({ where: { projectId: seed.id } })).toBe(1);
    expect((await ctx.prisma.job.findUnique({ where: { id: seed.pending.id } }))?.status).toBe('draft');
    expect((await ctx.prisma.job.findUnique({ where: { id: seed.completed.id } }))?.status).toBe('completed');
    for (const key of Object.values(seed.keys)) expect(await exists(key)).toBe(true);

    // A second delete finds nothing to delete.
    expect((await api.delete(`/api/projects/${seed.id}`)).status).toBe(404);
  });
});

describe('a project in the bin', () => {
  let binned: Awaited<ReturnType<typeof seedProject>>;
  let live: Awaited<ReturnType<typeof seedProject>>;

  beforeAll(async () => {
    binned = await seedProject('In the bin');
    live = await seedProject('Still here');
    expect((await api.delete(`/api/projects/${binned.id}`)).status).toBe(200);
  });

  test('answers "not found" on every route of its own, REST and Open API alike', async () => {
    const routes = projectRoutes(binned.id);
    // Enough of them that a guard missing from one router would show.
    expect(routes.length).toBeGreaterThan(40);
    const answered: string[] = [];
    for (const route of routes) {
      const res = await request(route.method, route.path);
      if (res.status !== 404) answered.push(`${route.method} ${route.path} → ${res.status}`);
    }
    expect(answered).toEqual([]);
  });

  test('leaves a project outside the bin reachable', async () => {
    expect((await api.get(`/api/projects/${live.id}`)).status).toBe(200);
    expect((await api.get(`/api/projects/${live.id}/album`)).status).toBe(200);
    const open = await ctx.app.request(`/api/open/albums/${live.id}`, { headers: { Authorization: `Bearer ${pat}` } });
    expect(open.status).toBe(200);
  });

  test('is left out of the project list and the media catalog', async () => {
    const list = await api.get('/api/projects?status=all&limit=500');
    const ids = list.body.items.map((project: { id: string }) => project.id);
    expect(ids).toContain(live.id);
    expect(ids).not.toContain(binned.id);

    const catalog = new MediaCatalog(ctx.prisma);
    const scoped = await catalog.projectIdsInScope(user.id, null, 'all');
    expect(scoped).toContain(live.id);
    expect(scoped).not.toContain(binned.id);
  });

  test('is not found by any MCP or assistant tool that takes a project id', async () => {
    const tools = createAssistantToolDefinitions(ctx.toolDeps).filter((tool) => 'project_id' in tool.inputSchema || 'projectId' in tool.inputSchema);
    expect(tools.length).toBeGreaterThan(10);
    const answered: string[] = [];
    for (const tool of tools) {
      const result = await tool.handler(user.id, { project_id: binned.id, projectId: binned.id });
      if (!result.isError || !result.text.includes('not found')) answered.push(`${tool.name}: ${result.text.slice(0, 80)}`);
    }
    expect(answered).toEqual([]);
  });

  test('keeps its files out of the orphan scan and its bytes under the bin', async () => {
    const res = await api.get('/api/storage/analysis?includeProjects=true');
    expect(res.status).toBe(200);
    const projectIds = res.body.projects.map((project: { id: string }) => project.id);
    expect(projectIds).not.toContain(binned.id);
    const trash = res.body.categories.find((category: { id: string }) => category.id === 'trash');
    // Its album item (110 bytes) and the two items in the bin (7 bytes each).
    expect(trash.size).toBeGreaterThanOrEqual(110 + 7 + 7);
  });

  test('is listed in the bin, and its items there wait for it', async () => {
    const projects = await api.get('/api/trash/projects');
    expect(projects.status).toBe(200);
    const entry = projects.body.find((project: { id: string }) => project.id === binned.id);
    expect(entry).toMatchObject({ name: 'In the bin', albumCount: 1, trashItemCount: 1 });
    expect(entry.totalSize).toBeGreaterThanOrEqual(117);

    const items = await api.get('/api/trash');
    const waiting = items.body.find((item: { id: string }) => item.id === binned.trashed.id);
    expect(waiting).toMatchObject({ projectExists: true, projectInTrash: true });
    expect((await api.post(`/api/trash/${binned.trashed.id}/restore`)).status).toBe(409);
    expect((await api.post('/api/trash/restore-batch', { ids: [binned.trashed.id] })).body).toMatchObject({ success: true, skipped: 1 });
    expect(await ctx.prisma.trashItem.count({ where: { id: binned.trashed.id } })).toBe(1);
  });
});

describe('POST /api/trash/projects/restore', () => {
  test('brings the project back as it was, its queued jobs left as drafts', async () => {
    const seed = await seedProject();
    await api.delete(`/api/projects/${seed.id}`);
    const res = await api.post('/api/trash/projects/restore', { ids: [seed.id] });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ count: 1, ids: [seed.id] });

    expect((await api.get(`/api/projects/${seed.id}`)).status).toBe(200);
    expect((await ctx.prisma.project.findUnique({ where: { id: seed.id } }))?.deletedAt).toBeNull();
    expect((await ctx.prisma.job.findUnique({ where: { id: seed.pending.id } }))?.status).toBe('draft');
    // Its item in the bin can go back now.
    expect((await api.post(`/api/trash/${seed.trashed.id}/restore`)).status).toBe(200);
    expect(await ctx.prisma.albumItem.count({ where: { projectId: seed.id } })).toBe(2);
  });

  test('restores only projects of the user that are in the bin', async () => {
    const other = await ctx.createUser();
    const theirs = uid('proj');
    await ctx.prisma.project.create({ data: { id: theirs, userId: other.id, name: 'Theirs', deletedAt: new Date() } });
    const res = await api.post('/api/trash/projects/restore', { ids: [theirs] });
    expect(res.body).toMatchObject({ count: 0 });
    expect((await ctx.prisma.project.findUnique({ where: { id: theirs } }))?.deletedAt).toBeInstanceOf(Date);
  });
});

describe('deleting a project in the bin for good', () => {
  test('DELETE /api/trash/projects/batch removes the project, its files and its items in the bin', async () => {
    const seed = await seedProject();
    await api.delete(`/api/projects/${seed.id}`);
    const res = await api.delete('/api/trash/projects/batch', { ids: [seed.id] });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ count: 1 });

    expect(await ctx.prisma.project.count({ where: { id: seed.id } })).toBe(0);
    expect(await ctx.prisma.trashItem.count({ where: { projectId: seed.id } })).toBe(0);
    for (const key of Object.values(seed.keys)) expect(await exists(key)).toBe(false);
  });

  test('leaves a project outside the bin alone', async () => {
    const seed = await seedProject();
    const res = await api.delete('/api/trash/projects/batch', { ids: [seed.id] });
    expect(res.body).toMatchObject({ count: 0 });
    expect(await ctx.prisma.project.count({ where: { id: seed.id } })).toBe(1);
    expect((await api.delete(`/api/trash/projects/${seed.id}`)).status).toBe(404);
  });

  test('emptying the bin takes the projects in it too', async () => {
    const binnedSeed = await seedProject();
    const liveSeed = await seedProject();
    await api.delete(`/api/projects/${binnedSeed.id}`);
    expect((await api.delete('/api/trash/empty')).status).toBe(200);

    expect(await ctx.prisma.project.count({ where: { id: binnedSeed.id } })).toBe(0);
    expect(await exists(binnedSeed.keys.result)).toBe(false);
    expect(await ctx.prisma.project.count({ where: { id: liveSeed.id } })).toBe(1);
    expect(await exists(liveSeed.keys.result)).toBe(true);
    expect((await api.get('/api/trash/projects')).body).toEqual([]);
  });
});
