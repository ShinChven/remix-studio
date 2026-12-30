import { PassThrough, Readable } from 'node:stream';
import { ZipArchive } from 'archiver';
import yauzl from 'yauzl';
import { describe, expect, test, vi } from 'vitest';
import { buildProjectBundleManifest, parseProjectBundleManifest, PROJECT_BUNDLE_KIND, PROJECT_BUNDLE_VERSION } from '../../../server/services/project-bundle';
import { ProjectExportError, startProjectAlbumExport, startProjectBundleExport } from '../../../server/services/project-export';
import { ExportManager } from '../../../server/queue/export-manager';
import { ProjectImportManager } from '../../../server/queue/project-import-manager';
import { hdrOptGainMapKey, hdrRawGainMapKey } from '../../../server/queue/ultra-hdr-queue';
import { createAssistantToolDefinitions } from '../../../server/mcp/tool-definitions';
import { summarizeToolEffect } from '../../../server/mcp/tool-confirmation';
import { createUltraHdrRouter } from '../../../server/routes/ultra-hdr';
import { signToken } from '../../../server/auth/auth';
import type { AlbumItem, AlbumItemHdrInfo, Project, UltraHdrParams } from '../../../src/types';

const USER = 'user-1';
const PROJECT_ID = 'proj-1';

const HDR_PARAMS: UltraHdrParams = {
  preset: 'cinema_dramatic',
  stops: 3.0,
  knee: 0.55,
  curve: 1.2,
  sat: 0.25,
  gainMapQuality: 98,
  gainMapScale: 2,
};

function makeHdr(itemId: string, overrides: Partial<AlbumItemHdrInfo> = {}): AlbumItemHdrInfo {
  return {
    id: `hdr-${itemId}`,
    albumItemId: itemId,
    ...HDR_PARAMS,
    paramsHash: 'hash-params-1',
    status: 'ready',
    gainMapUrl: `hdr-gainmaps/${USER}/${itemId}_raw.jpg`,
    optGainMapUrl: `hdr-gainmaps/${USER}/${itemId}_opt.jpg`,
    gainMapSize: 120,
    optGainMapSize: 60,
    gainMapMetadata: { maxContentBoost: 11.313708, minContentBoost: 1, hdrCapacityMax: 8, channels: 3 },
    generatedHash: 'hash-params-1',
    generatedAt: 1700000001000,
    ...overrides,
  };
}

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: PROJECT_ID,
    name: 'HDR Project',
    type: 'image',
    status: 'active',
    createdAt: 1700000000000,
    workflow: [],
    jobs: [],
    album: [],
    hdrEnabled: true,
    hdrDefaultParams: HDR_PARAMS,
    ...overrides,
  };
}

function createMemoryStorage(initial: Record<string, Buffer | string> = {}) {
  const objects = new Map<string, Buffer>(
    Object.entries(initial).map(([k, v]) => [k, Buffer.isBuffer(v) ? v : Buffer.from(v)]),
  );
  return {
    objects,
    getBucketName: () => 'test-bucket',
    getSize: async (key: string) => objects.get(key)?.length,
    exists: async (key: string) => objects.has(key),
    read: async (key: string) => {
      const buf = objects.get(key);
      if (!buf) throw new Error(`Missing key: ${key}`);
      return buf;
    },
    readStream: async (key: string) => {
      const buf = objects.get(key);
      if (!buf) throw new Error(`Missing key: ${key}`);
      return Readable.from([buf]);
    },
    save: async (key: string, data: Buffer | string) => {
      objects.set(key, Buffer.isBuffer(data) ? data : Buffer.from(data));
    },
    uploadStream: (key: string, stream: Readable) =>
      new Promise<void>((resolve, reject) => {
        const chunks: Buffer[] = [];
        stream.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
        stream.on('end', () => {
          objects.set(key, Buffer.concat(chunks));
          resolve();
        });
        stream.on('error', reject);
      }),
    delete: async (key: string) => {
      objects.delete(key);
    },
    getPresignedUrl: async (key: string) => `https://files.test/${key}`,
    listObjects: async (prefix: string) => [...objects.keys()].filter((k) => k.startsWith(prefix)),
    listObjectsWithMetadata: async (prefix: string) =>
      [...objects.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, b]) => ({ key, size: b.length, lastModified: new Date() })),
    listMultipartUploads: async () => [],
  };
}

