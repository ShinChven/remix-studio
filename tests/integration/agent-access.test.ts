// Libraries, projects, project albums and campaigns the user hid from AI agents: no
// tool reaches them, a token that also drives the tools finds nothing, and the
// user's own pages work as before.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { ALBUM_FREE_TOOLS } from '../../server/mcp/agent-access';
import { BatchCompletionWatcher } from '../../server/live/batch-completion-watcher';
import { createAssistantToolDefinitions } from '../../server/mcp/tool-definitions';
import { getJobBatchSnapshot } from '../../server/services/job-batches';
import { createTestApp, uid, type TestApp, type TestClient, type TestUser } from '../support/test-app';

let ctx: TestApp;
let user: TestUser;
let api: TestClient;
let blocked: Awaited<ReturnType<typeof seed>>;
let open: Awaited<ReturnType<typeof seed>>;

beforeAll(async () => { ctx = await createTestApp(); });
afterAll(async () => { await ctx?.close(); });

beforeEach(async () => {
  user = await ctx.createUser();
  api = ctx.client(user);
  blocked = await seed('Secret', true);
  open = await seed('Shared', false);
});

/** A text and an image library, a project with one result, and a campaign with one post. */
async function seed(name: string, isBlocked: boolean) {
  const { prisma } = ctx;
  const textLibrary = await prisma.library.create({ data: { userId: user.id, name: `${name} prompts`, type: 'text', agentBlocked: isBlocked } });
  const textItem = await prisma.libraryItem.create({ data: { libraryId: textLibrary.id, content: `${name} lighthouse prompt`, title: name } });
  const imageLibrary = await prisma.library.create({ data: { userId: user.id, name: `${name} images`, type: 'image', agentBlocked: isBlocked } });
  const projectId = uid('proj');
  const dir = `${user.id}/${projectId}`;
  const files = { library: `${user.id}/${imageLibrary.id}/ref.png`, album: `${dir}/result.png`, post: `${dir}/post.png` };
  for (const key of Object.values(files)) await ctx.storage.save(key, Buffer.from(key));
  const imageItem = await prisma.libraryItem.create({ data: { libraryId: imageLibrary.id, content: files.library } });

  await prisma.project.create({ data: { id: projectId, userId: user.id, name: `${name} project`, type: 'image', albumAgentBlocked: isBlocked } });
  const batch = await prisma.jobBatch.create({ data: { userId: user.id, projectId, totalCount: 1 } });
  const job = await prisma.job.create({
    data: { projectId, userId: user.id, batchId: batch.id, prompt: `${name} job prompt`, status: 'completed', imageUrl: files.album },
  });
  const albumItem = await prisma.albumItem.create({
    data: { projectId, userId: user.id, jobId: job.id, batchId: batch.id, prompt: `${name} job prompt`, imageUrl: files.album },
  });
  const exportTask = await prisma.exportTask.create({ data: { userId: user.id, projectId, status: 'completed' } });

  const campaign = await prisma.campaign.create({ data: { userId: user.id, name: `${name} campaign`, agentBlocked: isBlocked } });
  const post = await prisma.post.create({ data: { userId: user.id, campaignId: campaign.id, textContent: `${name} post`, status: 'draft' } });
  await prisma.postMedia.create({ data: { postId: post.id, sourceUrl: files.post, type: 'image', status: 'ready' } });
  return { name, textLibrary, textItem, imageLibrary, imageItem, projectId, files, batch, albumItem, exportTask, campaign, post };
}

const tools = () => createAssistantToolDefinitions(ctx.toolDeps);

async function run(name: string, input: Record<string, unknown> = {}) {
  const tool = tools().find((entry) => entry.name === name);
  if (!tool) throw new Error(`No tool named ${name}`);
  // The transports fill in the schema's defaults before the handler runs.
  const args = { ...input };
  for (const [key, schema] of Object.entries(tool.inputSchema as Record<string, any>)) {
    if (args[key] === undefined) {
      const parsed = schema.safeParse(undefined);
      if (parsed.success && parsed.data !== undefined) args[key] = parsed.data;
    }
  }
  const result = await tool.handler(user.id, args);
  let body: any = result.text;
  try { body = JSON.parse(result.text); } catch { /* plain text */ }
  return { isError: Boolean(result.isError), text: result.text, body };
}

