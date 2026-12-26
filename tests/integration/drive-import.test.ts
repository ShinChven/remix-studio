// Importing a project bundle from a connected drive: what the API lists, what
// it queues, and what the worker makes of it. Google is played by a fetch stub.
import { PassThrough } from 'node:stream';
import { ZipArchive } from 'archiver';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { ProjectImportManager } from '../../server/queue/project-import-manager';
import { encrypt } from '../../server/utils/crypto';
import { createTestApp, type TestApp, type TestClient, type TestUser } from '../support/test-app';

let ctx: TestApp;
let user: TestUser;
let api: TestClient;
let connectionId: string;
let bundle: Buffer;
let refreshAllowed: boolean;

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

function zip(files: Record<string, string | Buffer>): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const out = new PassThrough().on('data', (chunk) => chunks.push(chunk)).on('end', () => resolve(Buffer.concat(chunks)));
    const archive = new ZipArchive({ zlib: { level: 0 } }).on('error', reject);
    archive.pipe(out);
    for (const [name, content] of Object.entries(files)) archive.append(content, { name });
    void archive.finalize();
  });
}

beforeAll(async () => { ctx = await createTestApp(); });
afterAll(async () => { await ctx?.close(); });

beforeEach(async () => {
  user = await ctx.createUser();
  api = ctx.client(user);
  refreshAllowed = true;
  bundle = await zip({
    'project.json': JSON.stringify({
      kind: 'remix-studio-project',
      formatVersion: 1,
      project: { name: 'From the drive', type: 'image' },
      workflow: [],
      album: [{ id: 'a', prompt: 'x', imageUrl: 'media/one.png' }],
    }),
    'media/one.png': PNG,
  });
  ({ id: connectionId } = await ctx.prisma.driveConnection.create({
    data: { userId: user.id, provider: 'google-drive', accountId: user.id, displayName: 'My Drive', refreshToken: encrypt('refresh') },
  }));

  vi.stubEnv('GOOGLE_CLIENT_ID', 'test');
  vi.stubEnv('GOOGLE_CLIENT_SECRET', 'test');
  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (url.hostname === 'oauth2.googleapis.com') return refreshAllowed ? json({ access_token: 'access' }) : json({ error: 'invalid_grant' }, 400);
    if (url.pathname === '/drive/v3/files') return json({ files: [{ id: 'bundle', name: 'Trip.zip', size: String(bundle.length) }] });
    if (url.pathname !== '/drive/v3/files/bundle') return json({}, 404);
    if (url.searchParams.get('alt') !== 'media') return json({ id: 'bundle', name: 'Trip.zip', size: String(bundle.length) });
    const start = Number(/bytes=(\d+)-/.exec(new Headers(init.headers).get('range') ?? '')?.[1] ?? 0);
    return new Response(new Uint8Array(bundle.subarray(start)), { status: 206 });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const importBundle = (fileId = 'bundle') => api.post('/api/project-imports/from-drive', { driveConnectionId: connectionId, fileId });

/** Lets a worker take the queued import and waits for it to settle. */
async function settle(taskId: string) {
  const manager = new ProjectImportManager(ctx.repository, ctx.storage, ctx.exportStorage, ctx.userRepository, undefined, ctx.prisma);
  manager.startWorkerLoop();
  try {
    await expect.poll(async () => (await api.get(`/api/project-imports/${taskId}`)).body.status, { timeout: 15_000 }).toMatch(/completed|failed/);
  } finally {
    manager.stopWorkerLoop();
  }
  return (await api.get(`/api/project-imports/${taskId}`)).body;
}

describe('importing a bundle from a drive', () => {
  test('lists the archives, then turns one into a project', async () => {
    const files = await api.get(`/api/releases/drives/${connectionId}/files`);
    expect(files.body).toMatchObject({ entries: [{ id: 'bundle', name: 'Trip.zip', kind: 'file' }], nextCursor: null });

    const queued = await importBundle();
    expect(queued.status).toBe(200);
    const task = await settle(queued.body.taskId);
    expect(task).toMatchObject({ status: 'completed', fileName: 'Trip.zip', projectName: 'From the drive', driveProvider: 'google-drive', size: bundle.length, bytesDownloaded: bundle.length, current: 1, total: 1 });

    const [item] = await ctx.prisma.albumItem.findMany({ where: { projectId: task.projectId } });
    expect((await ctx.storage.read(item.imageUrl!)).equals(PNG)).toBe(true);
    // The archive went straight from the drive to the worker.
    expect(await ctx.exportStorage.listObjects(`${user.id}/`)).toEqual([]);
  });

  test('an archive that is not a project bundle fails with the reason', async () => {
    bundle = await zip({ 'photo.png': PNG });
    const task = await settle((await importBundle()).body.taskId);
    expect(task).toMatchObject({ status: 'failed', error: expect.stringContaining('project bundle') });
  });

  test('a drive removed before the import runs fails the import', async () => {
    const { taskId } = (await importBundle()).body;
    expect((await api.delete(`/api/releases/drives/${connectionId}`)).status).toBe(200);
    expect(await settle(taskId)).toMatchObject({ status: 'failed', error: expect.stringContaining('no longer connected') });
  });

  test('a refused authorization marks the drive expired', async () => {
    refreshAllowed = false;
    expect((await api.get(`/api/releases/drives/${connectionId}/files`)).status).toBe(409);
    expect((await ctx.prisma.driveConnection.findUnique({ where: { id: connectionId } }))?.status).toBe('expired');
  });

  test('refuses a bundle that does not fit the quota', async () => {
    await ctx.prisma.user.update({ where: { id: user.id }, data: { storageLimit: 10 } });
    expect((await importBundle()).status).toBe(403);
    expect(await ctx.prisma.projectImportTask.count({ where: { userId: user.id } })).toBe(0);
  });

  test('another account\'s drive, a missing file and a malformed id are refused', async () => {
    const other = ctx.client(await ctx.createUser());
    expect((await other.get(`/api/releases/drives/${connectionId}/files`)).status).toBe(404);
    expect((await other.post('/api/project-imports/from-drive', { driveConnectionId: connectionId, fileId: 'bundle' })).status).toBe(404);
    expect((await importBundle('gone')).status).toBe(404);
    expect((await importBundle('../about')).status).toBe(400);
    expect((await api.get(`/api/releases/drives/${connectionId}/files?folderId=${encodeURIComponent('../x')}`)).status).toBe(400);
  });
});