function readZipEntries(buffer: Buffer): Promise<Map<string, Buffer>> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (err, zip) => {
      if (err || !zip) return reject(err ?? new Error('Failed to open zip'));
      const entries = new Map<string, Buffer>();
      zip.on('entry', (entry: yauzl.Entry) => {
        zip.openReadStream(entry, (streamErr, stream) => {
          if (streamErr || !stream) return reject(streamErr ?? new Error('Failed to read zip entry'));
          const chunks: Buffer[] = [];
          stream.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
          stream.on('end', () => {
            entries.set(entry.fileName, Buffer.concat(chunks));
            zip.readEntry();
          });
        });
      });
      zip.on('end', () => resolve(entries));
      zip.on('error', reject);
      zip.readEntry();
    });
  });
}

describe('project-bundle Ultra HDR manifest support', () => {
  test('packs project HDR settings and rewrites album gain map paths while deduplicating shared keys', () => {
    const itemA: AlbumItem = {
      id: 'item-a',
      jobId: 'job-1',
      prompt: 'sunset',
      imageUrl: `${USER}/${PROJECT_ID}/a.png`,
      optimizedUrl: `${USER}/${PROJECT_ID}/a.opt.jpg`,
      size: 500,
      optimizedSize: 200,
      createdAt: 1,
      hdr: makeHdr('item-a'),
    };
    const itemB: AlbumItem = {
      id: 'item-b',
      jobId: 'job-2',
      prompt: 'portrait',
      imageUrl: `${USER}/${PROJECT_ID}/b.png`,
      size: 400,
      createdAt: 2,
      // No separate optimized copy: optGainMapUrl points at the same gain map as gainMapUrl.
      hdr: makeHdr('item-b', {
        optGainMapUrl: `hdr-gainmaps/${USER}/item-b_raw.jpg`,
        optGainMapSize: 120,
      }),
    };

    const manifest = buildProjectBundleManifest({
      project: makeProject(),
      workflow: [],
      album: [itemA, itemB],
    });

    expect(manifest.project.hdrEnabled).toBe(true);
    expect(manifest.project.hdrDefaultParams).toEqual(HDR_PARAMS);

    expect(manifest.album[0].hdr).toMatchObject({
      preset: 'cinema_dramatic',
      stops: 3.0,
      gainMapQuality: 98,
      gainMapScale: 2,
      status: 'ready',
      gainMapUrl: 'media/item-a_raw.jpg',
      optGainMapUrl: 'media/item-a_opt.jpg',
    });
    expect(manifest.album[1].hdr).toMatchObject({
      gainMapUrl: 'media/item-b_raw.jpg',
      optGainMapUrl: 'media/item-b_raw.jpg',
    });

    const sourceKeys = manifest.media.map((m) => m.sourceKey);
    expect(sourceKeys).toEqual([
      `${USER}/${PROJECT_ID}/a.png`,
      `${USER}/${PROJECT_ID}/a.opt.jpg`,
      `hdr-gainmaps/${USER}/item-a_raw.jpg`,
      `hdr-gainmaps/${USER}/item-a_opt.jpg`,
      `${USER}/${PROJECT_ID}/b.png`,
      `hdr-gainmaps/${USER}/item-b_raw.jpg`,
    ]);

    const parsed = parseProjectBundleManifest(JSON.parse(JSON.stringify(manifest)));
    expect(parsed.project.hdrEnabled).toBe(true);
    expect(parsed.project.hdrDefaultParams).toEqual(HDR_PARAMS);
    expect(parsed.album[0].hdr).toMatchObject({
      gainMapUrl: 'media/item-a_raw.jpg',
      optGainMapUrl: 'media/item-a_opt.jpg',
      status: 'ready',
    });
  });

  test('keeps a project or its album hidden from AI agents, and only when it was', () => {
    const roundTrip = (project: Project) =>
      parseProjectBundleManifest(JSON.parse(JSON.stringify(buildProjectBundleManifest({ project, workflow: [], album: [] })))).project;
    expect(roundTrip(makeProject({ albumAgentBlocked: true })).albumAgentBlocked).toBe(true);
    expect(roundTrip(makeProject({ agentBlocked: true })).agentBlocked).toBe(true);
    expect(roundTrip(makeProject())).not.toHaveProperty('albumAgentBlocked');
    expect(roundTrip(makeProject())).not.toHaveProperty('agentBlocked');
  });

  test('drops non-bundle gain map URLs and clamps out-of-range values during parse', () => {
    const parsed = parseProjectBundleManifest({
      kind: PROJECT_BUNDLE_KIND,
      formatVersion: PROJECT_BUNDLE_VERSION,
      project: {
        name: 'Sanitized',
        type: 'image',
        hdrEnabled: true,
        hdrDefaultParams: { preset: 'my-preset', stops: 99, knee: 0.1, curve: 5, sat: -1, gainMapQuality: 97, gainMapScale: 3 },
      },
      workflow: [],
      album: [
        {
          id: 'x',
          imageUrl: 'media/x.png',
          hdr: {
            stops: 2.5,
            knee: 0.55,
            curve: 1.2,
            sat: 0.25,
            gainMapQuality: 100,
            gainMapScale: 1,
            status: 'ready',
            gainMapUrl: 'https://evil.example/gm.jpg',
            optGainMapUrl: 'other-user/secret.jpg',
          },
        },
      ],
      media: [],
    });

    expect(parsed.project.hdrDefaultParams).toEqual({
      preset: 'my-preset',
      stops: 4,
      knee: 0.35,
      curve: 2,
      sat: 0,
      gainMapQuality: 98,
      gainMapScale: 2,
    });
    expect(parsed.album[0].hdr?.gainMapUrl).toBeUndefined();
    expect(parsed.album[0].hdr?.optGainMapUrl).toBeUndefined();
  });
});