async function token(scopes: string[]) {
  const res = await api.post('/api/oauth/tokens', { name: `t-${uid()}`, scopes });
  expect(res.status).toBe(201);
  return res.body.token as string;
}

async function expectBlocked(name: string, input: Record<string, unknown>) {
  const result = await run(name, input);
  expect(result, name).toMatchObject({ isError: true, body: { code: 'agent_access_blocked' } });
}

describe('lists and searches', () => {
  test('leave out blocked libraries and campaigns, and count only what they show', async () => {
    const libraries = await run('list_libraries');
    expect(libraries.text).toContain(open.textLibrary.id);
    expect(libraries.text).not.toContain('Secret');
    expect(libraries.body.total).toBe(2);

    const found = await run('search_library_items', { query: 'lighthouse' });
    expect(found.text).toContain(open.textItem.id);
    expect(found.text).not.toContain('Secret');
    expect(found.body.total).toBe(1);

    const campaigns = await run('list_campaigns');
    expect(campaigns.body.map((campaign: { id: string }) => campaign.id)).toEqual([open.campaign.id]);
  });

  test('list the project of a blocked album without its counts', async () => {
    const { body } = await run('list_albums');
    const rows = Object.values(body).find(Array.isArray) as Record<string, unknown>[];
    const hidden = rows.find((row) => Object.values(row).includes(blocked.projectId))!;
    expect(hidden).toMatchObject({ albumBlocked: true });
    expect(hidden).not.toHaveProperty('itemCount');
    expect(hidden).not.toHaveProperty('totalSize');
    const shown = rows.find((row) => Object.values(row).includes(open.projectId))!;
    expect(shown).toMatchObject({ itemCount: 1 });
    expect(shown).not.toHaveProperty('albumBlocked');
  });
});

describe('a tool that names something blocked', () => {
  test('is refused for every tool that takes a library id', async () => {
    const taking = tools().filter((tool) => 'library_id' in tool.inputSchema);
    expect(taking.length).toBeGreaterThan(8);
    for (const tool of taking) await expectBlocked(tool.name, { library_id: blocked.textLibrary.id });
    // Padding does not get an id past the check.
    await expectBlocked('get_library_items', { library_id: ` ${blocked.textLibrary.id} ` });
    expect(await ctx.prisma.libraryItem.findUnique({ where: { id: blocked.textItem.id } })).toMatchObject({ content: 'Secret lighthouse prompt' });
  });

  test('is refused for every tool that takes a project id and reaches the album', async () => {
    const taking = tools().filter((tool) => ('project_id' in tool.inputSchema || 'projectId' in tool.inputSchema) && !ALBUM_FREE_TOOLS.has(tool.name));
    expect(taking.length).toBeGreaterThan(10);
    for (const tool of taking) {
      await expectBlocked(tool.name, 'project_id' in tool.inputSchema ? { project_id: blocked.projectId } : { projectId: blocked.projectId });
    }
  });

  test('is refused for every tool that takes a campaign or post id', async () => {
    const taking = tools().filter((tool) => 'campaignId' in tool.inputSchema || 'postId' in tool.inputSchema);
    expect(taking.length).toBeGreaterThan(8);
    for (const tool of taking) {
      await expectBlocked(tool.name, 'postId' in tool.inputSchema ? { postId: blocked.post.id } : { campaignId: blocked.campaign.id });
    }
    expect(await ctx.prisma.post.findUnique({ where: { id: blocked.post.id } })).toMatchObject({ textContent: 'Secret post' });
  });

  test('is refused by the export tools through a task id alone', async () => {
    await expectBlocked('export_project', { task_id: blocked.exportTask.id });
    await expectBlocked('export_project_album', { task_id: blocked.exportTask.id });
    await expectBlocked('export_album_hdr', { taskId: blocked.exportTask.id });
  });

  test('is refused for ids nested in a list of items', async () => {
    await expectBlocked('preview_watermark', { items: [{ itemId: blocked.imageItem.id, libraryId: blocked.imageLibrary.id }] });
    await expectBlocked('preview_watermark', { items: [{ itemId: blocked.albumItem.id, projectId: blocked.projectId }] });
    await expectBlocked('create_project_with_workflow', { name: 'Copy', workflowItems: [{ itemType: 'library', libraryId: blocked.textLibrary.id }] });
  });

  test('works on what is not blocked', async () => {
    expect((await run('get_library_items', { library_id: open.textLibrary.id })).text).toContain('Shared lighthouse prompt');
    expect((await run('get_album_items', { project_id: open.projectId })).text).toContain(open.albumItem.id);
    expect((await run('list_posts', { campaignId: open.campaign.id })).text).toContain(open.post.id);
  });

  test('keeps another user’s id a plain "not found"', async () => {
    const stranger = await ctx.createUser();
    const foreign = await ctx.prisma.library.create({ data: { userId: stranger.id, name: 'Foreign', type: 'text', agentBlocked: true } });
    const result = await run('get_library_items', { library_id: foreign.id });
    expect(result.isError).toBe(true);
    expect(result.text).not.toContain('agent_access_blocked');
  });
});

