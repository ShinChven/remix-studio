import { PassThrough, Readable } from 'node:stream';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ExportManager, exportTaskPrefix } from '../../../server/queue/export-manager';

const USER = 'user-1';
const HOUR = 60 * 60_000;

/** In-memory export bucket: an upload lands only if its stream ends cleanly, like an aborted multipart upload. */
function fakeExportStorage(
  initial: Record<string, { size: number; lastModified: Date }> = {},
  initialUploads: Array<{ key: string; uploadId: string; initiated: Date; size: number }> = [],
) {
  const objects = new Map(Object.entries(initial));
  const uploads = [...initialUploads];
  return {
    objects,
    uploads,
    listMultipartUploads: async (prefix: string) =>
      uploads.filter((u) => u.key.startsWith(prefix)).map(({ key, uploadId, initiated }) => ({ key, uploadId, initiated })),
    multipartUploadSize: async (key: string, uploadId: string) => uploads.find((u) => u.key === key && u.uploadId === uploadId)?.size ?? 0,
    abortMultipartUpload: async (key: string, uploadId: string) => {
      const index = uploads.findIndex((u) => u.key === key && u.uploadId === uploadId);
      if (index >= 0) uploads.splice(index, 1);
    },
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

function fakeRepository(tasks: Map<string, any>, imports: Array<{ id: string; userId: string; status: string }> = []) {
  return {
    listProjectImportTaskKeys: async (userId?: string) => imports.filter((t) => !userId || t.userId === userId),
    getExportTask: async (_userId: string, id: string) => (tasks.has(id) ? { ...tasks.get(id) } : undefined),
    updateExportTask: async (_userId: string, id: string, data: any) => {
      if (!tasks.has(id)) return false;
      tasks.set(id, data);
      return true;
    },
    heartbeatExportTask: async (id: string) => tasks.has(id),
    listExportTaskKeys: async (userId?: string) =>
      [...tasks.values()].filter((t) => !userId || (t.userId ?? USER) === userId).map((t) => ({ id: t.id, userId: t.userId ?? USER, status: t.status ?? 'completed', s3Key: t.s3Key })),
    getStorageUsageAggregate: async () => ({ projects: 0, campaigns: 0, libraries: 0, archives: 0, trash: 0, staging: 0 }),
    getCompletedExportTasksMissingSize: async () => [],
  };
}

function makeManager(
  tasks: Map<string, any>,
  exportStorage: ReturnType<typeof fakeExportStorage>,
  readStream: (key: string) => Readable,
  imports: Array<{ id: string; userId: string; status: string }> = [],
) {
  const imageStorage = { getSize: async () => 10, readStream: async (key: string) => readStream(key), read: async () => Buffer.alloc(10) };
  const userRepository = { findById: async () => ({ storageLimit: 1e12 }) };
  return new ExportManager(fakeRepository(tasks, imports) as any, imageStorage as any, exportStorage as any, userRepository as any);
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
    // Its first bytes are taken: the read is under way.
    await vi.waitFor(() => expect(endless.readableLength).toBe(0));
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

describe('an export that stops moving', () => {
  /** An upload that takes the stream but never finishes, until it is aborted. */
  function stuckUpload(storage: ReturnType<typeof fakeExportStorage>) {
    const signals: AbortSignal[] = [];
    (storage as any).uploadStream = (_key: string, stream: Readable, _type?: string, _progress?: unknown, signal?: AbortSignal) =>
      new Promise<void>((_, reject) => {
        stream.resume();
        signals.push(signal!);
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    return signals;
  }

  test('fails with a reason once nothing has reached storage for five minutes', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const tasks = new Map<string, any>();
    const t = task('task-stall', 2);
    tasks.set(t.id, { ...t });
    const storage = fakeExportStorage();
    const signals = stuckUpload(storage);
    const manager = makeManager(tasks, storage, () => Readable.from([Buffer.alloc(1024)]));

    let finished = false;
    const done = run(manager, t).then(() => { finished = true; });
    await vi.waitFor(() => expect(tasks.get(t.id).current).toBe(2));
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(finished).toBe(false);
    expect(tasks.get(t.id).status).toBe('processing');

    await vi.advanceTimersByTimeAsync(60_000 + 10_000);
    await done;

    const saved = tasks.get(t.id);
    expect(saved.status).toBe('failed');
    expect(saved.error).toMatch(/stalled/i);
    expect(signals[0].aborted).toBe(true);
    expect([...storage.objects.keys()]).toEqual([]);
  });

  test('a slow upload is not taken for a file that stopped', async () => {
    const tasks = new Map<string, any>();
    const t = task('task-slow-upload', 3);
    tasks.set(t.id, { ...t });
    const storage = fakeExportStorage();
    let paused: () => void;
    const isPaused = new Promise<void>((resolve) => { paused = resolve; });
    let resume: () => void = () => {};
    const resumed = new Promise<void>((resolve) => { resume = resolve; });
    let size = 0;
    storage.uploadStream = async (key, stream) => {
      for await (const chunk of stream) {
        // One part takes far longer than a read may stay quiet.
        if (size === 0) { paused(); await resumed; }
        size += chunk.length;
      }
      storage.objects.set(key, { size, lastModified: new Date() });
    };
    const file = 4 * 1024 * 1024;
    const manager = makeManager(tasks, storage, () => Readable.from(Array.from({ length: 64 }, () => Buffer.alloc(file / 64))));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const done = run(manager, t);
    await isPaused;
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(tasks.get(t.id).status).toBe('processing');
    resume();
    await done;

    expect(tasks.get(t.id)).toMatchObject({ status: 'completed', current: 3 });
    expect(size).toBeGreaterThan(3 * file);
  });

  test('a file that cannot be read fails the export without waiting on its upload', async () => {
    const tasks = new Map<string, any>();
    const t = task('task-unreadable', 2);
    tasks.set(t.id, { ...t });
    const storage = fakeExportStorage();
    const signals = stuckUpload(storage);
    const manager = makeManager(tasks, storage, () => { throw Object.assign(new Error('read failed'), { $metadata: { httpStatusCode: 403 } }); });

    await run(manager, t);

    expect(tasks.get(t.id).status).toBe('failed');
    expect(tasks.get(t.id).error).toBe('0.png: read failed');
    expect(signals[0].aborted).toBe(true);
  });
});

describe('the reason a failed export records', () => {
  /** What storage answers for a file that is not there. */
  const missing = () => Object.assign(new Error('The specified key does not exist.'), { $metadata: { httpStatusCode: 404 } });

  /** Runs a three-file export; also returns the rejections nothing handled, which would end the server. */
  async function failedExport(
    uploadStream: (key: string, stream: Readable) => Promise<void>,
    { storageLimit = 1e12, readStream = () => Readable.from([Buffer.alloc(200_000)]), overrides = {} }: { storageLimit?: number; readStream?: (key: string) => Readable; overrides?: object } = {},
  ) {
    const tasks = new Map<string, any>();
    const t = { ...task('task-reason', 3), ...overrides };
    tasks.set(t.id, { ...t });
    const storage = {
      ...fakeExportStorage(),
      // Ends when aborted, like the real one.
      uploadStream: (key: string, stream: Readable, _type?: string, _progress?: unknown, signal?: AbortSignal) =>
        Promise.race([
          uploadStream(key, stream),
          new Promise<never>((_, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })),
        ]),
    };
    const manager = makeManager(tasks, storage, readStream);
    (manager as any).userRepository = { findById: async () => ({ storageLimit }) };
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => { unhandled.push(err); };
    process.on('unhandledRejection', onUnhandled);
    try {
      await run(manager, t);
      await new Promise((resolve) => setTimeout(resolve, 0));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    return { saved: tasks.get(t.id), unhandled };
  }

  test('is the storage error when the upload is refused', async () => {
    const { saved, unhandled } = await failedExport(async () => { throw new Error('Access Denied'); });
    expect(saved).toMatchObject({ status: 'failed', error: 'Access Denied' });
    expect(unhandled).toEqual([]);
  });

  test('is the quota when the archive outgrows it', async () => {
    const { saved, unhandled } = await failedExport(fakeExportStorage().uploadStream, { storageLimit: 1000 });
    expect(saved).toMatchObject({ status: 'failed', error: 'Storage quota exceeded at runtime' });
    expect(unhandled).toEqual([]);
  });

  test('names the file that could not be opened', async () => {
    const { saved, unhandled } = await failedExport(fakeExportStorage().uploadStream, {
      readStream: (key) => {
        if (key.endsWith('/1.png')) throw missing();
        return Readable.from([Buffer.alloc(1024)]);
      },
    });
    expect(saved).toMatchObject({ status: 'failed', error: '1.png: The specified key does not exist.' });
    expect(unhandled).toEqual([]);
  });

  test('names the file that kept breaking off while it was read', async () => {
    // Skips the pauses between its retries.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const clock = setInterval(() => { vi.advanceTimersByTime(1_000); }, 1);
    let reads = 0;
    const { saved, unhandled } = await failedExport(fakeExportStorage().uploadStream, {
      readStream: (key) =>
        Readable.from((async function* () {
          yield Buffer.alloc(1024);
          if (key.endsWith('/2.png')) { reads++; throw new Error('socket hang up'); }
        })()),
    }).finally(() => clearInterval(clock));
    expect(reads).toBe(4);
    expect(saved).toMatchObject({ status: 'failed', error: '2.png: socket hang up' });
    expect(unhandled).toEqual([]);
  });

  test('names a file that cannot be watermarked, by its path in a bundle too', async () => {
    const watermarkSettings = { enabled: true, text: 'W', opacity: 50 };
    const watermarked = await failedExport(fakeExportStorage().uploadStream, { overrides: { watermarkSettings } });
    expect(watermarked.saved.status).toBe('failed');
    expect(watermarked.saved.error).toMatch(/^0\.png: ./);

    const items = [{ id: 'a', imageUrl: `${USER}/img/a.png`, exportName: 'media/album/a.png' }];
    const bundled = await failedExport(fakeExportStorage().uploadStream, { overrides: { items, bundleManifest: {} }, readStream: () => { throw missing(); } });
    expect(bundled.saved.error).toBe('media/album/a.png: The specified key does not exist.');
  });

  test('is never blank', async () => {
    const { saved } = await failedExport(async () => { throw new AggregateError([new Error('connect ECONNREFUSED 127.0.0.1:9000')]); });
    expect(saved).toMatchObject({ status: 'failed', error: 'connect ECONNREFUSED 127.0.0.1:9000' });
  });
});

describe('removing an export\'s files', () => {
  test('also aborts an upload it left unfinished', async () => {
    const storage = fakeExportStorage(
      { [`${USER}/exports/t1/A.zip`]: { size: 1, lastModified: new Date() } },
      [
        { key: `${USER}/exports/t1/A.zip`, uploadId: 'left-open', initiated: new Date(), size: 10 },
        { key: `${USER}/exports/t2/B.zip`, uploadId: 'other-task', initiated: new Date(), size: 10 },
      ],
    );
    const manager = makeManager(new Map(), storage, () => Readable.from([]));
    await manager.removeTaskFiles(USER, 't1');
    expect([...storage.objects.keys()]).toEqual([]);
    expect(storage.uploads.map((u) => u.uploadId)).toEqual(['other-task']);
  });
});

describe('other leftovers in the export bucket', () => {
  const day = 24 * HOUR;
  const at = (ms: number) => new Date(Date.now() - ms);

  test('finds finished-import bundles, dead bundle uploads and expired Gumroad covers, but not live ones', async () => {
    const storage = fakeExportStorage(
      {
        [`${USER}/project-imports/running/bundle.zip`]: { size: 1, lastModified: at(2 * HOUR) },
        [`${USER}/project-imports/finished/bundle.zip`]: { size: 2, lastModified: at(2 * HOUR) },
        [`${USER}/project-imports/no-record/bundle.zip`]: { size: 3, lastModified: at(2 * HOUR) },
        [`${USER}/gumroad-covers/p1/fresh.jpg`]: { size: 4, lastModified: at(30 * 60_000) },
        [`${USER}/gumroad-covers/p1/expired.jpg`]: { size: 5, lastModified: at(2 * HOUR) },
        [`${USER}/something-else/file.bin`]: { size: 6, lastModified: at(day) },
      },
      [
        { key: `${USER}/project-imports/uploading/bundle.zip`, uploadId: 'imp-live', initiated: at(2 * HOUR), size: 7 },
        { key: `${USER}/project-imports/cut-off/bundle.zip`, uploadId: 'imp-dead', initiated: at(2 * day), size: 8 },
      ],
    );
    const manager = makeManager(new Map(), storage, () => Readable.from([]), [
      { id: 'running', userId: USER, status: 'processing' },
      { id: 'finished', userId: USER, status: 'completed' },
    ]);

    const found = (await manager.findOrphanArchives(USER)).map((o) => [o.kind, o.key.replace(`${USER}/`, '')]).sort();
    expect(found).toEqual([
      ['gumroadCover', 'gumroad-covers/p1/expired.jpg'],
      ['import', 'project-imports/finished/bundle.zip'],
      ['import', 'project-imports/no-record/bundle.zip'],
      ['importUpload', 'project-imports/cut-off/bundle.zip'],
    ]);
  });
});

describe('orphaned archives', () => {
  const old = new Date(Date.now() - 2 * HOUR);
  const recent = new Date(Date.now() - 60_000);
  const legacyId = 'abcdef12-0000-0000-0000-000000000000';

  function setup() {
    const tasks = new Map<string, any>([
      ['known', { id: 'known', userId: USER, s3Key: `${USER}/exports/known/A.zip` }],
      ['building', { id: 'building', userId: USER, status: 'processing' }],
      ['done', { id: 'done', userId: USER, status: 'completed', s3Key: `${USER}/exports/done/F.zip` }],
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
      [`${USER}/exports/done/F.zip`]: { size: 2, lastModified: old },
    }, [
      // Cut off by a restart after its export was deleted.
      { key: `${USER}/exports/deleted/Big.zip`, uploadId: 'up-1', initiated: recent, size: 900 },
      // A live export's upload, still in progress.
      { key: `${USER}/exports/building/B.zip`, uploadId: 'up-2', initiated: recent, size: 50 },
      // A stale attempt left behind by an export that later finished.
      { key: `${USER}/exports/done/F.zip`, uploadId: 'up-3', initiated: old, size: 30 },
    ]);
    return { storage, manager: makeManager(tasks, storage, () => Readable.from([])) };
  }

  test('lists only archives no record points to', async () => {
    const { manager } = setup();
    const files = (await manager.findOrphanArchives(USER)).filter((o) => o.kind === 'export').map((o) => o.key).sort();
    expect(files).toEqual([`${USER}/exports/Old_Album_99999999.zip`, `${USER}/exports/gone/C.zip`]);
  });

  test('lists unfinished uploads of deleted or settled exports, with their size, but not live ones', async () => {
    const { manager } = setup();
    const uploads = (await manager.findOrphanArchives(USER)).filter((o) => o.uploadId).map((o) => [o.uploadId, o.size]).sort();
    expect(uploads).toEqual([['up-1', 900], ['up-3', 30]]);
  });

  test('deleting an unfinished upload aborts it', async () => {
    const { manager, storage } = setup();
    const result = await manager.deleteOrphanArchives([`${USER}/exports/deleted/Big.zip#up-1`]);
    expect(result).toEqual({ deleted: [`${USER}/exports/deleted/Big.zip#up-1`], bytes: 900 });
    expect(storage.uploads.map((u) => u.uploadId).sort()).toEqual(['up-2', 'up-3']);
    expect(storage.objects.has(`${USER}/exports/done/F.zip`)).toBe(true);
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
    const found = (await manager.findOrphanArchives()).filter((o) => o.kind === 'export');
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