describe('project bundle export & import round-trip with Ultra HDR gain maps', () => {
  test('exports gain maps into the bundle zip and restores project HDR settings, files, and DB rows on import', async () => {
    const rawImg = Buffer.from('RAW_PNG_BYTES');
    const optImg = Buffer.from('OPT_JPG_BYTES');
    const rawGm = Buffer.from('RAW_GAINMAP_BYTES_12345');
    const optGm = Buffer.from('OPT_GAINMAP_BYTES_678');

    const storage = createMemoryStorage({
      [`${USER}/${PROJECT_ID}/shot.png`]: rawImg,
      [`${USER}/${PROJECT_ID}/shot.opt.jpg`]: optImg,
      [`hdr-gainmaps/${USER}/item-1_raw.jpg`]: rawGm,
      [`hdr-gainmaps/${USER}/item-1_opt.jpg`]: optGm,
    });
    const exportStorage = createMemoryStorage();

    const albumItem: AlbumItem = {
      id: 'item-1',
      jobId: 'job-1',
      prompt: 'neon city',
      imageUrl: `https://test-bucket.s3.example.com/${USER}/${PROJECT_ID}/shot.png?sig=1`,
      optimizedUrl: `${USER}/${PROJECT_ID}/shot.opt.jpg`,
      size: rawImg.length,
      optimizedSize: optImg.length,
      createdAt: 1000,
      hdr: {
        ...makeHdr('item-1'),
        gainMapUrl: `https://test-bucket.s3.example.com/hdr-gainmaps/${USER}/item-1_raw.jpg?sig=2`,
        optGainMapUrl: `hdr-gainmaps/${USER}/item-1_opt.jpg`,
        gainMapSize: rawGm.length,
        optGainMapSize: optGm.length,
      },
    };
    const pendingItem: AlbumItem = {
      id: 'item-2',
      jobId: 'job-2',
      prompt: 'pending hdr',
      imageUrl: `${USER}/${PROJECT_ID}/shot.png`,
      size: rawImg.length,
      createdAt: 2000,
      hdr: {
        id: 'hdr-item-2',
        albumItemId: 'item-2',
        ...HDR_PARAMS,
        paramsHash: 'hash-2',
        status: 'processing',
      },
    };

    const exportTasks = new Map<string, any>();
    const importTasks = new Map<string, any>();
    const createdProjects: Project[] = [];
    const addedAlbumItems: Array<{ projectId: string; item: AlbumItem }> = [];
    const savedHdrRows: Array<{ projectId: string; albumItemId: string; hdr: any }> = [];

    const repository: any = {
      getProject: async () => makeProject(),
      getProjectWorkflow: async () => [],
      getProjectAlbum: async () => ({ items: [albumItem, pendingItem] }),
      getAllProjectNotes: async () => [],
      getStorageUsageAggregate: async () => ({ projects: 0, campaigns: 0, libraries: 0, archives: 0, trash: 0, staging: 0 }),
      getCompletedExportTasksMissingSize: async () => [],
      saveExportTask: async (_u: string, id: string, data: any) => { exportTasks.set(id, data); },
      getExportTask: async (_u: string, id: string) => exportTasks.get(id),
      updateExportTask: async (_u: string, id: string, data: any) => {
        if (!exportTasks.has(id)) return false;
        exportTasks.set(id, data);
        return true;
      },
      claimNextExportTask: async () => null,
      heartbeatExportTask: async (id: string) => exportTasks.has(id),
      saveProjectImportTask: async (_u: string, id: string, data: any) => { importTasks.set(id, { id, userId: USER, ...data }); },
      getProjectImportTask: async (_u: string, id: string) => importTasks.get(id),
      claimNextProjectImportTask: async () => null,
      foreignFiles: async () => [],
      createProject: async (_u: string, project: Project) => { createdProjects.push(project); },
      updateProject: async () => ({}),
      addAlbumItem: async (_u: string, projectId: string, item: AlbumItem) => { addedAlbumItems.push({ projectId, item }); },
      saveAlbumItemHdr: async (_u: string, projectId: string, albumItemId: string, hdr: any) => {
        savedHdrRows.push({ projectId, albumItemId, hdr });
      },
    };
    const userRepository: any = { findById: async () => ({ storageLimit: 1e9 }) };
    const exportManager = new ExportManager(repository, storage as any, exportStorage as any, userRepository);

    const started = await startProjectBundleExport(
      { repository, userRepository, storage: storage as any, exportStorage: exportStorage as any, exportManager },
      USER,
      { projectId: PROJECT_ID },
    );

    const queuedTask = exportTasks.get(started.taskId);
    await (exportManager as any).runExportTask(queuedTask);

    const finishedExport = exportTasks.get(started.taskId);
    expect(finishedExport.status).toBe('completed');
    const zipBuffer = exportStorage.objects.get(finishedExport.s3Key)!;
    const entries = await readZipEntries(zipBuffer);
    expect(entries.has('project.json')).toBe(true);
    expect(entries.get('media/item-1_raw.jpg')?.equals(rawGm)).toBe(true);
    expect(entries.get('media/item-1_opt.jpg')?.equals(optGm)).toBe(true);

    // Now import the bundle into a fresh storage bucket via ProjectImportManager.
    const targetStorage = createMemoryStorage();
    const targetExportStorage = createMemoryStorage({ [`${USER}/project-imports/imp-1/bundle.zip`]: zipBuffer });
    const kick = vi.fn();
    const importManager = new ProjectImportManager(
      repository,
      targetStorage as any,
      targetExportStorage as any,
      userRepository,
      undefined,
      undefined,
      { kick } as any,
    );

    await importManager.enqueue({
      userId: USER,
      taskId: 'imp-1',
      fileName: 'HDR_Project.zip',
      s3Key: `${USER}/project-imports/imp-1/bundle.zip`,
      size: zipBuffer.length,
    });
    importManager.stopWorkerLoop();

    await (importManager as any).runImportTask({
      id: 'imp-1',
      userId: USER,
      fileName: 'HDR_Project.zip',
      s3Key: `${USER}/project-imports/imp-1/bundle.zip`,
    });
    exportManager.stopWorkerLoop();

    expect(importTasks.get('imp-1')?.status).toBe('completed');
    expect(createdProjects).toHaveLength(1);
    const importedProject = createdProjects[0];
    expect(importedProject.hdrEnabled).toBe(true);
    expect(importedProject.hdrDefaultParams).toEqual(HDR_PARAMS);

    expect(addedAlbumItems).toHaveLength(2);
    const importedReadyId = addedAlbumItems[0].item.id;
    const importedPendingId = addedAlbumItems[1].item.id;
    expect(importedReadyId).not.toBe('item-1');

    expect(savedHdrRows).toHaveLength(2);
    const readyHdr = savedHdrRows.find((r) => r.albumItemId === importedReadyId)!;
    expect(readyHdr.hdr).toMatchObject({
      preset: 'cinema_dramatic',
      stops: 3.0,
      gainMapQuality: 98,
      gainMapScale: 2,
      status: 'ready',
      gainMapKey: hdrRawGainMapKey(USER, importedReadyId),
      optGainMapKey: hdrOptGainMapKey(USER, importedReadyId),
      gainMapSize: rawGm.length,
      optGainMapSize: optGm.length,
      generatedHash: 'hash-params-1',
    });
    expect(targetStorage.objects.get(hdrRawGainMapKey(USER, importedReadyId))?.equals(rawGm)).toBe(true);
    expect(targetStorage.objects.get(hdrOptGainMapKey(USER, importedReadyId))?.equals(optGm)).toBe(true);

    const pendingHdr = savedHdrRows.find((r) => r.albumItemId === importedPendingId)!;
    expect(pendingHdr.hdr).toMatchObject({
      status: 'pending',
      gainMapKey: null,
      optGainMapKey: null,
    });
    expect(kick).toHaveBeenCalledTimes(1);
  });

  test('missing gain map at bundle export downgrades ready to stale and cleans manifest', async () => {
    const rawImg = Buffer.from('RAW_PNG');
    const storage = createMemoryStorage({
      [`${USER}/${PROJECT_ID}/shot.png`]: rawImg,
    });
    const exportStorage = createMemoryStorage();
    const exportTasks = new Map<string, any>();
    const repository: any = {
      getProject: async () => makeProject(),
      getProjectWorkflow: async () => [],
      getProjectAlbum: async () => ({
        items: [
          {
            id: 'item-missing-gm',
            jobId: 'j1',
            prompt: 'test',
            imageUrl: `${USER}/${PROJECT_ID}/shot.png`,
            size: rawImg.length,
            createdAt: 1,
            hdr: makeHdr('item-missing-gm', { gainMapSize: undefined, optGainMapSize: undefined }),
          },
        ],
      }),
      getAllProjectNotes: async () => [],
      getStorageUsageAggregate: async () => ({ projects: 0, campaigns: 0, libraries: 0, archives: 0, trash: 0, staging: 0 }),
      getCompletedExportTasksMissingSize: async () => [],
      saveExportTask: async (_u: string, id: string, data: any) => { exportTasks.set(id, data); },
      claimNextExportTask: async () => null,
    };
    const userRepository: any = { findById: async () => ({ storageLimit: 1e9 }) };
    const exportManager = new ExportManager(repository, storage as any, exportStorage as any, userRepository);

    const started = await startProjectBundleExport(
      { repository, userRepository, storage: storage as any, exportStorage: exportStorage as any, exportManager },
      USER,
      { projectId: PROJECT_ID },
    );
    exportManager.stopWorkerLoop();
    const task = exportTasks.get(started.taskId);
    expect(task.bundleManifest.media.map((m: any) => m.path)).toEqual(['media/shot.png']);
    expect(task.bundleManifest.album[0].hdr).toMatchObject({
      status: 'stale',
      gainMapUrl: undefined,
      optGainMapUrl: undefined,
      generatedHash: undefined,
    });
  });

  test('import quota check counts gain map bytes', async () => {
    const manifest = {
      kind: PROJECT_BUNDLE_KIND,
      formatVersion: PROJECT_BUNDLE_VERSION,
      project: { name: 'Quota Test', type: 'image' },
      workflow: [],
      album: [
        {
          id: 'a1',
          prompt: 'x',
          imageUrl: 'media/a.png',
          hdr: {
            stops: 2.5,
            knee: 0.55,
            curve: 1.2,
            sat: 0.25,
            gainMapQuality: 100,
            gainMapScale: 1,
            status: 'ready',
            gainMapUrl: 'media/a_gm.jpg',
          },
        },
      ],
      media: [],
    };
    const zipBuffer = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      const out = new PassThrough().on('data', (c) => chunks.push(c)).on('end', () => resolve(Buffer.concat(chunks)));
      const archive = new ZipArchive({ zlib: { level: 0 } }).on('error', reject);
      archive.pipe(out);
      archive.append(JSON.stringify(manifest), { name: 'project.json' });
      archive.append(Buffer.alloc(100), { name: 'media/a.png' });
      archive.append(Buffer.alloc(500), { name: 'media/a_gm.jpg' });
      void archive.finalize();
    });

    const importTasks = new Map<string, any>();
    const repository: any = {
      getStorageUsageAggregate: async () => ({ projects: 0, campaigns: 0, libraries: 0, archives: 0, trash: 0, staging: 0 }),
      getCompletedExportTasksMissingSize: async () => [],
      saveProjectImportTask: async (_u: string, id: string, data: any) => { importTasks.set(id, { id, userId: USER, ...data }); },
      getProjectImportTask: async (_u: string, id: string) => importTasks.get(id),
      claimNextProjectImportTask: async () => null,
    };
    const storage = createMemoryStorage();
    const exportStorage = createMemoryStorage({ [`${USER}/project-imports/imp-q/bundle.zip`]: zipBuffer });
    // Allows 100 bytes for a.png, but rejects 100 + 500 = 600 bytes with gain map.
    const userRepository: any = { findById: async () => ({ storageLimit: 400 }) };
    const importManager = new ProjectImportManager(repository, storage as any, exportStorage as any, userRepository);

    await importManager.enqueue({
      userId: USER,
      taskId: 'imp-q',
      fileName: 'Quota.zip',
      s3Key: `${USER}/project-imports/imp-q/bundle.zip`,
      size: zipBuffer.length,
    });
    importManager.stopWorkerLoop();

    await (importManager as any).runImportTask({
      id: 'imp-q',
      userId: USER,
      fileName: 'Quota.zip',
      s3Key: `${USER}/project-imports/imp-q/bundle.zip`,
    });

    expect(importTasks.get('imp-q')?.status).toBe('failed');
    expect(importTasks.get('imp-q')?.error).toMatch(/Storage quota exceeded/i);
  });
});

