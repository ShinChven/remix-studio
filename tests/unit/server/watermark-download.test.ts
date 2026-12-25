import sharp from 'sharp';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { z } from 'zod';
import { verifyToken } from '../../../server/auth/auth';
import { GROUP_BY_TOOL } from '../../../server/assistant/tool-groups';
import { createCampaignMediaTools } from '../../../server/mcp/campaign-media-tools';
import { createWatermarkDownloadRouter } from '../../../server/routes/watermark-downloads';
import {
  renderQuickWatermark,
  signWatermarkDownloadToken,
  verifyWatermarkDownloadToken,
} from '../../../server/services/quick-watermark';
import { normalizePostWatermarkPayload } from '../../../server/utils/watermark';

const USER = 'user-1';
const WATERMARK = normalizePostWatermarkPayload({
  enabled: true,
  text: 'DIRECT',
  position: 'center',
  fontSize: 120,
  opacity: 1,
  color: '#ff0000',
});

async function solidPng(width: number, height: number) {
  return sharp({
    create: { width, height, channels: 3, background: { r: 20, g: 20, b: 20 } },
  }).png().toBuffer();
}

async function regionStats(buffer: Buffer, region: { left: number; top: number; width: number; height: number }) {
  return sharp(await sharp(buffer).extract(region).toBuffer()).stats();
}

function makeDeps(options: {
  files?: Map<string, Buffer>;
  userStatus?: 'active' | 'disabled' | null;
  savedWatermark?: any;
  projectType?: string;
  albumFormat?: string;
  albumOptimizedUrl?: string;
  libraryType?: string;
} = {}) {
  const files = options.files ?? new Map<string, Buffer>();
  const storage = {
    getBucketName: () => 'test-bucket',
    read: async (key: string) => {
      const buf = files.get(key);
      if (!buf) {
        const err = new Error('NoSuchKey');
        (err as any).name = 'NoSuchKey';
        throw err;
      }
      return Buffer.from(buf);
    },
  };
  const repository = {
    getProject: async (userId: string, projectId: string) =>
      userId === USER && projectId === 'proj-1' ? { id: 'proj-1', name: 'Demo', type: options.projectType ?? 'image' } : undefined,
    getAlbumItem: async (userId: string, projectId: string, itemId: string) =>
      userId === USER && projectId === 'proj-1' && itemId === 'item-1'
        ? {
            id: 'item-1',
            imageUrl: `${USER}/proj-1/shot.png`,
            optimizedUrl: options.albumOptimizedUrl,
            format: options.albumFormat ?? 'png',
            size: files.get(`${USER}/proj-1/shot.png`)?.length,
          }
        : undefined,
    getLibrarySummary: async (userId: string, libId: string) =>
      userId === USER && libId === 'lib-1' ? { id: 'lib-1', name: 'Refs', type: options.libraryType ?? 'image' } : undefined,
    getLibraryItemsByIds: async (userId: string, libId: string, ids: string[]) =>
      userId === USER && libId === 'lib-1' && ids.includes('lib-item-1')
        ? [{ id: 'lib-item-1', title: 'Cover Art.png', content: `${USER}/lib-1/cover.png`, size: files.get(`${USER}/lib-1/cover.png`)?.length }]
        : [],
  };
  const userRepository = {
    findById: async (userId: string) => {
      if (userId !== USER || options.userStatus === null) return null;
      return { id: USER, status: options.userStatus ?? 'active' };
    },
  };
  const prisma = {
    postWatermarkSetting: {
      findUnique: vi.fn(async () => options.savedWatermark ?? null),
    },
  };
  return { storage, repository, userRepository, prisma };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('watermark download tokens', () => {
  test('round-trips album and library payloads and clamps TTL', () => {
    const short = signWatermarkDownloadToken({
      userId: USER,
      target: { kind: 'album', projectId: 'proj-1', itemId: 'item-1' },
      version: 'raw',
      watermarkSettings: WATERMARK,
      maxDimension: 1024,
    }, 5);
    expect(short.expiresIn).toBe(60);
    expect(verifyWatermarkDownloadToken(short.token)).toMatchObject({
      v: 1,
      userId: USER,
      target: { kind: 'album', projectId: 'proj-1', itemId: 'item-1' },
      version: 'raw',
      maxDimension: 1024,
      watermarkSettings: { enabled: true, text: 'DIRECT', color: '#ff0000' },
    });

    const long = signWatermarkDownloadToken({
      userId: USER,
      target: { kind: 'library', libraryId: 'lib-1', itemId: 'lib-item-1' },
      version: 'optimized',
      watermarkSettings: WATERMARK,
    }, 99_999);
    expect(long.expiresIn).toBe(3600);
    expect(() => verifyToken(short.token)).toThrow();
  });

  test('rejects missing, malformed, tampered, and expired tokens', () => {
    expect(() => verifyWatermarkDownloadToken(undefined)).toThrow(/Missing/);
    expect(() => verifyWatermarkDownloadToken('not-a-token')).toThrow(/Invalid/);

    const { token } = signWatermarkDownloadToken({
      userId: USER,
      target: { kind: 'album', projectId: 'proj-1', itemId: 'item-1' },
      version: 'raw',
      watermarkSettings: WATERMARK,
    });
    const [encoded, sig] = token.split('.');
    const tamperedPayload = Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(encoded, 'base64url').toString('utf-8')), userId: 'other-user' }),
    ).toString('base64url');
    expect(() => verifyWatermarkDownloadToken(`${tamperedPayload}.${sig}`)).toThrow(/Invalid/);
    expect(() => verifyWatermarkDownloadToken(`${encoded}.${sig.slice(0, -1)}${sig.endsWith('a') ? 'b' : 'a'}`)).toThrow(/Invalid/);

    vi.useFakeTimers();
    const expiring = signWatermarkDownloadToken({
      userId: USER,
      target: { kind: 'album', projectId: 'proj-1', itemId: 'item-1' },
      version: 'raw',
      watermarkSettings: WATERMARK,
    }, 60);
    vi.advanceTimersByTime(61_000);
    expect(() => verifyWatermarkDownloadToken(expiring.token)).toThrow(/expired/i);
  });
});

