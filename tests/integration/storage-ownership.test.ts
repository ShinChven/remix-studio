// Files belong to the account that stored them. A record that names a file is
// enough to read it and to delete it, so a key from another account must be
// refused wherever a record can be saved.
import { ZipArchive } from 'archiver';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { createAssistantToolDefinitions } from '../../server/mcp/tool-definitions';
import { ProjectImportManager } from '../../server/queue/project-import-manager';
import { ForeignFileError } from '../../server/utils/storage-ownership';
import { MOCK_PNG_BASE64 } from '../support/mock-provider.mjs';
import { createTestApp, uid, type TestApp, type TestClient, type TestUser } from '../support/test-app';

let ctx: TestApp;
let user: TestUser;
let api: TestClient;
/** Another account's image. */
let foreignKey: string;
/** The user's own image. */
let ownKey: string;

async function upload(client: TestClient): Promise<string> {
  const res = await client.post('/api/images', { base64: MOCK_PNG_BASE64, projectId: 'uploads' });
  expect(res.status).toBe(200);
  return res.body.key;
}

beforeAll(async () => {
  ctx = await createTestApp();
  user = await ctx.createUser();
  api = ctx.client(user);
  ownKey = await upload(api);
  foreignKey = await upload(ctx.client(await ctx.createUser()));
});
afterAll(async () => { await ctx?.close(); });

function expectRefused(res: { status: number; body: any }) {
  expect({ status: res.status, code: res.body?.code }).toEqual({ status: 403, code: 'foreign_file' });
}

async function createLibrary(type: string) {
  const id = uid('library');
  expect((await api.post('/api/libraries', { id, name: id, type })).status).toBe(201);
  return id;
}

async function createProject(type = 'image') {
  const id = uid('project');
  expect((await api.post('/api/projects', { id, name: id, type })).status).toBe(201);
  return id;
}

/** Every way to write another account's key that reads back as that key. */
async function disguises() {
  const signed = await ctx.storage.getPresignedUrl(foreignKey);
  const nested = new URL(signed);
  nested.pathname = `/${ctx.storage.getBucketName()}/${encodeURIComponent(signed)}`;
  return [foreignKey, signed, nested.toString(), `${user.id}/../${foreignKey}`];
}