test('every tool listed as not reaching the album exists', () => {
  const names = new Set(tools().map((tool) => tool.name));
  expect([...ALBUM_FREE_TOOLS].filter((name) => !names.has(name))).toEqual([]);
});

describe('files', () => {
  test('of blocked places get no URL', async () => {
    const { body } = await run('get_file_urls', { keys: [...Object.values(blocked.files), ...Object.values(open.files)] });
    const text = JSON.stringify(body);
    for (const key of Object.values(open.files)) expect(body.denied.map((entry: { key: string }) => entry.key)).not.toContain(key);
    expect(body.denied.map((entry: { key: string }) => entry.key).sort()).toEqual(Object.values(blocked.files).sort());
    expect(text).toContain('hidden by the user from AI agents');
  });

  test('of blocked places cannot be added to a post', async () => {
    for (const sourceUrl of Object.values(blocked.files)) {
      await expect(run('add_media_to_post', { postId: open.post.id, sourceUrl, type: 'image' })).rejects.toThrow('hidden from AI agents');
    }
    expect(await ctx.prisma.postMedia.count({ where: { postId: open.post.id } })).toBe(1);
  });

  test('also held by an open place stay blocked', async () => {
    await ctx.prisma.libraryItem.create({ data: { libraryId: open.imageLibrary.id, content: blocked.files.library } });
    const { body } = await run('get_file_urls', { keys: [blocked.files.library] });
    expect(body.denied).toHaveLength(1);
  });
});

describe('a project whose album is blocked', () => {
  test('stays open except for its results', async () => {
    const project = await run('get_project', { projectId: blocked.projectId });
    expect(project.isError).toBe(false);
    expect(project.text).toContain('Secret project');
    expect(project.text).not.toContain(blocked.files.album);
    expect((await run('update_project', { projectId: blocked.projectId, name: 'Renamed' })).isError).toBe(false);
    expect((await run('create_project_note', { projectId: blocked.projectId, content: 'A note' })).isError).toBe(false);
  });

  test('keeps the number of its items to itself', async () => {
    for (const name of ['get_project', 'get_project_job_counts']) {
      const hidden = await run(name, { projectId: blocked.projectId });
      expect(hidden.text, name).toContain('"completed": 1');
      expect(hidden.text, name).not.toContain('albumItems');
      expect((await run(name, { projectId: open.projectId })).text, name).toContain('"albumItems": 1');
    }
    expect((await run('get_project', { projectId: blocked.projectId })).body.albumBlocked).toBe(true);
  });

  test('withholds a batch’s results and prompts', async () => {
    const hidden = await getJobBatchSnapshot(ctx.prisma, user.id, blocked.batch.id);
    expect(hidden).toMatchObject({ albumBlocked: true, items: [] });
    expect(JSON.stringify(hidden)).not.toContain('job prompt');
    const shown = await getJobBatchSnapshot(ctx.prisma, user.id, open.batch.id);
    expect(shown!.albumBlocked).toBeUndefined();
    expect(shown!.items).toHaveLength(1);
  });
});

