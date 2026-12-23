// The small copies of reference images: shown in job rows, and named by
// workflow items an agent pins by storage key.
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createAssistantToolDefinitions } from '../../server/mcp/tool-definitions';
import { createTestApp, uid, type TestApp, type TestClient, type TestUser } from '../support/test-app';

let ctx: TestApp;
let user: TestUser;
let api: TestClient;
/** An uploaded image, with its copies. */
let image: { key: string; thumbnailUrl: string; optimizedUrl: string };
/** An image that was stored without copies. */
let bareKey: string;

beforeAll(async () => {
  ctx = await createTestApp();
  user = await ctx.createUser();
  api = ctx.client(user);
  const png = await sharp({ create: { width: 1200, height: 900, channels: 3, background: '#3366cc' } }).png().toBuffer();
  const res = await api.post('/api/images', { base64: png.toString('base64'), projectId: 'uploads' });
  expect(res.status).toBe(200);
  const base = (res.body.key as string).replace(/\.[^.]+$/, '');
  const copies = await ctx.storage.listObjects(`${base}.`);
  image = {
    key: res.body.key,
    thumbnailUrl: copies.find((key) => key.startsWith(`${base}.thumb.`))!,
    optimizedUrl: copies.find((key) => key.startsWith(`${base}.opt.`))!,
  };
  expect(image).toEqual({ key: expect.any(String), thumbnailUrl: expect.any(String), optimizedUrl: expect.any(String) });
  bareKey = `${user.id}/uploads/${uid('bare')}.png`;
  await ctx.storage.save(bareKey, png);
});
afterAll(async () => { await ctx?.close(); });

const pathOf = (url: string) => decodeURIComponent(new URL(url).pathname);

describe('GET /api/projects/:id/jobs', () => {
  test('sends the thumbnail of each reference image, also when no workflow holds the image any more', async () => {
    const projectId = uid('project');
    await ctx.prisma.project.create({ data: { id: projectId, userId: user.id, name: 'Jobs', type: 'image' } });
    await ctx.prisma.job.createMany({
      data: [
        { projectId, userId: user.id, prompt: 'both', status: 'draft', imageContexts: [image.key, bareKey] },
        { projectId, userId: user.id, prompt: 'none', status: 'draft' },
      ],
    });

    const { status, body } = await api.get(`/api/projects/${projectId}/jobs`);
    expect(status).toBe(200);
    const both = body.find((job: any) => job.prompt === 'both');
    expect(both.imageContexts.map(pathOf)).toEqual([expect.stringContaining(image.key), expect.stringContaining(bareKey)]);
    expect(both.imageContextThumbnails).toEqual([expect.stringContaining(image.thumbnailUrl.split('/').pop()!), null]);
    const loaded = await fetch(both.imageContextThumbnails[0]);
    expect(loaded.status).toBe(200);
    expect(body.find((job: any) => job.prompt === 'none').imageContextThumbnails).toBeUndefined();

    // They are worked out for each answer, so saving a job as it was sent stores nothing new.
    expect((await api.put(`/api/projects/${projectId}`, { jobs: body })).status).toBe(200);
    expect((await ctx.prisma.job.findUniqueOrThrow({ where: { id: both.id } })).imageContexts).toEqual([image.key, bareKey]);
  });
});

describe('MCP workflow items', () => {
  async function call(name: string, input: Record<string, unknown>) {
    const tool = createAssistantToolDefinitions(ctx.toolDeps).find((candidate) => candidate.name === name)!;
    const result = await tool.handler(user.id, input);
    expect(result.isError, result.text).toBeFalsy();
    return result.text;
  }
  const files = (projectId: string) => ctx.prisma.workflowItem.findMany({
    where: { projectId }, orderBy: { order: 'asc' }, select: { value: true, thumbnailUrl: true, optimizedUrl: true },
  });
  const filled = () => ({ value: image.key, thumbnailUrl: image.thumbnailUrl, optimizedUrl: image.optimizedUrl });

  test('a file pinned by its key gets its thumbnail and optimized copy', async () => {
    // The account holds the files through library items, which name no copies.
    const libraryId = uid('library');
    expect((await api.post('/api/libraries', { id: libraryId, name: libraryId, type: 'image' })).status).toBe(201);
    for (const content of [image.key, bareKey]) expect((await api.post(`/api/libraries/${libraryId}/items`, { id: uid('item'), content })).status).toBe(201);

    const name = uid('mcp');
    await call('create_project_with_workflow', {
      name,
      type: 'image',
      workflowItems: [
        { itemType: 'text', value: 'a prompt' },
        { itemType: 'image', value: image.key },
        { itemType: 'image', value: bareKey },
      ],
    });
    const { id: projectId } = await ctx.prisma.project.findFirstOrThrow({ where: { userId: user.id, name } });
    const bare = { value: bareKey, thumbnailUrl: null, optimizedUrl: null };
    expect(await files(projectId)).toEqual([{ value: 'a prompt', thumbnailUrl: null, optimizedUrl: null }, filled(), bare]);

    await call('update_project', {
      projectId,
      workflowItems: [
        { itemType: 'image', value: bareKey },
        { itemType: 'image', value: image.key },
        // A copy the caller names is kept.
        { itemType: 'image', value: image.key, thumbnailUrl: image.optimizedUrl },
      ],
    });
    expect(await files(projectId)).toEqual([bare, filled(), { ...filled(), thumbnailUrl: image.optimizedUrl }]);
  });
});