describe('web & MCP export alignment', () => {
  test('startProjectAlbumExport resolves auto Ultra HDR from ready items and includes gain map sizes in estimate', async () => {
    const startExport = vi.fn(async () => 'task-auto');
    const makeDeps = (items: AlbumItem[]) => ({
      repository: {
        getProject: async () => makeProject(),
        getProjectAlbum: async () => ({ items }),
        getStorageUsageAggregate: async () => ({ projects: 0, campaigns: 0, libraries: 0, archives: 0, trash: 0, staging: 0 }),
        getCompletedExportTasksMissingSize: async () => [],
      } as any,
      userRepository: { findById: async () => ({ storageLimit: 1e9 }) } as any,
      storage: { getSize: async () => 100 } as any,
      exportStorage: {} as any,
      exportManager: { startExport } as any,
    });

    const readyStart = await startProjectAlbumExport(
      makeDeps([{ id: 'i1', jobId: '', prompt: '', imageUrl: 'u/1.png', size: 1000, createdAt: 1, hdr: makeHdr('i1', { gainMapSize: 250 }) }]),
      USER,
      { projectId: PROJECT_ID, includeUltraHdr: 'auto' },
    );
    expect(readyStart.estimatedSize).toBe(1250);
    expect(startExport).toHaveBeenLastCalledWith(
      USER,
      PROJECT_ID,
      'HDR Project',
      expect.any(Array),
      undefined,
      { exportVersion: 'raw', includeUltraHdr: true },
    );

    const sdrStart = await startProjectAlbumExport(
      makeDeps([{ id: 'i2', jobId: '', prompt: '', imageUrl: 'u/2.png', size: 1000, createdAt: 1 }]),
      USER,
      { projectId: PROJECT_ID, includeUltraHdr: 'auto' },
    );
    expect(sdrStart.estimatedSize).toBe(1000);
    expect(startExport).toHaveBeenLastCalledWith(
      USER,
      PROJECT_ID,
      'HDR Project',
      expect.any(Array),
      undefined,
      { exportVersion: 'raw' },
    );
  });

  test('export_project_album and export_album_hdr MCP tools align on Ultra HDR, maxDimension, and export task shape', async () => {
    const tasks = new Map<string, any>();
    let seq = 0;
    const exportManager = {
      startExport: vi.fn(async (_u: string, projectId: string | undefined, projectName: string, items: any[], packageName?: string, metadata: Record<string, unknown> = {}) => {
        const id = `task-${++seq}`;
        tasks.set(id, {
          id,
          projectId,
          projectName,
          packageName: packageName ?? `${projectName}.zip`,
          status: 'completed',
          current: items.length,
          total: items.length,
          size: 2048,
          downloadUrl: `https://dl.test/${id}.zip`,
          createdAt: Date.now(),
          ...metadata,
        });
        return id;
      }),
      getTask: vi.fn(async (_u: string, id: string) => tasks.get(id)),
    };

    const readyItem: AlbumItem = {
      id: 'item-1',
      jobId: 'j1',
      prompt: 'hi',
      imageUrl: `${USER}/${PROJECT_ID}/1.png`,
      size: 500,
      createdAt: 1,
      hdr: makeHdr('item-1'),
    };
    const deps: any = {
      repository: {
        getProject: async () => makeProject(),
        getProjectAlbum: async () => ({ items: [readyItem] }),
        getTrashedProjectIds: async () => [],
        getStorageUsageAggregate: async () => ({ projects: 0, campaigns: 0, libraries: 0, archives: 0, trash: 0, staging: 0 }),
        getCompletedExportTasksMissingSize: async () => [],
      },
      userRepository: { findById: async () => ({ storageLimit: 1e9 }) },
      providerRepository: {},
      storage: { getSize: async () => 500, getBucketName: () => 'test-bucket' },
      exportStorage: {},
      exportManager,
      queueManager: {},
      prisma: { postWatermarkSetting: { findUnique: async () => null }, project: { findMany: async () => [] } },
    };

    const tools = new Map(createAssistantToolDefinitions(deps).map((t) => [t.name, t]));
    const exportAlbum = tools.get('export_project_album')!;
    const exportHdr = tools.get('export_album_hdr')!;

    // 1. export_project_album defaults Ultra HDR on when ready gain maps exist
    const autoRes = await exportAlbum.handler(USER, { project_id: PROJECT_ID, export_version: 'raw', wait_seconds: 10 });
    const autoJson = JSON.parse(autoRes.text);
    expect(autoJson).toMatchObject({ status: 'completed', includeUltraHdr: true, watermarked: false, downloadUrl: 'https://dl.test/task-1.zip' });

    // 2. export_project_album supports explicit opt-out and max_dimension with watermark
    const optOutRes = await exportAlbum.handler(USER, {
      project_id: PROJECT_ID,
      export_version: 'optimized',
      include_ultra_hdr: false,
      watermark_settings: { text: 'WM' },
      max_dimension: 1600,
      wait_seconds: 10,
    });
    const optOutJson = JSON.parse(optOutRes.text);
    expect(optOutJson).toMatchObject({
      status: 'completed',
      includeUltraHdr: false,
      watermarked: true,
      exportVersion: 'optimized',
      maxDimension: 1600,
    });

    // 3. export_album_hdr supports exportVersion, maxDimension, waitSeconds, and returns downloadUrl + includeUltraHdr
    const hdrRes = await exportHdr.handler(USER, {
      projectId: PROJECT_ID,
      exportVersion: 'optimized',
      watermarkSettings: { text: 'HDR WM' },
      maxDimension: 1024,
      waitSeconds: 10,
    });
    const hdrJson = JSON.parse(hdrRes.text);
    expect(hdrJson).toMatchObject({
      status: 'completed',
      includeUltraHdr: true,
      watermarked: true,
      exportVersion: 'optimized',
      maxDimension: 1024,
      itemCount: 1,
      downloadUrl: 'https://dl.test/task-3.zip',
    });

    // 4. tool-confirmation summarizes Ultra HDR & maxDimension accurately
    const summary = summarizeToolEffect(
      { name: 'export_project_album', title: 'Export Project Album', category: 'mutate' },
      { project_id: PROJECT_ID, include_ultra_hdr: true, watermark_settings: { text: 'WM' }, max_dimension: 1600 },
    );
    expect(summary).toContain('as Ultra HDR');
    expect(summary).toContain('max 1600px');
  });

  test('POST /api/projects/:projectId/hdr/export enforces storage quota via startProjectAlbumExport', async () => {
    const cookie = { headers: { Cookie: `token=${signToken({ userId: USER, email: 'a@example.test', role: 'user', sessionVersion: 0 })}` } };
    const router = createUltraHdrRouter(
      { project: { findFirst: async () => ({ id: PROJECT_ID, name: 'HDR Project' }) } } as any,
      { getSize: async () => 5000 } as any,
      {} as any,
      { startExport: vi.fn() } as any,
      {} as any,
      undefined,
      {
        repository: {
          getProject: async () => makeProject(),
          getProjectAlbum: async () => ({ items: [{ id: 'i1', imageUrl: 'u/1.png', size: 5000 }] }),
          getStorageUsageAggregate: async () => ({ projects: 0, campaigns: 0, libraries: 0, archives: 0, trash: 0, staging: 0 }),
          getCompletedExportTasksMissingSize: async () => [],
        } as any,
        userRepository: { findById: async () => ({ storageLimit: 100 }) } as any,
        exportStorage: {} as any,
      },
    );

    const res = await router.request(`/api/projects/${PROJECT_ID}/hdr/export`, {
      method: 'POST',
      headers: { ...cookie.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toMatch(/Storage limit exceeded/i);
  });
});