describe('GET /api/watermarked-download', () => {
  test('renders and streams a resized watermarked album JPEG without modifying the source', async () => {
    const src = await solidPng(1600, 800);
    const snapshot = Buffer.from(src);
    const files = new Map([[`${USER}/proj-1/shot.png`, src]]);
    const { repository, userRepository, storage } = makeDeps({ files });
    const router = createWatermarkDownloadRouter({ repository: repository as any, userRepository: userRepository as any, storage: storage as any });

    const { token } = signWatermarkDownloadToken({
      userId: USER,
      target: { kind: 'album', projectId: 'proj-1', itemId: 'item-1' },
      version: 'raw',
      watermarkSettings: WATERMARK,
      maxDimension: 1024,
    });
    const res = await router.request(`http://localhost:3000/api/watermarked-download?token=${encodeURIComponent(token)}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/jpeg');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-disposition')).toContain('shot_watermark.jpg');

    const body = Buffer.from(await res.arrayBuffer());
    const meta = await sharp(body).metadata();
    expect([meta.format, meta.width, meta.height]).toEqual(['jpeg', 1024, 512]);
    const centre = await regionStats(body, { left: 312, top: 206, width: 400, height: 100 });
    expect(centre.channels[0].max).toBeGreaterThan(200);
    expect(files.get(`${USER}/proj-1/shot.png`)?.equals(snapshot)).toBe(true);
  });

  test('works for library items and rejects disabled/missing users or non-image items', async () => {
    const src = await solidPng(800, 600);
    const files = new Map([[`${USER}/lib-1/cover.png`, src]]);

    const okDeps = makeDeps({ files });
    const okRouter = createWatermarkDownloadRouter({
      repository: okDeps.repository as any,
      userRepository: okDeps.userRepository as any,
      storage: okDeps.storage as any,
    });
    const libToken = signWatermarkDownloadToken({
      userId: USER,
      target: { kind: 'library', libraryId: 'lib-1', itemId: 'lib-item-1' },
      version: 'raw',
      watermarkSettings: WATERMARK,
    }).token;
    const libRes = await okRouter.request(`http://localhost:3000/api/watermarked-download?token=${encodeURIComponent(libToken)}`);
    expect(libRes.status).toBe(200);
    expect(libRes.headers.get('content-disposition')).toContain('Cover Art_watermark.jpg');

    const disabledDeps = makeDeps({ files, userStatus: 'disabled' });
    const disabledRouter = createWatermarkDownloadRouter({
      repository: disabledDeps.repository as any,
      userRepository: disabledDeps.userRepository as any,
      storage: disabledDeps.storage as any,
    });
    expect((await disabledRouter.request(`http://localhost:3000/api/watermarked-download?token=${encodeURIComponent(libToken)}`)).status).toBe(403);

    const videoDeps = makeDeps({ files, projectType: 'video', albumFormat: 'mp4' });
    const videoRouter = createWatermarkDownloadRouter({
      repository: videoDeps.repository as any,
      userRepository: videoDeps.userRepository as any,
      storage: videoDeps.storage as any,
    });
    const videoToken = signWatermarkDownloadToken({
      userId: USER,
      target: { kind: 'album', projectId: 'proj-1', itemId: 'item-1' },
      version: 'raw',
      watermarkSettings: WATERMARK,
    }).token;
    expect((await videoRouter.request(`http://localhost:3000/api/watermarked-download?token=${encodeURIComponent(videoToken)}`)).status).toBe(400);

    expect((await okRouter.request('http://localhost:3000/api/watermarked-download')).status).toBe(401);
  });
});

describe('watermark_image MCP tool', () => {
  test('is registered in the campaigns tool group and returns a working unauthenticated download URL', async () => {
    expect(GROUP_BY_TOOL.watermark_image).toBe('campaigns');
    const src = await solidPng(1600, 800);
    const files = new Map([[`${USER}/proj-1/shot.png`, src]]);
    const { prisma, repository, userRepository, storage } = makeDeps({
      files,
      savedWatermark: { id: 'w1', userId: USER, ...WATERMARK },
    });

    const tools = createCampaignMediaTools({
      prisma: prisma as any,
      repository: repository as any,
      userRepository: userRepository as any,
      storage: storage as any,
      exportStorage: {} as any,
      appBaseUrl: 'https://studio.example.com',
    } as any);
    const tool = tools.find((candidate) => candidate.name === 'watermark_image')!;
    const parsed = z.object(tool.inputSchema).parse({
      item: { projectId: 'proj-1', itemId: 'item-1' },
      version: 'optimized',
      maxDimension: 1024,
    });
    const result = await tool.handler(USER, parsed);
    expect(result.isError).toBeFalsy();

    const payload = JSON.parse(result.text);
    expect(payload.downloadUrl).toMatch(/^https:\/\/studio\.example\.com\/api\/watermarked-download\?token=/);
    expect(payload.filename).toBe('shot_watermark.jpg');
    expect(payload.mimeType).toBe('image/jpeg');
    expect(payload.version).toBe('raw'); // fell back because no optimized file exists
    expect(payload.maxDimension).toBe(1024);
    expect(payload.expiresIn).toBe(900);
    expect(payload.hint).not.toContain('curl');
    expect(payload.hint).not.toContain(payload.downloadUrl);
    expect(payload.hint).not.toContain(payload.filename);

    // Fetch the returned URL directly without any Authorization header.
    const router = createWatermarkDownloadRouter({ repository: repository as any, userRepository: userRepository as any, storage: storage as any });
    const downloadRes = await router.request(payload.downloadUrl);
    expect(downloadRes.status).toBe(200);
    const meta = await sharp(Buffer.from(await downloadRes.arrayBuffer())).metadata();
    expect([meta.format, meta.width, meta.height]).toEqual(['jpeg', 1024, 512]);
  });

  test('does not interpolate shell-expandable library titles into hint', async () => {
    const src = await solidPng(400, 300);
    const files = new Map([[`${USER}/lib-1/cover.png`, src]]);
    const { prisma, repository, userRepository, storage } = makeDeps({
      files,
      savedWatermark: { id: 'w1', userId: USER, ...WATERMARK },
    });
    repository.getLibraryItemsByIds = async () => [
      { id: 'lib-item-1', title: '$(id)`whoami`$HOME.png', content: `${USER}/lib-1/cover.png`, size: src.length },
    ];
    const tools = createCampaignMediaTools({
      prisma: prisma as any,
      repository: repository as any,
      userRepository: userRepository as any,
      storage: storage as any,
      exportStorage: {} as any,
      appBaseUrl: 'https://studio.example.com',
    } as any);
    const tool = tools.find((candidate) => candidate.name === 'watermark_image')!;
    const parsed = z.object(tool.inputSchema).parse({ item: { libraryId: 'lib-1', itemId: 'lib-item-1' } });
    const result = await tool.handler(USER, parsed);
    const payload = JSON.parse(result.text);
    expect(payload.filename).toBe('$(id)`whoami`$HOME_watermark.jpg');
    expect(payload.hint).not.toContain('$(id)');
    expect(payload.hint).not.toContain('`whoami`');
    expect(payload.hint).not.toContain('$HOME');
    expect(payload.hint).not.toContain('curl');
  });

  test('rejects zero opacity in watermark_image tool', async () => {
    const { prisma, repository, userRepository, storage } = makeDeps({
      savedWatermark: { id: 'w1', userId: USER, ...WATERMARK, opacity: 0 },
    });
    const tools = createCampaignMediaTools({
      prisma: prisma as any,
      repository: repository as any,
      userRepository: userRepository as any,
      storage: storage as any,
      exportStorage: {} as any,
    } as any);
    const tool = tools.find((candidate) => candidate.name === 'watermark_image')!;
    const parsed = z.object(tool.inputSchema).parse({ item: { projectId: 'proj-1', itemId: 'item-1' } });
    const result = await tool.handler(USER, parsed);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.text).error).toMatch(/opacity must be greater than 0/i);
  });

  test('fails clearly when saved watermark is off and no override is provided', async () => {
    const { prisma, repository, userRepository, storage } = makeDeps();
    const tools = createCampaignMediaTools({
      prisma: prisma as any,
      repository: repository as any,
      userRepository: userRepository as any,
      storage: storage as any,
      exportStorage: {} as any,
    } as any);
    const tool = tools.find((candidate) => candidate.name === 'watermark_image')!;
    const parsed = z.object(tool.inputSchema).parse({ item: { projectId: 'proj-1', itemId: 'item-1' } });
    const result = await tool.handler(USER, parsed);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.text).error).toMatch(/No watermark to apply/);
  });

  test('rejects non-image album items', async () => {
    const { prisma, repository, userRepository, storage } = makeDeps({
      projectType: 'video',
      albumFormat: 'mp4',
      savedWatermark: { id: 'w1', userId: USER, ...WATERMARK },
    });
    const tools = createCampaignMediaTools({
      prisma: prisma as any,
      repository: repository as any,
      userRepository: userRepository as any,
      storage: storage as any,
      exportStorage: {} as any,
    } as any);
    const tool = tools.find((candidate) => candidate.name === 'watermark_image')!;
    const parsed = z.object(tool.inputSchema).parse({ item: { projectId: 'proj-1', itemId: 'item-1' } });
    const result = await tool.handler(USER, parsed);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.text).error).toMatch(/Only images/);
  });
});

