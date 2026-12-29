// Round-trip a project with Ultra HDR settings and gain maps through
// Project Bundle export -> import against the real database and S3 server.
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { ExportManager } from '../../server/queue/export-manager';
import { ProjectImportManager } from '../../server/queue/project-import-manager';
import { hdrOptGainMapKey, hdrRawGainMapKey } from '../../server/queue/ultra-hdr-queue';
import { startProjectBundleExport } from '../../server/services/project-export';
import { createTestApp, uid, type TestApp, type TestUser } from '../support/test-app';

let ctx: TestApp;
let user: TestUser;

const IMG_BYTES = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const RAW_GM_BYTES = Buffer.from('RAW-GAINMAP-INTEGRATION-TEST');
const OPT_GM_BYTES = Buffer.from('OPT-GAINMAP-INTEGRATION-TEST');

beforeAll(async () => {
  ctx = await createTestApp();
  user = await ctx.createUser();
});

afterAll(async () => {
  await ctx?.close();
});

describe('project bundle Ultra HDR integration round-trip', () => {
  test('exports and re-imports project HDR settings, AlbumItemHdr rows, and gain map files', async () => {
    const projectId = uid('proj');
    const itemId = uid('item');
    const rawKey = `${user.id}/${projectId}/${itemId}.png`;
    const optKey = `${user.id}/${projectId}/${itemId}.opt.jpg`;
    const rawGmKey = hdrRawGainMapKey(user.id, itemId);
    const optGmKey = hdrOptGainMapKey(user.id, itemId);

    await Promise.all([
      ctx.storage.save(rawKey, IMG_BYTES, 'image/png'),
      ctx.storage.save(optKey, IMG_BYTES, 'image/jpeg'),
      ctx.storage.save(rawGmKey, RAW_GM_BYTES, 'image/jpeg'),
      ctx.storage.save(optGmKey, OPT_GM_BYTES, 'image/jpeg'),
    ]);

    const defaultParams = {
      preset: 'cinema_dramatic',
      stops: 3.0,
      knee: 0.55,
      curve: 1.2,
      sat: 0.25,
      gainMapQuality: 98,
      gainMapScale: 2,
    };

    await ctx.prisma.project.create({
      data: {
        id: projectId,
        userId: user.id,
        name: 'HDR Bundle Roundtrip',
        type: 'image',
        hdrEnabled: true,
        hdrDefaultParams: defaultParams,
      },
    });
    await ctx.prisma.albumItem.create({
      data: {
        id: itemId,
        projectId,
        userId: user.id,
        prompt: 'hdr shot',
        format: 'png',
        imageUrl: rawKey,
        optimizedUrl: optKey,
        size: BigInt(IMG_BYTES.length),
        optimizedSize: BigInt(IMG_BYTES.length),
      },
    });
    await ctx.prisma.albumItemHdr.create({
      data: {
        albumItemId: itemId,
        projectId,
        userId: user.id,
        ...defaultParams,
        paramsHash: 'hdrhash123',
        status: 'ready',
        gainMapKey: rawGmKey,
        gainMapSize: BigInt(RAW_GM_BYTES.length),
        optGainMapKey: optGmKey,
        optGainMapSize: BigInt(OPT_GM_BYTES.length),
        gainMapMetadata: { maxContentBoost: 11.313708, minContentBoost: 1, hdrCapacityMax: 8, channels: 3 },
        generatedHash: 'hdrhash123',
        generatedAt: new Date(1700000000000),
      },
    });

    const exportManager = new ExportManager(ctx.repository, ctx.storage, ctx.exportStorage, ctx.userRepository, ctx.prisma);
    exportManager.startWorkerLoop();
    let exportTask: any;
    try {
      const started = await startProjectBundleExport(
        {
          repository: ctx.repository,
          userRepository: ctx.userRepository,
          storage: ctx.storage,
          exportStorage: ctx.exportStorage,
          exportManager,
        },
        user.id,
        { projectId },
      );
      await expect.poll(async () => (await ctx.repository.getExportTask(user.id, started.taskId))?.status, { timeout: 15_000 }).toMatch(/completed|failed/);
      exportTask = await ctx.repository.getExportTask(user.id, started.taskId);
    } finally {
      exportManager.stopWorkerLoop();
    }
    expect(exportTask?.status).toBe('completed');

    const bundleKey = ProjectImportManager.uploadKey(user.id, uid('imp'));
    const bundleBytes = await ctx.exportStorage.read(exportTask.s3Key);
    await ctx.exportStorage.save(bundleKey, bundleBytes, 'application/zip');

    const importTaskId = uid('imptask');
    const importManager = new ProjectImportManager(
      ctx.repository,
      ctx.storage,
      ctx.exportStorage,
      ctx.userRepository,
      undefined,
      ctx.prisma,
    );
    importManager.startWorkerLoop();
    let importTask: any;
    try {
      await importManager.enqueue({
        userId: user.id,
        taskId: importTaskId,
        fileName: 'HDR_Bundle.zip',
        s3Key: bundleKey,
        size: bundleBytes.length,
      });
      await expect.poll(async () => (await ctx.repository.getProjectImportTask(user.id, importTaskId))?.status, { timeout: 15_000 }).toMatch(/completed|failed/);
      importTask = await ctx.repository.getProjectImportTask(user.id, importTaskId);
    } finally {
      importManager.stopWorkerLoop();
    }
    expect(importTask?.status).toBe('completed');

    const importedProject = await ctx.prisma.project.findUniqueOrThrow({ where: { id: importTask.projectId } });
    expect(importedProject.hdrEnabled).toBe(true);
    expect(importedProject.hdrDefaultParams).toEqual(defaultParams);

    const [importedItem] = await ctx.prisma.albumItem.findMany({
      where: { projectId: importedProject.id },
      include: { hdr: true },
    });
    expect(importedItem).toBeDefined();
    expect(importedItem.id).not.toBe(itemId);
    expect(importedItem.hdr).toMatchObject({
      preset: 'cinema_dramatic',
      stops: 3.0,
      gainMapQuality: 98,
      gainMapScale: 2,
      status: 'ready',
      gainMapKey: hdrRawGainMapKey(user.id, importedItem.id),
      optGainMapKey: hdrOptGainMapKey(user.id, importedItem.id),
      generatedHash: 'hdrhash123',
    });
    expect((await ctx.storage.read(importedItem.hdr!.gainMapKey!)).equals(RAW_GM_BYTES)).toBe(true);
    expect((await ctx.storage.read(importedItem.hdr!.optGainMapKey!)).equals(OPT_GM_BYTES)).toBe(true);
  });
});