describe('a project hidden as a whole', () => {
  let groupId: string;
  beforeEach(async () => {
    const group = await ctx.prisma.projectGroup.create({ data: { userId: user.id, name: `Group ${uid()}` } });
    groupId = group.id;
    // The album's own switch is off, so only the project's covers it.
    await ctx.prisma.project.update({ where: { id: blocked.projectId }, data: { agentBlocked: true, albumAgentBlocked: false, groupId } });
    await ctx.prisma.project.update({ where: { id: open.projectId }, data: { groupId } });
    for (const { projectId } of [blocked, open]) {
      await ctx.prisma.job.create({ data: { projectId, userId: user.id, prompt: 'broken', status: 'failed' } });
    }
  });
  const failedJobs = (projectId: string) => ctx.prisma.job.count({ where: { projectId, status: 'failed' } });

  test('is refused by every tool that takes a project id', async () => {
    const taking = tools().filter((tool) => 'project_id' in tool.inputSchema || 'projectId' in tool.inputSchema);
    expect(taking.length).toBeGreaterThan(ALBUM_FREE_TOOLS.size + 10);
    for (const tool of taking) {
      await expectBlocked(tool.name, 'project_id' in tool.inputSchema ? { project_id: blocked.projectId } : { projectId: blocked.projectId });
    }
    expect(await ctx.prisma.project.findUnique({ where: { id: blocked.projectId } })).toMatchObject({ name: 'Secret project' });
  });

  test('is refused through its batches and exports', async () => {
    await expectBlocked('get_generation_batch', { batchId: blocked.batch.id });
    await expectBlocked('export_project', { task_id: blocked.exportTask.id });
    expect((await run('get_generation_batch', { batchId: open.batch.id })).isError).toBe(false);
  });

  test('is left out of the project, group and queue lists', async () => {
    const albums = await run('list_albums', { groupId });
    expect(albums.text).toContain(open.projectId);
    expect(albums.text).not.toContain('Secret');
    expect(albums.body.total).toBe(1);

    const groups = await run('list_project_groups');
    expect(groups.body.groups.find((group: { id: string }) => group.id === groupId)).toMatchObject({ projectCount: 1, activeProjectCount: 1 });

    const queue = await run('get_queue_status', { breakdown: 'projects' });
    expect(queue.text).toContain(open.projectId);
    expect(queue.text).not.toContain('Secret');
    expect(queue.body.totalRows).toBe(1);
  });

  test('cannot be put in, taken out of or disbanded with a group', async () => {
    await expectBlocked('create_project_group', { name: 'New group', projectIds: [open.projectId, blocked.projectId] });
    await expectBlocked('update_project_group', { groupId, addProjectIds: [blocked.projectId] });
    await expectBlocked('update_project_group', { groupId, removeProjectIds: [blocked.projectId] });
    await expectBlocked('delete_project_group', { groupId });
    expect(await ctx.prisma.project.findUnique({ where: { id: blocked.projectId } })).toMatchObject({ groupId });

    const renamed = await run('update_project_group', { groupId, name: `Renamed ${uid()}` });
    expect(renamed.body).toMatchObject({ projectIds: [open.projectId], projectCount: 1 });
  });

  test('keeps its failed jobs when an agent clears the rest', async () => {
    const cleared = await run('clear_failed_jobs');
    expect(cleared.body.cleared).toBe(1);
    expect(await failedJobs(open.projectId)).toBe(0);
    expect(await failedJobs(blocked.projectId)).toBe(1);
    // The user's own queue page still clears everything.
    expect((await api.delete('/api/queue-status/failed')).body.cleared).toBe(1);
    expect(await failedJobs(blocked.projectId)).toBe(0);
  });

  test('is not reported to a chat when its generation finishes', async () => {
    const conversation = await ctx.prisma.assistantConversation.create({ data: { userId: user.id, title: 'Chat' } });
    await ctx.prisma.jobBatch.updateMany({
      where: { id: { in: [blocked.batch.id, open.batch.id] } },
      data: { autoResume: true, conversationId: conversation.id },
    });
    const watcher = new BatchCompletionWatcher({ notifyProjectChanged() {} } as any, ctx.prisma, { publishChange() {} } as any);
    const reported: string[] = [];
    watcher.setCompletionHandler(async ({ batch }) => { reported.push(batch.batchId); });
    await watcher.reconcilePendingBatches();
    await expect.poll(() => reported, { timeout: 8000 }).toContain(open.batch.id);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(reported).not.toContain(blocked.batch.id);
  });

  test('gives no URL for its files, but leaves a library file it pins alone', async () => {
    const pinnedOnlyHere = `${user.id}/${blocked.projectId}/pinned.png`;
    await ctx.storage.save(pinnedOnlyHere, Buffer.from('pinned'));
    await ctx.prisma.workflowItem.createMany({
      data: [pinnedOnlyHere, open.files.library].map((value, order) => ({ projectId: blocked.projectId, type: 'image', value, order })),
    });
    const { body } = await run('get_file_urls', { keys: [blocked.files.album, pinnedOnlyHere, open.files.library] });
    expect(body.denied.map((entry: { key: string }) => entry.key).sort()).toEqual([blocked.files.album, pinnedOnlyHere].sort());
  });

  test('is not found through the open API by a token that also drives the MCP tools', async () => {
    const [agent, script] = [await token(['album:read', 'mcp:tools']), await token(['album:read'])];
    const status = async (pat: string) =>
      (await ctx.app.request(`/api/open/albums/${blocked.projectId}`, { headers: { Authorization: `Bearer ${pat}` } })).status;
    expect(await status(agent)).toBe(404);
    expect(await status(script)).toBe(200);
  });

  test('passes the setting on to what is made from it', async () => {
    const itemIds = [blocked.albumItem.id];
    await api.post(`/api/projects/${blocked.projectId}/album/copy-to-library`, { itemIds, version: 'raw', newLibraryName: 'From project' });
    expect(await ctx.prisma.library.findFirst({ where: { userId: user.id, name: 'From project' } })).toMatchObject({ agentBlocked: true });
    await api.post(`/api/projects/${blocked.projectId}/album/copy-to-project`, { itemIds, newProjectName: 'From project' });
    expect(await ctx.prisma.project.findFirst({ where: { userId: user.id, name: 'From project' } })).toMatchObject({ agentBlocked: true });
  });

  test('is shown and changed by the user alone', async () => {
    expect((await api.get(`/api/projects/${blocked.projectId}`)).body).toMatchObject({ agentBlocked: true, albumAgentBlocked: false });
    expect((await api.get('/api/projects?status=all')).body.items.map((project: { id: string }) => project.id)).toContain(blocked.projectId);
    // A save that does not mention the setting leaves it alone.
    await api.put(`/api/projects/${blocked.projectId}`, { name: 'Renamed' });
    await expectBlocked('get_project', { projectId: blocked.projectId });
    await api.put(`/api/projects/${blocked.projectId}`, { agentBlocked: false });
    expect((await run('get_project', { projectId: blocked.projectId })).isError).toBe(false);
    expect((await run('get_album_items', { project_id: blocked.projectId })).isError).toBe(false);
  });
});

