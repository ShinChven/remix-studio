import { Readable } from 'node:stream';
import sharp from 'sharp';
import yauzl from 'yauzl';
import { describe, expect, test, vi } from 'vitest';
import { ExportManager, resolveExportSource } from '../../../server/queue/export-manager';
import { DEFAULT_ULTRA_HDR_PARAMS, hashUltraHdrParams, ultraHdrExportFileName } from '../../../server/services/ultra-hdr/constants';
import { ProjectExportError, startProjectAlbumExport } from '../../../server/services/project-export';
import { isWatermarkableAlbumItem } from '../../../src/lib/project-media';
import {
  applyPostWatermark,
  exportMaxDimensionSchema,
  normalizePostWatermarkPayload,
  watermarkExportFileName,
} from '../../../server/utils/watermark';

const USER = 'user-1';

const WATERMARK = normalizePostWatermarkPayload({
  enabled: true,
  text: 'PREVIEW',
  position: 'center',
  fontSize: 120,
  opacity: 1,
  color: '#ff0000',
});

async function solidImage(
  width: number,
  height: number,
  color: { r: number; g: number; b: number; alpha?: number },
  format: 'png' | 'jpeg' = 'png',
  orientation?: number,
) {
  let pipeline = sharp({
    create: {
      width,
      height,
      channels: color.alpha !== undefined ? 4 : 3,
      background: color,
    },
  });
  if (orientation) pipeline = pipeline.withMetadata({ orientation });
  return format === 'jpeg' ? pipeline.jpeg({ quality: 95 }).toBuffer() : pipeline.png().toBuffer();
}

async function regionStats(buffer: Buffer, region: { left: number; top: number; width: number; height: number }) {
  return sharp(await sharp(buffer).extract(region).toBuffer()).stats();
}