describe('library items', () => {
  test('another account\'s file is refused, however it is written', async () => {
    const id = await createLibrary('image');
    for (const content of await disguises()) {
      expectRefused(await api.post(`/api/libraries/${id}/items`, { id: uid('item'), content }));
    }
    expectRefused(await api.post(`/api/libraries/${id}/items`, { id: uid('item'), content: ownKey, thumbnailUrl: foreignKey }));
    expectRefused(await api.post(`/api/libraries/${id}/items`, { id: uid('item'), content: ownKey, optimizedUrl: foreignKey }));
    expectRefused(await api.post(`/api/libraries/${id}/items/batch`, [{ id: uid('item'), content: ownKey }, { id: uid('item'), content: foreignKey }]));
    expect(await ctx.prisma.libraryItem.count({ where: { libraryId: id } })).toBe(0);
  });

  test('the user\'s own files, links and data URLs are accepted', async () => {
    const id = await createLibrary('image');
    const values = [ownKey, await ctx.storage.getPresignedUrl(ownKey), 'https://example.com/picture.png', `data:image/png;base64,${MOCK_PNG_BASE64}`];
    for (const content of values) {
      expect((await api.post(`/api/libraries/${id}/items`, { id: uid('item'), content })).status).toBe(201);
    }
  });

  test('an item cannot be changed to another account\'s file', async () => {
    const id = await createLibrary('image');
    const item = uid('item');
    await api.post(`/api/libraries/${id}/items`, { id: item, content: ownKey });
    expectRefused(await api.put(`/api/libraries/${id}/items/${item}`, { content: foreignKey }));
    await expect(ctx.repository.updateLibraryItem(user.id, id, item, { thumbnailUrl: foreignKey })).rejects.toThrow(ForeignFileError);
    expect((await api.put(`/api/libraries/${id}/items/${item}`, { title: 'Renamed' })).status).toBe(200);
    expect(await ctx.prisma.libraryItem.findUnique({ where: { id: item } })).toMatchObject({ content: ownKey, thumbnailUrl: null, title: 'Renamed' });
  });

  test('text that looks like a key stays text', async () => {
    const id = await createLibrary('text');
    const item = uid('item');
    expect((await api.post(`/api/libraries/${id}/items`, { id: item, content: foreignKey })).status).toBe(201);

    // The library cannot start reading its text as files…
    expect(await api.put(`/api/libraries/${id}`, { type: 'image' })).toMatchObject({ status: 409, body: { code: 'library_not_empty' } });
    expect((await api.put(`/api/libraries/${id}`, { name: 'Renamed', type: 'text' })).status).toBe(200);

    // …nor can the text come back from the bin into one that does…
    expect((await api.delete(`/api/libraries/${id}/items/${item}`)).status).toBe(200);
    expect((await api.put(`/api/libraries/${id}`, { type: 'image' })).status).toBe(200);
    expect((await api.post('/api/library-trash/restore', { ids: [item] })).body.count).toBe(0);
    expect(await ctx.prisma.libraryItem.count({ where: { libraryId: id } })).toBe(0);

    // …until it holds text again.
    expect((await api.put(`/api/libraries/${id}`, { type: 'text' })).status).toBe(200);
    expect((await api.post('/api/library-trash/restore', { ids: [item] })).body.count).toBe(1);
  });

  test('a text library changes type only when it is empty, whatever its items hold', async () => {
    for (const content of ['https://example.com/picture.png', `data:image/png;base64,${MOCK_PNG_BASE64}`, ownKey]) {
      const id = await createLibrary('text');
      const item = uid('item');
      expect((await api.post(`/api/libraries/${id}/items`, { id: item, content })).status).toBe(201);
      expect(await api.put(`/api/libraries/${id}`, { type: 'image' })).toMatchObject({ status: 409, body: { code: 'library_not_empty' } });
      expect((await api.delete(`/api/libraries/${id}/items/${item}`)).status).toBe(200);
      expect((await api.put(`/api/libraries/${id}`, { type: 'image' })).status).toBe(200);
    }
  });

  test('a type change racing with a new text never leaves the text as a file', async () => {
    for (let round = 0; round < 10; round += 1) {
      const id = await createLibrary('text');
      await Promise.all([
        api.post(`/api/libraries/${id}/items`, { id: uid('item'), content: foreignKey }),
        api.put(`/api/libraries/${id}`, { type: 'image' }),
      ]);
      const library = await ctx.prisma.library.findUniqueOrThrow({ where: { id }, include: { items: true } });
      expect(library.type === 'image' && library.items.length > 0).toBe(false);
    }
  });

  test('a file link is not given for text that matches a key', async () => {
    const id = await createLibrary('text');
    await api.post(`/api/libraries/${id}/items`, { id: uid('item'), content: foreignKey });
    const tool = createAssistantToolDefinitions(ctx.toolDeps).find((candidate) => candidate.name === 'get_file_urls')!;
    const result = JSON.parse((await tool.handler(user.id, { keys: [foreignKey], expires_in: 600, download: false })).text);
    expect(result.urls).toEqual([]);
    expect(result.denied.map((entry: { key: string }) => entry.key)).toEqual([foreignKey]);
  });
});

