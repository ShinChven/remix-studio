import { PassThrough, Readable } from 'node:stream';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ExportManager, exportTaskPrefix } from '../../../server/queue/export-manager';

const USER = 'user-1';
const HOUR = 60 * 60_000;

/** In-memory export bucket: an upload lands only if its stream ends cleanly, like an aborted multipart upload. */
function fakeExportStorage(initial: Record<string, { size: number; lastModified: Date }> = {}) {
  const objects = new Map(Object.entries(initial));
  return {
    objects,
    uploadStream: (key: string, stream: Readable) =>
      new Promise<void>((resolve, reject) => {
        let size = 0;
        stream.on('data', (chunk: Buffer) => { size += chunk.length; });
        stream.on('end', () => { objects.set(key, { size, lastModified: new Date() }); resolve(); });
        stream.on('error', reject);
        stream.on('close', () => reject(new Error('upload stream closed')));
      }),
    listObjects: async (prefix: string) => [...objects.keys()].filter((k) => k.startsWith(prefix)),
    listObjectsWithMetadata: async (prefix: string) =>
      [...objects.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, v]) => ({ key, ...v })),
    delete: async (key: string) => { objects.delete(key); },
    getSize: async (key: string) => objects.get(key)?.size,
  };
}

function fakeRepository(tasks: Map<string, any>) {
  return {
    getExportTask: async (_userId: string, id: string) => (tasks.has(id) ? { ...tasks.get(id) } : undefined),
    updateExportTask: async (_userId: string, id: string, data: any) => {
      if (!tasks.has(id)) return false;
      tasks.set(id, data);
      return true;
    },
    heartbeatExportTask: async (id: string) => tasks.has(id),
    listExportTaskKeys: async (userId?: string) => [...tasks.values()].filter((t) => !userId || (t.userId ?? USER) === userId).map((t) => ({ id: t.id, userId: t.userId ?? USER, s3Key: t.s3Key })),
    getStorageUsageAggregate: async () => ({ projects: 0, campaigns: 0, libraries: 0, archives: 0, trash: 0, staging: 0 }),
    getCompletedExportTasksMissingSize: async () => [],
  };
}

function makeManager(tasks: Map<string, any>, exportStorage: ReturnType<typeof fakeExportStorage>, readStream: (key: string) => Readable) {
  const imageStorage = { getSize: async () => 10, readStream: async (key: string) => readStream(key), read: async () => Buffer.alloc(10) };
  const userRepository = { findById: async () => ({ storageLimit: 1e12 }) };
  return new ExportManager(fakeRepository(tasks) as any, imageStorage as any, exportStorage as any, userRepository as any);
}

function task(id: string, itemCount: number) {
  return {
    id,
    userId: USER,
    projectName: 'P',
    packageName: 'P_Album',
    status: 'processing',
    current: 0,
    total: itemCount,
    createdAt: Date.now(),
    items: Array.from({ length: itemCount }, (_, i) => ({ id: `i${i}`, imageUrl: `${USER}/img/${i}.png` })),
  };
}

const run = (manager: ExportManager, t: any) => (manager as any).runExportTask(t) as Promise<void>;

afterEach(() => {
  vi.useRealTimers();
});