describe('renderQuickWatermark with maxDimension', () => {
  test('resizes the rendered single-image JPEG response', async () => {
    const src = await solidPng(1600, 800);
    const { storage } = makeDeps({ files: new Map([[`${USER}/proj-1/shot.png`, src]]) });
    const res = await renderQuickWatermark(
      { containerName: 'Demo', filename: 'shot.png', rawKey: `${USER}/proj-1/shot.png` },
      { watermarkSettings: WATERMARK, maxDimension: 1024 },
      storage as any,
    );
    expect(res.status).toBe(200);
    const meta = await sharp(Buffer.from(await res.arrayBuffer())).metadata();
    expect([meta.format, meta.width, meta.height]).toEqual(['jpeg', 1024, 512]);
  });

  test('rejects zero opacity in renderQuickWatermark', async () => {
    const src = await solidPng(400, 300);
    const { storage } = makeDeps({ files: new Map([[`${USER}/proj-1/shot.png`, src]]) });
    await expect(
      renderQuickWatermark(
        { containerName: 'Demo', filename: 'shot.png', rawKey: `${USER}/proj-1/shot.png` },
        { watermarkSettings: { ...WATERMARK, opacity: 0 } },
        storage as any,
      ),
    ).rejects.toThrow(/opacity must be greater than 0/i);
  });
});