describe('projects', () => {
  const step = (type: string, value: string, more = {}) => ({ id: uid('step'), type, value, order: 0, ...more });

  test('a workflow cannot name another account\'s file', async () => {
    const id = await createProject();
    for (const value of await disguises()) {
      expectRefused(await api.put(`/api/projects/${id}`, { name: 'Changed', workflow: [step('image', value)] }));
    }
    expectRefused(await api.put(`/api/projects/${id}`, { workflow: [step('image', ownKey, { thumbnailUrl: foreignKey })] }));
    expectRefused(await api.post('/api/projects', { id: uid('project'), name: 'New', type: 'image', workflow: [step('video', foreignKey)] }));

    // A refused save changes nothing.
    expect(await ctx.prisma.project.findUniqueOrThrow({ where: { id }, include: { workflowItems: true } })).toMatchObject({ name: id, workflowItems: [] });

    const saved = await api.put(`/api/projects/${id}`, { workflow: [step('image', ownKey), step('text', foreignKey, { order: 1 })] });
    expect(saved.status).toBe(200);
  });

  test('a job cannot name another account\'s file', async () => {
    const id = await createProject();
    const job = (more: object) => ({ id: uid('job'), prompt: 'x', status: 'draft', createdAt: Date.now(), ...more });
    const refused = [
      { imageContexts: [foreignKey] },
      { videoContexts: [foreignKey] },
      { audioContexts: [foreignKey] },
      { imageUrl: foreignKey, status: 'completed' },
      { workflowSnapshot: [step('image', foreignKey)] },
      { comfyInputs: [{ nodeId: '1', input: 'image', kind: 'image', value: foreignKey }] },
    ];
    for (const fields of refused) expectRefused(await api.put(`/api/projects/${id}`, { jobs: [job(fields)] }));
    expect(await ctx.prisma.job.count({ where: { projectId: id } })).toBe(0);

    expect((await api.put(`/api/projects/${id}`, { jobs: [job({ imageContexts: [ownKey] })] })).status).toBe(200);
  });

  test('a project that already holds such a value can still be saved', async () => {
    const id = await createProject();
    const old = await ctx.prisma.workflowItem.create({ data: { projectId: id, type: 'image', value: 'left-over.png', order: 0 } });
    const kept = step('image', 'left-over.png', { id: old.id });
    expect((await api.put(`/api/projects/${id}`, { workflow: [kept, step('text', 'more', { order: 1 })] })).status).toBe(200);
    expectRefused(await api.put(`/api/projects/${id}`, { workflow: [kept, step('image', foreignKey, { order: 1 })] }));
  });

  test('an imported bundle drops files it names but does not carry', async () => {
    const taskId = uid('import');
    const manifest = {
      kind: 'remix-studio-project',
      formatVersion: 1,
      project: { name: 'Imported', type: 'image' },
      workflow: [
        { id: 'a', type: 'image', value: foreignKey, order: 0 },
        { id: 'b', type: 'image', value: 'https://example.com/picture.png', order: 1 },
        { id: 'c', type: 'text', value: foreignKey, order: 2 },
      ],
      album: [
        { id: 'd', prompt: 'x', imageUrl: foreignKey },
        { id: 'e', prompt: 'x', textContent: 'kept', thumbnailUrl: foreignKey, imageContexts: [foreignKey, ownKey] },
      ],
    };
    const zip = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      const out = new PassThrough().on('data', (chunk) => chunks.push(chunk)).on('end', () => resolve(Buffer.concat(chunks)));
      const archive = new ZipArchive({ zlib: { level: 0 } }).on('error', reject);
      archive.pipe(out);
      archive.append(JSON.stringify(manifest), { name: 'project.json' });
      void archive.finalize();
    });
    const s3Key = ProjectImportManager.uploadKey(user.id, taskId);
    await ctx.exportStorage.save(s3Key, zip, 'application/zip');

    const manager = new ProjectImportManager(ctx.repository, ctx.storage, ctx.exportStorage, ctx.userRepository);
    try {
      manager.startWorkerLoop();
      await manager.enqueue({ userId: user.id, taskId, s3Key, size: zip.length });
      await expect.poll(async () => (await ctx.repository.getProjectImportTask(user.id, taskId))?.status, { timeout: 15_000 }).toBe('completed');
    } finally {
      manager.stopWorkerLoop();
    }

    const { projectId } = (await ctx.repository.getProjectImportTask(user.id, taskId))!;
    const steps = await ctx.prisma.workflowItem.findMany({ where: { projectId }, orderBy: { order: 'asc' } });
    expect(steps.map((item) => item.value)).toEqual(['', 'https://example.com/picture.png', foreignKey]);
    const album = await ctx.prisma.albumItem.findMany({ where: { projectId } });
    expect(album).toHaveLength(1);
    expect(album[0]).toMatchObject({ textContent: 'kept', thumbnailUrl: null, imageContexts: [ownKey] });
  });
});