describe('a workflow that uses a blocked library', () => {
  let stepId: string;
  beforeEach(async () => {
    const step = await ctx.prisma.workflowItem.create({ data: { projectId: open.projectId, type: 'library', value: blocked.textLibrary.id, order: 0 } });
    stepId = step.id;
  });
  const step = () => ({ id: stepId, itemType: 'library', libraryId: blocked.textLibrary.id });

  test('shows the step but nothing about the library', async () => {
    const project = await run('get_project', { projectId: open.projectId });
    expect(project.text).toContain('"libraryBlocked": true');
    expect(project.text).not.toContain('Secret prompts');
  });

  test('can be edited around the step, but gets no new one', async () => {
    const { body } = await run('get_project', { projectId: open.projectId });
    const kept = await run('update_project', { projectId: open.projectId, workflowHash: body.workflowHash, workflowItems: [step(), { itemType: 'text', value: 'extra' }] });
    expect(kept.isError, kept.text).toBe(false);
    expect(await ctx.prisma.workflowItem.count({ where: { projectId: open.projectId } })).toBe(2);
    await expectBlocked('update_project', { projectId: open.projectId, workflowItems: [step(), { itemType: 'library', libraryId: blocked.imageLibrary.id }] });
  });

  test('cannot be drafted from until the step is off', async () => {
    await expectBlocked('draft_jobs', { projectId: open.projectId, count: 1 });
    expect(await ctx.prisma.job.count({ where: { projectId: open.projectId, status: 'draft' } })).toBe(0);
    await ctx.prisma.workflowItem.update({ where: { id: stepId }, data: { disabled: true } });
    const result = await run('draft_jobs', { projectId: open.projectId, count: 1 });
    expect(result.text).not.toContain('agent_access_blocked');
  });
});