function readZipEntries(buffer: Buffer): Promise<Map<string, Buffer>> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (error, zip) => {
      if (error || !zip) return reject(error);
      const entries = new Map<string, Buffer>();
      zip.on('entry', (entry: yauzl.Entry) => {
        zip.openReadStream(entry, (streamError, stream) => {
          if (streamError || !stream) return reject(streamError);
          const chunks: Buffer[] = [];
          stream.on('data', (chunk: Buffer) => chunks.push(chunk));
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

function makeHarness(files: Map<string, Buffer>, prisma?: any) {
  const savedExports = new Map<string, Buffer>();
  const tasks = new Map<string, any>();

  const imageStorage = {
    getSize: async (key: string) => files.get(key)?.length,
    read: async (key: string) => {
      const buf = files.get(key);
      if (!buf) throw new Error(`Missing file ${key}`);
      return Buffer.from(buf);
    },
    readStream: async (key: string) => {
      const buf = files.get(key);
      if (!buf) throw new Error(`Missing file ${key}`);
      return Readable.from([Buffer.from(buf)]);
    },
  };

  const exportStorage = {
    uploadStream: (key: string, stream: Readable) =>
      new Promise<void>((resolve, reject) => {
        const chunks: Buffer[] = [];
        stream.on('data', (chunk: Buffer) => chunks.push(chunk));
        stream.on('end', () => {
          savedExports.set(key, Buffer.concat(chunks));
          resolve();
        });
        stream.on('error', reject);
      }),
    listObjects: async (prefix: string) => [...savedExports.keys()].filter((k) => k.startsWith(prefix)),
    delete: async (key: string) => { savedExports.delete(key); },
    listMultipartUploads: async () => [],
  };

  const repository = {
    getExportTask: async (_userId: string, id: string) => (tasks.has(id) ? { ...tasks.get(id) } : undefined),
    updateExportTask: async (_userId: string, id: string, data: any) => {
      if (!tasks.has(id)) return false;
      tasks.set(id, data);
      return true;
    },
    heartbeatExportTask: async (id: string) => tasks.has(id),
    getStorageUsageAggregate: async () => ({ projects: 0, campaigns: 0, libraries: 0, archives: 0, trash: 0, staging: 0 }),
    getCompletedExportTasksMissingSize: async () => [],
  };

  const userRepository = {
    findById: async () => ({ storageLimit: 1e12 }),
  };

  const manager = new ExportManager(
    repository as any,
    imageStorage as any,
    exportStorage as any,
    userRepository as any,
    prisma,
  );

  return { manager, tasks, savedExports };
}

describe('watermarkExportFileName', () => {
  test('replaces image extensions with _watermark.jpg and sanitizes unsafe characters', () => {
    expect(watermarkExportFileName('photo.png')).toBe('photo_watermark.jpg');
    expect(watermarkExportFileName('frame.WEBP')).toBe('frame_watermark.jpg');
    expect(watermarkExportFileName('shot:01/02.jpeg')).toBe('shot_01_02_watermark.jpg');
    expect(watermarkExportFileName('noext')).toBe('noext_watermark.jpg');
    expect(watermarkExportFileName('   ')).toBe('image_watermark.jpg');
  });
});

describe('ultraHdrExportFileName', () => {
  test('appends _HDR.jpg and _HDR_watermark.jpg without duplicating suffixes or stripping stem dots', () => {
    expect(ultraHdrExportFileName('photo.png')).toBe('photo_HDR.jpg');
    expect(ultraHdrExportFileName('frame.WEBP')).toBe('frame_HDR.jpg');
    expect(ultraHdrExportFileName('shot.01.png')).toBe('shot.01_HDR.jpg');
    expect(ultraHdrExportFileName('v1.2')).toBe('v1.2_HDR.jpg');
    expect(ultraHdrExportFileName('photo_HDR.jpg')).toBe('photo_HDR.jpg');
    expect(ultraHdrExportFileName('photo_HDR_HDR.jpg')).toBe('photo_HDR.jpg');
    expect(ultraHdrExportFileName('photo_hdr.png')).toBe('photo_HDR.jpg');
    expect(ultraHdrExportFileName('photo.png', { watermarked: true })).toBe('photo_HDR_watermark.jpg');
    expect(ultraHdrExportFileName('photo_HDR.jpg', { watermarked: true })).toBe('photo_HDR_watermark.jpg');
    expect(ultraHdrExportFileName('photo_watermark.jpg', { watermarked: true })).toBe('photo_HDR_watermark.jpg');
    expect(ultraHdrExportFileName('photo_HDR_watermark.jpg', { watermarked: true })).toBe('photo_HDR_watermark.jpg');
    expect(ultraHdrExportFileName('photo_watermark_HDR.jpg', { watermarked: true })).toBe('photo_HDR_watermark.jpg');
    expect(ultraHdrExportFileName('shot:01/02.jpeg')).toBe('shot_01_02_HDR.jpg');
    expect(ultraHdrExportFileName('noext')).toBe('noext_HDR.jpg');
    expect(ultraHdrExportFileName('   ')).toBe('image_HDR.jpg');
  });
});

describe('exportMaxDimensionSchema', () => {
  test('accepts practical preview dimensions and rejects invalid values', () => {
    expect(exportMaxDimensionSchema.parse(1024)).toBe(1024);
    expect(exportMaxDimensionSchema.parse(1600)).toBe(1600);
    expect(exportMaxDimensionSchema.parse(2048)).toBe(2048);
    expect(exportMaxDimensionSchema.safeParse(100).success).toBe(false);
    expect(exportMaxDimensionSchema.safeParse(1600.5).success).toBe(false);
    expect(exportMaxDimensionSchema.safeParse(10000).success).toBe(false);
  });
});

describe('applyPostWatermark with maxDimension', () => {
  test('downscales landscape images before drawing the watermark', async () => {
    const src = await solidImage(2000, 1000, { r: 20, g: 20, b: 20 }, 'png');
    const out = await applyPostWatermark(src, WATERMARK, { maxDimension: 1024 });
    const meta = await sharp(out).metadata();

    expect([meta.format, meta.width, meta.height]).toEqual(['jpeg', 1024, 512]);
    const centre = await regionStats(out, { left: 312, top: 206, width: 400, height: 100 });
    expect(centre.channels[0].max).toBeGreaterThan(200);
  });

  test('downscales portrait images by the longest edge', async () => {
    const src = await solidImage(1000, 2000, { r: 20, g: 20, b: 20 }, 'png');
    const out = await applyPostWatermark(src, WATERMARK, { maxDimension: 1024 });
    const meta = await sharp(out).metadata();

    expect([meta.format, meta.width, meta.height]).toEqual(['jpeg', 512, 1024]);
  });

  test('does not enlarge images already smaller than maxDimension', async () => {
    const src = await solidImage(600, 400, { r: 20, g: 20, b: 20 }, 'png');
    const out = await applyPostWatermark(src, WATERMARK, { maxDimension: 1024 });
    const meta = await sharp(out).metadata();

    expect([meta.format, meta.width, meta.height]).toEqual(['jpeg', 600, 400]);
  });

  test('auto-orients EXIF-rotated images before resizing and watermarking', async () => {
    const src = await solidImage(1600, 800, { r: 20, g: 20, b: 20 }, 'jpeg', 6);
    const out = await applyPostWatermark(src, WATERMARK, { maxDimension: 1024 });
    const meta = await sharp(out).metadata();

    expect([meta.width, meta.height]).toEqual([512, 1024]);
  });

  test('handles grayscale and alpha PNG inputs with a colored watermark', async () => {
    const gray = await sharp({ create: { width: 1200, height: 800, channels: 3, background: { r: 40, g: 40, b: 40 } } })
      .toColourspace('b-w')
      .png()
      .toBuffer();
    const grayOut = await applyPostWatermark(gray, WATERMARK, { maxDimension: 1024 });
    const grayCentre = await regionStats(grayOut, { left: 300, top: 290, width: 424, height: 100 });
    expect(grayCentre.channels[0].max).toBeGreaterThan(200);
    expect(grayCentre.channels[1].min).toBeLessThan(80);

    const alpha = await solidImage(1200, 800, { r: 30, g: 30, b: 30, alpha: 0.8 }, 'png');
    const alphaOut = await applyPostWatermark(alpha, WATERMARK, { maxDimension: 1024 });
    const alphaMeta = await sharp(alphaOut).metadata();
    expect([alphaMeta.format, alphaMeta.width, alphaMeta.height]).toEqual(['jpeg', 1024, 683]);
  });
});

describe('ExportManager watermarked album export', () => {
  test('writes _watermark.jpg files resized and watermarked, leaves sources unchanged, and records metadata', async () => {
    const imgA = await solidImage(1600, 800, { r: 20, g: 20, b: 20 }, 'png');
    const imgB = await solidImage(1200, 1200, { r: 20, g: 20, b: 20 }, 'png');
    const imgASnapshot = Buffer.from(imgA);
    const imgBSnapshot = Buffer.from(imgB);
    const files = new Map<string, Buffer>([
      [`${USER}/proj/a.png`, imgA],
      [`${USER}/proj/b.png`, imgB],
    ]);

    const { manager, tasks, savedExports } = makeHarness(files);
    const task = {
      id: 'wm-1',
      userId: USER,
      projectName: 'Album',
      packageName: 'Preview_watermark.zip',
      status: 'processing',
      current: 0,
      total: 2,
      createdAt: Date.now(),
      watermarkSettings: WATERMARK,
      maxDimension: 1024,
      items: [
        { id: 'i1', imageUrl: `${USER}/proj/a.png`, format: 'png' },
        { id: 'i2', imageUrl: `${USER}/proj/b.png`, format: 'png' },
      ],
    };
    tasks.set(task.id, { ...task });

    await (manager as any).runExportTask(task);

    const saved = tasks.get(task.id);
    expect(saved.status).toBe('completed');
    expect(saved.watermarked).toBe(true);
    expect(saved.watermarkedCount).toBe(2);
    expect(saved.skippedWatermarkCount).toBeUndefined();
    expect(saved.maxDimension).toBe(1024);

    // Source files were never mutated.
    expect(files.get(`${USER}/proj/a.png`)?.equals(imgASnapshot)).toBe(true);
    expect(files.get(`${USER}/proj/b.png`)?.equals(imgBSnapshot)).toBe(true);

    const zip = await readZipEntries(savedExports.get(saved.s3Key)!);
    expect([...zip.keys()].sort()).toEqual(['a_watermark.jpg', 'b_watermark.jpg']);
    const metaA = await sharp(zip.get('a_watermark.jpg')!).metadata();
    expect([metaA.format, metaA.width, metaA.height]).toEqual(['jpeg', 1024, 512]);
    const centreA = await regionStats(zip.get('a_watermark.jpg')!, { left: 312, top: 206, width: 400, height: 100 });
    expect(centreA.channels[0].max).toBeGreaterThan(200);
  });

  test('disambiguates duplicate watermarked filenames while keeping _watermark.jpg', async () => {
    const img = await solidImage(800, 600, { r: 20, g: 20, b: 20 }, 'png');
    const files = new Map<string, Buffer>([
      [`${USER}/p1/photo.png`, img],
      [`${USER}/p2/photo.png`, img],
    ]);
    const { manager, tasks, savedExports } = makeHarness(files);
    const task = {
      id: 'wm-dup',
      userId: USER,
      projectName: 'Album',
      packageName: 'Dup.zip',
      status: 'processing',
      current: 0,
      total: 2,
      createdAt: Date.now(),
      watermarkSettings: WATERMARK,
      items: [
        { id: 'i1', imageUrl: `${USER}/p1/photo.png`, format: 'png' },
        { id: 'i2', imageUrl: `${USER}/p2/photo.png`, format: 'png' },
      ],
    };
    tasks.set(task.id, { ...task });

    await (manager as any).runExportTask(task);
    const zip = await readZipEntries(savedExports.get(tasks.get(task.id).s3Key)!);
    expect([...zip.keys()].sort()).toEqual(['2_photo_watermark.jpg', 'photo_watermark.jpg']);
  });

  test('leaves non-image items unchanged in a mixed album and records counts', async () => {
    const img = await solidImage(1200, 800, { r: 20, g: 20, b: 20 }, 'png');
    const video = Buffer.from('not-a-real-mp4-stream');
    const files = new Map<string, Buffer>([
      [`${USER}/proj/shot.png`, img],
      [`${USER}/proj/clip.mp4`, video],
    ]);
    const { manager, tasks, savedExports } = makeHarness(files);
    const task = {
      id: 'wm-mixed',
      userId: USER,
      projectName: 'Mixed',
      packageName: 'Mixed_watermark.zip',
      status: 'processing',
      current: 0,
      total: 2,
      createdAt: Date.now(),
      watermarkSettings: WATERMARK,
      maxDimension: 1024,
      items: [
        { id: 'i1', imageUrl: `${USER}/proj/shot.png`, format: 'png' },
        { id: 'i2', imageUrl: `${USER}/proj/clip.mp4`, format: 'mp4' },
      ],
    };
    tasks.set(task.id, { ...task });

    await (manager as any).runExportTask(task);

    const saved = tasks.get(task.id);
    expect(saved.status).toBe('completed');
    expect(saved.watermarked).toBe(true);
    expect(saved.watermarkedCount).toBe(1);
    expect(saved.skippedWatermarkCount).toBe(1);

    const zip = await readZipEntries(savedExports.get(saved.s3Key)!);
    expect([...zip.keys()].sort()).toEqual(['clip.mp4', 'shot_watermark.jpg']);
    expect(zip.get('clip.mp4')?.equals(video)).toBe(true);
  });

  test('marks export not watermarked when text is empty or watermark is disabled', async () => {
    const img = await solidImage(400, 300, { r: 20, g: 20, b: 20 }, 'png');
    const files = new Map<string, Buffer>([[`${USER}/proj/a.png`, img]]);
    const { manager, tasks, savedExports } = makeHarness(files);
    const task = {
      id: 'wm-off',
      userId: USER,
      projectName: 'Album',
      packageName: 'Plain.zip',
      status: 'processing',
      current: 0,
      total: 1,
      createdAt: Date.now(),
      watermarkSettings: { ...WATERMARK, text: '   ' },
      items: [{ id: 'i1', imageUrl: `${USER}/proj/a.png`, format: 'png' }],
    };
    tasks.set(task.id, { ...task });

    await (manager as any).runExportTask(task);

    const saved = tasks.get(task.id);
    expect(saved.status).toBe('completed');
    expect(saved.watermarked).toBe(false);
    expect(saved.watermarkedCount).toBeUndefined();
    const zip = await readZipEntries(savedExports.get(saved.s3Key)!);
    expect([...zip.keys()]).toEqual(['a.png']);
    expect(zip.get('a.png')?.equals(img)).toBe(true);
  });

  test('ignores watermarkSettings and maxDimension on project bundles', async () => {
    const img = await solidImage(1400, 900, { r: 20, g: 20, b: 20 }, 'png');
    const files = new Map<string, Buffer>([[`${USER}/proj/a.png`, img]]);
    const { manager, tasks, savedExports } = makeHarness(files);
    const task = {
      id: 'bundle-1',
      userId: USER,
      projectName: 'Bundle',
      packageName: 'Bundle.zip',
      status: 'processing',
      current: 0,
      total: 1,
      createdAt: Date.now(),
      bundleManifest: { version: 1, project: {}, workflow: [], album: [], media: [] },
      watermarkSettings: WATERMARK,
      maxDimension: 1024,
      items: [{ id: 'i1', imageUrl: `${USER}/proj/a.png`, exportName: 'media/a.png' }],
    };
    tasks.set(task.id, { ...task });

    await (manager as any).runExportTask(task);

    const saved = tasks.get(task.id);
    expect(saved.status).toBe('completed');
    expect(saved.watermarked).toBe(false);
    const zip = await readZipEntries(savedExports.get(saved.s3Key)!);
    expect(zip.get('media/a.png')?.equals(img)).toBe(true);
  });

  test('watermarks uploaded GIFs (format unset) into resized _watermark.jpg instead of copying original bytes', async () => {
    const gif = await sharp({
      create: { width: 1600, height: 800, channels: 3, background: { r: 20, g: 20, b: 20 } },
    }).gif().toBuffer();
    const gifSnapshot = Buffer.from(gif);
    const files = new Map<string, Buffer>([[`${USER}/proj/anim.gif`, gif]]);
    const item = { id: 'gif-1', imageUrl: `${USER}/proj/anim.gif` } as any;
    expect(isWatermarkableAlbumItem(item)).toBe(true);

    const { manager, tasks, savedExports } = makeHarness(files);
    const task = {
      id: 'wm-gif',
      userId: USER,
      projectName: 'Album',
      packageName: 'Gif_watermark.zip',
      status: 'processing',
      current: 0,
      total: 1,
      createdAt: Date.now(),
      watermarkSettings: WATERMARK,
      maxDimension: 1024,
      items: [item],
    };
    tasks.set(task.id, { ...task });

    await (manager as any).runExportTask(task);

    const saved = tasks.get(task.id);
    expect(saved.status).toBe('completed');
    expect(saved.watermarked).toBe(true);
    expect(saved.watermarkedCount).toBe(1);
    expect(files.get(`${USER}/proj/anim.gif`)?.equals(gifSnapshot)).toBe(true);

    const zip = await readZipEntries(savedExports.get(saved.s3Key)!);
    expect([...zip.keys()]).toEqual(['anim_watermark.jpg']);
    const out = zip.get('anim_watermark.jpg')!;
    expect(out.equals(gifSnapshot)).toBe(false);
    const meta = await sharp(out).metadata();
    expect([meta.format, meta.width, meta.height]).toEqual(['jpeg', 1024, 512]);
    const centre = await regionStats(out, { left: 312, top: 206, width: 400, height: 100 });
    expect(centre.channels[0].max).toBeGreaterThan(200);
  });

  test('keeps original video file instead of poster JPEG in optimized mixed watermarked exports', async () => {
    const imgOpt = await solidImage(1200, 800, { r: 20, g: 20, b: 20 }, 'jpeg');
    const videoRaw = Buffer.from('original-mp4-video-bytes');
    const videoPoster = await solidImage(800, 600, { r: 90, g: 90, b: 90 }, 'jpeg');
    const files = new Map<string, Buffer>([
      [`${USER}/proj/shot.png`, imgOpt],
      [`${USER}/proj/shot.opt.jpg`, imgOpt],
      [`${USER}/proj/clip.mp4`, videoRaw],
      [`${USER}/proj/clip.opt.jpg`, videoPoster],
    ]);
    const videoItem = {
      id: 'v1',
      imageUrl: `${USER}/proj/clip.mp4`,
      optimizedUrl: `${USER}/proj/clip.opt.jpg`,
      format: 'mp4',
      size: videoRaw.length,
      optimizedSize: videoPoster.length,
    } as any;
    expect(isWatermarkableAlbumItem(videoItem)).toBe(false);
    expect(resolveExportSource(videoItem, 'optimized', true)).toEqual({
      key: `${USER}/proj/clip.mp4`,
      size: videoRaw.length,
    });
    expect(resolveExportSource(videoItem, 'optimized', false)).toEqual({
      key: `${USER}/proj/clip.opt.jpg`,
      size: videoPoster.length,
    });

    const { manager, tasks, savedExports } = makeHarness(files);
    const task = {
      id: 'wm-mixed-opt',
      userId: USER,
      projectName: 'Mixed',
      packageName: 'Mixed_opt_watermark.zip',
      status: 'processing',
      current: 0,
      total: 2,
      createdAt: Date.now(),
      exportVersion: 'optimized',
      watermarkSettings: WATERMARK,
      items: [
        { id: 'i1', imageUrl: `${USER}/proj/shot.png`, optimizedUrl: `${USER}/proj/shot.opt.jpg`, format: 'png' },
        videoItem,
      ],
    };
    tasks.set(task.id, { ...task });

    await (manager as any).runExportTask(task);

    const saved = tasks.get(task.id);
    expect(saved.status).toBe('completed');
    expect(saved.watermarked).toBe(true);
    expect(saved.watermarkedCount).toBe(1);
    expect(saved.skippedWatermarkCount).toBe(1);

    const zip = await readZipEntries(savedExports.get(saved.s3Key)!);
    expect([...zip.keys()].sort()).toEqual(['clip.mp4', 'shot.opt_watermark.jpg']);
    expect(zip.get('clip.mp4')?.equals(videoRaw)).toBe(true);
  });

  test('does not mark an export watermarked when opacity is zero', async () => {
    const img = await solidImage(400, 300, { r: 20, g: 20, b: 20 }, 'png');
    const files = new Map<string, Buffer>([[`${USER}/proj/a.png`, img]]);
    const { manager, tasks, savedExports } = makeHarness(files);
    const task = {
      id: 'wm-zero-opacity',
      userId: USER,
      projectName: 'Album',
      packageName: 'Plain.zip',
      status: 'processing',
      current: 0,
      total: 1,
      createdAt: Date.now(),
      watermarkSettings: { ...WATERMARK, opacity: 0 },
      items: [{ id: 'i1', imageUrl: `${USER}/proj/a.png`, format: 'png' }],
    };
    tasks.set(task.id, { ...task });

    await (manager as any).runExportTask(task);

    const saved = tasks.get(task.id);
    expect(saved.status).toBe('completed');
    expect(saved.watermarked).toBe(false);
    expect(saved.watermarkedCount).toBeUndefined();
    const zip = await readZipEntries(savedExports.get(saved.s3Key)!);
    expect([...zip.keys()]).toEqual(['a.png']);
    expect(zip.get('a.png')?.equals(img)).toBe(true);
  });
});

describe('packageWatermarkedUltraHdr with maxDimension', () => {
  test('resizes both base and oversized gain map proportionally', async () => {
    vi.resetModules();
    const packageUltraHdrBuffer = vi.fn(async (base: Buffer) => base);
    vi.doMock('../../../server/services/ultra-hdr/engine', async (importOriginal) => ({
      ...(await importOriginal<object>()),
      packageUltraHdrBuffer,
    }));
    const { packageWatermarkedUltraHdr: runHdr } = await import('../../../server/queue/export-manager');
    const source = await solidImage(2000, 1000, { r: 50, g: 50, b: 50 }, 'jpeg');
    const gainMap = await solidImage(1500, 750, { r: 180, g: 180, b: 180 }, 'jpeg');

    const result = await runHdr(source, gainMap, { version: 1 } as any, WATERMARK, 'hdr-resize', 1024);

    expect(result.packagedAsHdr).toBe(true);
    const [base, markedGainMap] = packageUltraHdrBuffer.mock.calls[0] as unknown as [Buffer, Buffer];
    const baseMeta = await sharp(base).metadata();
    const gainMeta = await sharp(markedGainMap).metadata();
    expect([baseMeta.width, baseMeta.height]).toEqual([1024, 512]);
    expect([gainMeta.width, gainMeta.height]).toEqual([1024, 512]);
    vi.doUnmock('../../../server/services/ultra-hdr/engine');
  });

  test('names ZIP entries _HDR.jpg, _HDR_watermark.jpg, and falls back to _watermark.jpg on SDR fallback', async () => {
    vi.resetModules();
    const packageUltraHdrBuffer = vi.fn(async (base: Buffer) => Buffer.concat([base, Buffer.from('UHDR')]));
    vi.doMock('../../../server/services/ultra-hdr/engine', async (importOriginal) => ({
      ...(await importOriginal<object>()),
      packageUltraHdrBuffer,
    }));
    const { ExportManager: MockedExportManager } = await import('../../../server/queue/export-manager');

    const imgOk = await solidImage(1200, 800, { r: 40, g: 40, b: 40 }, 'jpeg');
    const gmOk = await solidImage(600, 400, { r: 180, g: 180, b: 180 }, 'jpeg');
    const gmMismatch = await solidImage(400, 400, { r: 180, g: 180, b: 180 }, 'jpeg');
    const video = Buffer.from('mp4-bytes');
    const defaultHash = hashUltraHdrParams(DEFAULT_ULTRA_HDR_PARAMS);

    const files = new Map<string, Buffer>([
      [`${USER}/proj/ok.png`, imgOk],
      [`${USER}/proj/mismatch.png`, imgOk],
      [`${USER}/proj/clip.mp4`, video],
      [`${USER}/hdr/ok_gm.jpg`, gmOk],
      [`${USER}/hdr/mismatch_gm.jpg`, gmMismatch],
    ]);

    const prisma = {
      project: { findFirst: async () => ({ hdrDefaultParams: null }) },
      ultraHdrPreset: { findMany: async () => [] },
      albumItemHdr: {
        findMany: async () => [
          { albumItemId: 'i1', gainMapKey: `${USER}/hdr/ok_gm.jpg`, optGainMapKey: null, gainMapMetadata: { maxContentBoost: 8, minContentBoost: 1, hdrCapacityMax: 5.6, channels: 3 }, generatedHash: defaultHash, ...DEFAULT_ULTRA_HDR_PARAMS },
          { albumItemId: 'i2', gainMapKey: `${USER}/hdr/mismatch_gm.jpg`, optGainMapKey: null, gainMapMetadata: { maxContentBoost: 8, minContentBoost: 1, hdrCapacityMax: 5.6, channels: 3 }, generatedHash: defaultHash, ...DEFAULT_ULTRA_HDR_PARAMS },
        ],
      },
    };

    const runExport = async (id: string, watermarkSettings?: any) => {
      const savedExports = new Map<string, Buffer>();
      const tasks = new Map<string, any>();
      const manager = new MockedExportManager(
        {
          getExportTask: async (_u: string, tid: string) => tasks.get(tid),
          updateExportTask: async (_u: string, tid: string, data: any) => { tasks.set(tid, data); return true; },
          heartbeatExportTask: async (tid: string) => tasks.has(tid),
          getStorageUsageAggregate: async () => ({ projects: 0, campaigns: 0, libraries: 0, archives: 0, trash: 0, staging: 0 }),
          getCompletedExportTasksMissingSize: async () => [],
        } as any,
        {
          getSize: async (key: string) => files.get(key)?.length,
          read: async (key: string) => Buffer.from(files.get(key)!),
          readStream: async (key: string) => Readable.from([Buffer.from(files.get(key)!)]),
        } as any,
        {
          uploadStream: (key: string, stream: Readable) =>
            new Promise<void>((resolve, reject) => {
              const chunks: Buffer[] = [];
              stream.on('data', (c: Buffer) => chunks.push(c));
              stream.on('end', () => { savedExports.set(key, Buffer.concat(chunks)); resolve(); });
              stream.on('error', reject);
            }),
        } as any,
        { findById: async () => ({ storageLimit: 1e12 }) } as any,
        prisma as any,
      );
      const task = {
        id,
        userId: USER,
        projectId: 'p1',
        projectName: 'HDR Album',
        packageName: 'HDR.zip',
        status: 'processing',
        current: 0,
        total: 3,
        createdAt: Date.now(),
        includeUltraHdr: true,
        ...(watermarkSettings ? { watermarkSettings } : {}),
        items: [
          { id: 'i1', imageUrl: `${USER}/proj/ok.png`, format: 'png' },
          { id: 'i2', imageUrl: `${USER}/proj/mismatch.png`, format: 'png' },
          { id: 'i3', imageUrl: `${USER}/proj/clip.mp4`, format: 'mp4' },
        ],
      };
      tasks.set(id, { ...task });
      await (manager as any).runExportTask(task);
      return readZipEntries(savedExports.get(tasks.get(id).s3Key)!);
    };

    const plainZip = await runExport('hdr-plain');
    expect([...plainZip.keys()].sort()).toEqual(['clip.mp4', 'mismatch_HDR.jpg', 'ok_HDR.jpg']);

    const wmZip = await runExport('hdr-wm', WATERMARK);
    expect([...wmZip.keys()].sort()).toEqual(['clip.mp4', 'mismatch_watermark.jpg', 'ok_HDR_watermark.jpg']);

    vi.doUnmock('../../../server/services/ultra-hdr/engine');
  });
});

describe('startProjectAlbumExport', () => {
  function makeDeps(projectType = 'image') {
    const startExport = vi.fn(async () => 'task-1');
    return {
      startExport,
      deps: {
        repository: {
          getProject: async () => ({ id: 'p1', name: 'Demo', type: projectType }),
          getProjectAlbum: async () => ({
            items: [
              { id: 'a', imageUrl: 'u/a.png', size: 100 },
              { id: 'b', imageUrl: 'u/b.png', size: 100 },
            ],
          }),
          getStorageUsageAggregate: async () => ({ projects: 0, campaigns: 0, libraries: 0, archives: 0, trash: 0, staging: 0 }),
          getCompletedExportTasksMissingSize: async () => [],
        },
        userRepository: { findById: async () => ({ storageLimit: 1e9 }) },
        storage: { getSize: async () => 100 },
        exportStorage: {},
        exportManager: { startExport },
      } as any,
    };
  }

  test('rejects maxDimension without an enabled watermark', async () => {
    const { deps } = makeDeps('image');
    await expect(startProjectAlbumExport(deps, USER, { projectId: 'p1', maxDimension: 1024 })).rejects.toThrow(ProjectExportError);
  });

  test('rejects maxDimension on non-image projects', async () => {
    const { deps } = makeDeps('video');
    await expect(
      startProjectAlbumExport(deps, USER, { projectId: 'p1', watermarkSettings: WATERMARK, maxDimension: 1024 }),
    ).rejects.toThrow(ProjectExportError);
  });

  test('rejects zero opacity on watermarked exports', async () => {
    const { deps } = makeDeps('image');
    await expect(
      startProjectAlbumExport(deps, USER, {
        projectId: 'p1',
        watermarkSettings: { ...WATERMARK, opacity: 0 },
      }),
    ).rejects.toThrow(/opacity must be greater than 0/i);
  });

  test('uses original non-image size when estimating quota for optimized watermarked exports', async () => {
    const startExport = vi.fn(async () => 'task-1');
    const deps = {
      repository: {
        getProject: async () => ({ id: 'p1', name: 'Mixed', type: 'comfyui', format: 'png' }),
        getProjectAlbum: async () => ({
          items: [
            { id: 'img', imageUrl: 'u/img.png', optimizedUrl: 'u/img.opt.jpg', format: 'png', size: 500, optimizedSize: 100 },
            { id: 'vid', imageUrl: 'u/clip.mp4', optimizedUrl: 'u/clip.opt.jpg', format: 'mp4', size: 2000, optimizedSize: 150 },
          ],
        }),
        getStorageUsageAggregate: async () => ({ projects: 0, campaigns: 0, libraries: 0, archives: 0, trash: 0, staging: 0 }),
        getCompletedExportTasksMissingSize: async () => [],
      },
      userRepository: { findById: async () => ({ storageLimit: 1e9 }) },
      storage: { getSize: async () => 100 },
      exportStorage: {},
      exportManager: { startExport },
    } as any;

    const started = await startProjectAlbumExport(deps, USER, {
      projectId: 'p1',
      exportVersion: 'optimized',
      watermarkSettings: WATERMARK,
    });
    expect(started.estimatedSize).toBe(2100);
  });

  test('forwards selected items, watermarkSettings, watermarked flag, and maxDimension', async () => {
    const { deps, startExport } = makeDeps('image');
    await startProjectAlbumExport(deps, USER, {
      projectId: 'p1',
      itemIds: ['a'],
      packageName: 'Demo_watermark.zip',
      exportVersion: 'optimized',
      watermarkSettings: WATERMARK,
      maxDimension: 1600,
    });

    expect(startExport).toHaveBeenCalledWith(
      USER,
      'p1',
      'Demo',
      [{ id: 'a', imageUrl: 'u/a.png', size: 100 }],
      'Demo_watermark.zip',
      {
        exportVersion: 'optimized',
        watermarkSettings: WATERMARK,
        watermarked: true,
        maxDimension: 1600,
      },
    );
  });
});