describe('post media', () => {
  async function createPost(owner: TestUser) {
    const campaign = await ctx.prisma.campaign.create({ data: { userId: owner.id, name: 'Campaign' } });
    return ctx.prisma.post.create({ data: { userId: owner.id, campaignId: campaign.id } });
  }

  test('takes the user\'s own files and campaign media, and no one else\'s', async () => {
    const post = await createPost(user);
    const others = await createPost(await ctx.createUser());
    const add = (sourceUrl: string) => api.post(`/api/posts/${post.id}/media`, { sourceUrl, type: 'image' });

    for (const sourceUrl of [...await disguises(), `campaigns/${others.campaignId}/posts/${others.id}/media/a.jpg`, `campaigns/${post.campaignId}/../${others.campaignId}/a.jpg`]) {
      expectRefused(await add(sourceUrl));
    }
    expect(await ctx.prisma.postMedia.count({ where: { postId: post.id } })).toBe(0);

    expect((await add(ownKey)).status).toBe(200);
    expect((await add(`campaigns/${post.campaignId}/posts/${post.id}/media/a.jpg`)).status).toBe(200);
  });
});

describe('moving library items', () => {
  const textItems = async (libraryId: string) => {
    const ids = [uid('item'), uid('item')];
    for (const id of ids) expect((await api.post(`/api/libraries/${libraryId}/items`, { id, content: 'a misty forest' })).status).toBe(201);
    return ids.sort();
  };
  const idsIn = async (libraryId: string) => (await ctx.prisma.libraryItem.findMany({ where: { libraryId } })).map((item) => item.id).sort();
  const move = (from: string, to: string, itemIds: string[]) => api.post(`/api/libraries/${from}/items/move`, { itemIds, destinationLibraryId: to });

  test('takes the items over as they are', async () => {
    const [from, to] = [await createLibrary('text'), await createLibrary('text')];
    const ids = await textItems(from);
    const createdAt = new Date('2025-01-02T03:04:05Z');
    await ctx.prisma.libraryItem.updateMany({ where: { libraryId: from }, data: { createdAt, tags: ['kept'] } });

    expect(await move(from, to, [...ids, uid('item')])).toMatchObject({ status: 200, body: { count: 2 } });
    expect(await idsIn(from)).toEqual([]);
    expect(await idsIn(to)).toEqual(ids);
    for (const item of await ctx.prisma.libraryItem.findMany({ where: { libraryId: to } })) expect(item).toMatchObject({ createdAt, tags: ['kept'] });
  });

  test('a refused move leaves every item where it was', async () => {
    const from = await createLibrary('image');
    const items = [ownKey, foreignKey].map((content) => ({ id: uid('item'), libraryId: from, content }));
    await ctx.prisma.libraryItem.createMany({ data: items });
    const ids = items.map((item) => item.id).sort();
    const to = await createLibrary('image');

    expectRefused(await move(from, to, ids));
    expect(await move(from, await createLibrary('text'), ids)).toMatchObject({ status: 400, body: { code: 'library_type_mismatch' } });
    expect((await move(from, uid('library'), ids)).status).toBe(404);
    expect(await idsIn(from)).toEqual(ids);
    expect(await idsIn(to)).toEqual([]);
  });

  test('a destination that changes type during the move loses nothing', async () => {
    const [from, to] = [await createLibrary('text'), await createLibrary('text')];
    const ids = await textItems(from);
    const waiting = async () => {
      const [row] = await ctx.prisma.$queryRaw<Array<{ count: bigint }>>`
        SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      return Number(row.count);
    };

    let moving: ReturnType<typeof move> | undefined;
    await ctx.prisma.$transaction(async (tx) => {
      await tx.library.update({ where: { id: to }, data: { type: 'image' } });
      moving = move(from, to, ids);
      await expect.poll(waiting, { interval: 20, timeout: 3000 }).toBeGreaterThan(0);
    });

    expect((await moving!).status).toBe(400);
    expect(await idsIn(from)).toEqual(ids);
    expect(await idsIn(to)).toEqual([]);
  });
});

describe('older records that name another account\'s file', () => {
  /** Runs a request that must be refused before any file is written. */
  async function expectNothingWritten(request: () => Promise<{ status: number; body: any }>) {
    const writes = [vi.spyOn(ctx.storage, 'copy'), vi.spyOn(ctx.storage, 'save')];
    try {
      expectRefused(await request());
      for (const write of writes) expect(write).not.toHaveBeenCalled();
    } finally {
      for (const write of writes) write.mockRestore();
    }
  }

  async function libraryWithForeignItem() {
    const id = await createLibrary('image');
    const items = [{ content: ownKey }, { content: foreignKey }, { content: ownKey, thumbnailUrl: foreignKey }].map((files) => ({ id: uid('item'), libraryId: id, ...files }));
    await ctx.prisma.libraryItem.createMany({ data: items });
    return { id, itemIds: items.map((item) => item.id) };
  }

  test('are not copied to another library, nor any item with them', async () => {
    const { id, itemIds } = await libraryWithForeignItem();
    const destinationLibraryId = await createLibrary('image');
    await expectNothingWritten(() => api.post(`/api/libraries/${id}/items/copy`, { itemIds, destinationLibraryId }));
    await expectNothingWritten(() => api.post(`/api/libraries/${id}/items/copy`, { itemIds: [itemIds[0], itemIds[2]], destinationLibraryId }));
    expect(await ctx.prisma.libraryItem.count({ where: { libraryId: destinationLibraryId } })).toBe(0);
  });

  test('are not duplicated with their library', async () => {
    const { id } = await libraryWithForeignItem();
    const before = await ctx.prisma.library.count({ where: { userId: user.id } });
    await expectNothingWritten(() => api.post(`/api/libraries/${id}/duplicate`, { name: 'Copy' }));
    expect(await ctx.prisma.library.count({ where: { userId: user.id } })).toBe(before);
  });

  test('are not copied from an album, and no empty library is left', async () => {
    const projectId = await createProject();
    await ctx.prisma.albumItem.createMany({ data: [ownKey, foreignKey].map((imageUrl) => ({ projectId, userId: user.id, imageUrl })) });
    const before = await ctx.prisma.library.count({ where: { userId: user.id } });
    await expectNothingWritten(() => api.post(`/api/projects/${projectId}/album/copy-to-library`, { allAlbumItems: true, newLibraryName: 'New', version: 'raw' }));
    expect(await ctx.prisma.library.count({ where: { userId: user.id } })).toBe(before);
  });

  test('are not imported into posts', async () => {
    const { id, itemIds } = await libraryWithForeignItem();
    const campaign = await ctx.prisma.campaign.create({ data: { userId: user.id, name: 'Campaign' } });
    const sources = itemIds.map((itemId) => ({ kind: 'library', libraryId: id, itemId }));
    await expectNothingWritten(() => api.post(`/api/campaigns/${campaign.id}/posts/import-media`, { sources }));
    expect(await ctx.prisma.post.count({ where: { campaignId: campaign.id } })).toBe(0);
  });

  test('cannot be used to rename or replace that file', async () => {
    const kept = await upload(ctx.client(await ctx.createUser()));
    const bytes = await ctx.storage.read(kept);
    const projectId = await createProject();
    const add = (files: { imageUrl: string; thumbnailUrl?: string; optimizedUrl?: string }) =>
      ctx.prisma.albumItem.create({ data: { projectId, userId: user.id, format: 'png', ...files } });
    const base = kept.split('/').pop()!.replace(/\.png$/, '');
    const own = `${user.id}/${projectId}/${base}.png`;
    await ctx.storage.save(own, bytes, 'image/png');

    const named = await add({ imageUrl: kept });
    expect((await api.patch(`/api/projects/${projectId}/album/${named.id}/filename`, { filename: 'mine' })).status).toBe(400);
    expect((await api.post(`/api/projects/${projectId}/album/purge-raw`, { itemIds: [named.id] })).body).toMatchObject({ purged: 0, skipped: { not_image: 1 } });
    expect(await ctx.prisma.albumItem.findUnique({ where: { id: named.id } })).toMatchObject({ imageUrl: kept });

    // An item with a file of its own is still renamed, without the one that is not.
    const mixed = await add({ imageUrl: own, thumbnailUrl: kept, optimizedUrl: kept });
    expect((await api.patch(`/api/projects/${projectId}/album/${mixed.id}/filename`, { filename: 'mine' })).status).toBe(200);
    expect(await ctx.prisma.albumItem.findUnique({ where: { id: mixed.id } })).toMatchObject({ imageUrl: `${user.id}/${projectId}/mine.png`, thumbnailUrl: kept });
    expect((await api.post(`/api/projects/${projectId}/album/purge-raw`, { itemIds: [mixed.id] })).status).toBe(200);

    expect(await ctx.storage.read(kept)).toEqual(bytes);
  });
});

describe('deleting for good', () => {
  test('leaves another account\'s file alone when an older record names it', async () => {
    const kept = await upload(ctx.client(await ctx.createUser()));
    const own = await upload(api);
    const projectId = await createProject();
    const binned = await createProject();
    const libraryId = await createLibrary('image');
    const gainMap = `hdr-gainmaps/${user.id}/${uid('item')}_raw.jpg`;
    await ctx.storage.save(gainMap, Buffer.from('gain map'), 'image/jpeg');

    const trash = (project: string, imageUrl: string) =>
      ctx.prisma.trashItem.create({ data: { userId: user.id, projectId: project, projectName: 'p', imageUrl } });
    const libraryTrash = (content: string) =>
      ctx.prisma.libraryTrashItem.create({ data: { id: uid('item'), userId: user.id, libraryId, libraryName: 'l', libraryType: 'image', content, createdAt: new Date() } });

    // One at a time, in a batch, with its project, and by emptying the bin.
    expect((await api.delete(`/api/trash/${(await trash(projectId, kept)).id}`)).status).toBe(200);
    expect((await api.delete('/api/trash/batch', { ids: [(await trash(projectId, kept)).id] })).status).toBe(200);
    await trash(binned, kept);
    expect((await api.delete(`/api/projects/${binned}`)).status).toBe(200);
    await trash(projectId, kept);
    await trash(projectId, own);
    await trash(projectId, gainMap);
    expect((await api.delete('/api/trash/empty')).status).toBe(200);
    expect(await ctx.prisma.trashItem.count({ where: { userId: user.id } })).toBe(0);

    expect((await api.delete('/api/library-trash/batch', { ids: [(await libraryTrash(kept)).id] })).status).toBe(200);
    await libraryTrash(kept);
    expect((await api.delete('/api/library-trash/empty')).status).toBe(200);

    expect(await ctx.storage.exists(kept)).toBe(true);
    expect(await ctx.storage.exists(own)).toBe(false);
    expect(await ctx.storage.exists(gainMap)).toBe(false);
  });
});