describe('the MCP endpoint', () => {
  async function call(pat: string, name: string, args: Record<string, unknown>) {
    const res = await ctx.app.request('/mcp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${pat}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    expect(res.status).toBe(200);
    const data = (await res.text()).split('\n').find((line) => line.startsWith('data: '));
    return JSON.parse(data!.slice(6)).result;
  }

  test('refuses what is blocked and signs no file of it for the view', async () => {
    const pat = await token(['mcp:tools']);
    const refused = await call(pat, 'get_library_items', { library_id: blocked.textLibrary.id });
    expect(refused.isError).toBe(true);
    expect(JSON.parse(refused.content[0].text).code).toBe('agent_access_blocked');
    // A write is refused, not previewed for confirmation and then run.
    const write = await call(pat, 'update_post_text', { postId: blocked.post.id, textContent: 'Changed' });
    const confirmed = { postId: blocked.post.id, textContent: 'Changed', confirmed: true, confirmationHash: /[0-9a-f]{16,}/.exec(JSON.stringify(write))?.[0] };
    expect(JSON.stringify(await call(pat, 'update_post_text', confirmed))).toContain('agent_access_blocked');
    expect(await ctx.prisma.post.findUnique({ where: { id: blocked.post.id } })).toMatchObject({ textContent: 'Secret post' });

    await ctx.prisma.workflowItem.createMany({
      data: [blocked.files.library, open.files.library].map((value, order) => ({ projectId: open.projectId, type: 'image', value, order })),
    });
    const project = await call(pat, 'get_project', { projectId: open.projectId });
    const urls = JSON.stringify(project._meta);
    expect(urls).toContain(open.files.library);
    expect(urls).not.toContain(blocked.files.library);
  });
});

describe('the open API', () => {
  async function get(pat: string, path: string) {
    const res = await ctx.app.request(path, { headers: { Authorization: `Bearer ${pat}` } });
    return { status: res.status, text: await res.text() };
  }

  test('hides blocked things from a token that also drives the MCP tools', async () => {
    const agent = await token(['library:read', 'album:read', 'mcp:tools']);
    const libraries = await get(agent, '/api/open/libraries');
    expect(libraries.text).toContain(open.textLibrary.id);
    expect(libraries.text).not.toContain(blocked.textLibrary.id);
    const albums = await get(agent, '/api/open/albums');
    expect(albums.text).toContain(open.projectId);
    expect(albums.text).not.toContain(blocked.projectId);
    for (const path of [
      `/api/open/libraries/${blocked.textLibrary.id}`,
      `/api/open/libraries/${blocked.textLibrary.id}/items`,
      `/api/open/libraries/${blocked.textLibrary.id}/items/${blocked.textItem.id}`,
      `/api/open/albums/${blocked.projectId}`,
      `/api/open/albums/${blocked.projectId}/items`,
      `/api/open/albums/${blocked.projectId}/items/${blocked.albumItem.id}`,
    ]) expect((await get(agent, path)).status, path).toBe(404);
    expect((await get(agent, `/api/open/libraries/${open.textLibrary.id}/items`)).status).toBe(200);
  });

  test('leaves a token without the MCP scope unaffected', async () => {
    const script = await token(['library:read', 'album:read']);
    expect((await get(script, '/api/open/libraries')).text).toContain(blocked.textLibrary.id);
    expect((await get(script, `/api/open/libraries/${blocked.textLibrary.id}/items`)).status).toBe(200);
    expect((await get(script, `/api/open/albums/${blocked.projectId}/items`)).status).toBe(200);
  });
});

describe('the setting', () => {
  test('is saved and cleared from the user’s own pages, which stay open', async () => {
    const libraryId = uid('lib');
    expect((await api.post('/api/libraries', { id: libraryId, name: 'New', type: 'text', agentBlocked: true })).status).toBeLessThan(300);
    expect((await api.get(`/api/libraries/${libraryId}`)).body.agentBlocked).toBe(true);
    await expectBlocked('get_library_items', { library_id: libraryId });
    // A save that does not mention the setting leaves it alone.
    expect((await api.put(`/api/libraries/${libraryId}`, { name: 'Renamed' })).status).toBe(200);
    expect((await api.get(`/api/libraries/${libraryId}`)).body).toMatchObject({ name: 'Renamed', agentBlocked: true });
    await api.put(`/api/libraries/${libraryId}`, { agentBlocked: false });
    expect((await run('get_library_items', { library_id: libraryId })).isError).toBe(false);

    const projectId = uid('proj');
    expect((await api.post('/api/projects', { id: projectId, name: 'New', type: 'image', workflow: [], jobs: [], album: [], albumAgentBlocked: true })).status).toBeLessThan(300);
    expect((await api.get(`/api/projects/${projectId}`)).body.albumAgentBlocked).toBe(true);
    await api.put(`/api/projects/${projectId}`, { name: 'Renamed' });
    await expectBlocked('get_album_items', { project_id: projectId });
    await api.put(`/api/projects/${projectId}`, { albumAgentBlocked: false });
    expect((await run('get_album_items', { project_id: projectId })).isError).toBe(false);

    const created = await api.post('/api/campaigns', { name: 'New', agentBlocked: true });
    expect(created.status).toBeLessThan(300);
    expect((await api.get(`/api/campaigns/${created.body.id}`)).body.agentBlocked).toBe(true);
    await api.put(`/api/campaigns/${created.body.id}`, { name: 'Renamed' });
    await expectBlocked('list_posts', { campaignId: created.body.id });
    await api.put(`/api/campaigns/${created.body.id}`, { agentBlocked: false });
    expect((await run('list_posts', { campaignId: created.body.id })).isError).toBe(false);

    expect((await api.get(`/api/projects/${blocked.projectId}/album`)).status).toBe(200);
    expect((await api.get(`/api/campaigns/${blocked.campaign.id}`)).body.posts).toHaveLength(1);
  });

  test('cannot be changed by a tool', async () => {
    for (const tool of tools()) expect(JSON.stringify(Object.keys(tool.inputSchema)), tool.name).not.toMatch(/agentBlocked|albumAgentBlocked/i);
    await run('update_project', { projectId: blocked.projectId, name: 'Still blocked', albumAgentBlocked: false });
    expect(await ctx.prisma.project.findUnique({ where: { id: blocked.projectId } })).toMatchObject({ name: 'Still blocked', albumAgentBlocked: true });
  });

  test('carries over to a library or project made from a blocked album', async () => {
    const itemIds = [blocked.albumItem.id];
    const library = await api.post(`/api/projects/${blocked.projectId}/album/copy-to-library`, { itemIds, version: 'raw', newLibraryName: 'From album' });
    expect(library.status, library.text).toBeLessThan(300);
    expect(await ctx.prisma.library.findFirst({ where: { userId: user.id, name: 'From album' } })).toMatchObject({ agentBlocked: true });
    const project = await api.post(`/api/projects/${blocked.projectId}/album/copy-to-project`, { itemIds, newProjectName: 'From album' });
    expect(project.status, project.text).toBeLessThan(300);
    expect(await ctx.prisma.project.findFirst({ where: { userId: user.id, name: 'From album' } })).toMatchObject({ albumAgentBlocked: true });
  });

  test('carries over to a copy of a library', async () => {
    const copy = await api.post(`/api/libraries/${blocked.textLibrary.id}/duplicate`, { name: 'Copy' });
    expect(copy.status).toBeLessThan(300);
    expect(await ctx.prisma.library.findFirst({ where: { userId: user.id, name: 'Copy' } })).toMatchObject({ agentBlocked: true });
  });
});