describe('deleting an export while it builds', () => {
  test('stops after the current file and leaves nothing in storage', async () => {
    const tasks = new Map<string, any>();
    const t = task('task-a', 3);
    tasks.set(t.id, { ...t });
    const storage = fakeExportStorage();
    let reads = 0;
    const manager = makeManager(tasks, storage, () => {
      reads++;
      // The user deletes the export while the first file is being read.
      if (reads === 1) tasks.delete(t.id);
      return Readable.from([Buffer.alloc(1024)]);
    });

    await run(manager, t);

    expect(reads).toBe(1);
    expect(tasks.has(t.id)).toBe(false);
    expect([...storage.objects.keys()]).toEqual([]);
  });

  test('stops mid-file when the heartbeat finds the record gone', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const tasks = new Map<string, any>();
    const t = task('task-b', 2);
    tasks.set(t.id, { ...t });
    const storage = fakeExportStorage();
    // A huge file that never finishes on its own.
    const endless = new PassThrough();
    endless.write(Buffer.alloc(1024));
    const manager = makeManager(tasks, storage, () => endless);

    const done = run(manager, t);
    await vi.waitFor(() => expect(endless.listenerCount('data')).toBeGreaterThan(0));
    tasks.delete(t.id);
    await vi.advanceTimersByTimeAsync(10_000);
    await done;

    expect(endless.destroyed).toBe(true);
    expect([...storage.objects.keys()]).toEqual([]);
  });

  test('removes an archive whose upload finished just after the delete', async () => {
    const tasks = new Map<string, any>();
    const t = task('task-c', 1);
    tasks.set(t.id, { ...t });
    const storage = fakeExportStorage();
    const upload = storage.uploadStream;
    storage.uploadStream = async (key, stream) => {
      await upload(key, stream);
      tasks.delete(t.id);
    };
    const manager = makeManager(tasks, storage, () => Readable.from([Buffer.alloc(1024)]));

    await run(manager, t);

    expect(tasks.has(t.id)).toBe(false);
    expect([...storage.objects.keys()]).toEqual([]);
  });

  test('a finished export keeps its archive and record', async () => {
    const tasks = new Map<string, any>();
    const t = task('task-d', 2);
    tasks.set(t.id, { ...t });
    const storage = fakeExportStorage();
    const manager = makeManager(tasks, storage, () => Readable.from([Buffer.alloc(1024)]));

    await run(manager, t);

    const saved = tasks.get(t.id);
    expect(saved.status).toBe('completed');
    expect(saved.s3Key.startsWith(exportTaskPrefix(USER, t.id))).toBe(true);
    expect(storage.objects.has(saved.s3Key)).toBe(true);
  });
});

describe('orphaned archives', () => {
  const old = new Date(Date.now() - 2 * HOUR);
  const recent = new Date(Date.now() - 60_000);
  const legacyId = 'abcdef12-0000-0000-0000-000000000000';

  function setup() {
    const tasks = new Map<string, any>([
      ['known', { id: 'known', userId: USER, s3Key: `${USER}/exports/known/A.zip` }],
      ['building', { id: 'building', userId: USER }],
      [legacyId, { id: legacyId, userId: USER }],
    ]);
    const storage = fakeExportStorage({
      [`${USER}/exports/known/A.zip`]: { size: 5, lastModified: old },
      [`${USER}/exports/building/B.zip`]: { size: 5, lastModified: old },
      [`${USER}/exports/P_Album_abcdef12.zip`]: { size: 5, lastModified: old },
      [`${USER}/exports/gone/C.zip`]: { size: 7, lastModified: old },
      [`${USER}/exports/Old_Album_99999999.zip`]: { size: 3, lastModified: old },
      [`${USER}/exports/fresh/D.zip`]: { size: 9, lastModified: recent },
      [`${USER}/project-imports/x/bundle.zip`]: { size: 1, lastModified: old },
      ['user-2/exports/theirs/E.zip']: { size: 4, lastModified: old },
    });
    return { storage, manager: makeManager(tasks, storage, () => Readable.from([])) };
  }

  test('lists only archives no record points to', async () => {
    const { manager } = setup();
    const keys = (await manager.findOrphanArchives(USER)).map((o) => o.key).sort();
    expect(keys).toEqual([`${USER}/exports/Old_Album_99999999.zip`, `${USER}/exports/gone/C.zip`]);
  });

  test('deletes only the requested archives that are still orphans', async () => {
    const { manager, storage } = setup();
    const result = await manager.deleteOrphanArchives([`${USER}/exports/gone/C.zip`, `${USER}/exports/known/A.zip`]);
    expect(result).toEqual({ deleted: [`${USER}/exports/gone/C.zip`], bytes: 7 });
    expect(storage.objects.has(`${USER}/exports/known/A.zip`)).toBe(true);
    expect(storage.objects.has(`${USER}/exports/Old_Album_99999999.zip`)).toBe(true);
  });

  test('scans every account when no user is given, naming each owner', async () => {
    const { manager } = setup();
    const found = await manager.findOrphanArchives();
    expect(found.map((o) => [o.userId, o.key]).sort()).toEqual([
      [USER, `${USER}/exports/Old_Album_99999999.zip`],
      [USER, `${USER}/exports/gone/C.zip`],
      ['user-2', 'user-2/exports/theirs/E.zip'],
    ]);
  });

  test("a user-scoped delete never touches another account's archives", async () => {
    const { manager, storage } = setup();
    const result = await manager.deleteOrphanArchives(['user-2/exports/theirs/E.zip'], USER);
    expect(result.deleted).toEqual([]);
    expect(storage.objects.has('user-2/exports/theirs/E.zip')).toBe(true);
  });
});
