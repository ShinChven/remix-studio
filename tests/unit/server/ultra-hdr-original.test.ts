import type { PrismaClient } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signToken } from '../../../server/auth/auth';
import type { ExportManager } from '../../../server/queue/export-manager';
import type { UltraHdrQueue } from '../../../server/queue/ultra-hdr-queue';
import type { UltraHdrPresetService } from '../../../server/services/ultra-hdr/presets';
import type { S3Storage } from '../../../server/storage/s3-storage';

const packageUltraHdrBuffer = vi.fn();
vi.mock('../../../server/services/ultra-hdr/engine', () => ({
  generateGainMapFromBuffer: vi.fn(),
  packageUltraHdrBuffer: (...args: unknown[]) => packageUltraHdrBuffer(...args),
}));

const { createUltraHdrRouter, ultraHdrContentDisposition, ultraHdrFileName } = await import('../../../server/routes/ultra-hdr');
const { DEFAULT_ULTRA_HDR_PARAMS, hashUltraHdrParams } = await import('../../../server/services/ultra-hdr/constants');
const { albumOriginalUrl, parseContentDispositionFilename } = await import('../../../src/api');

const metadata = { maxContentBoost: 8, minContentBoost: 1, hdrCapacityMax: 5.6, channels: 3 };
const cookie = { headers: { Cookie: `token=${signToken({ userId: 'user-1', email: 'a@example.test', role: 'user', sessionVersion: 0 })}` } };
const url = '/api/projects/p1/hdr/items/a1/original';

function setup(item: unknown) {
  const findFirst = vi.fn(async () => item);
  const storage = {
    read: vi.fn(async (key: string) => Buffer.from(`bytes:${key}`)),
    getPresignedUrl: vi.fn(async (key: string) => `https://files.example.test/${key}?sig=1`),
  };
  const router = createUltraHdrRouter(
    { albumItem: { findFirst } } as unknown as PrismaClient,
    storage as unknown as S3Storage,
    {} as UltraHdrQueue,
    {} as ExportManager,
    {} as UltraHdrPresetService,
  );
  return { router, storage, findFirst };
}

const readyItem = {
  imageUrl: 'user-1/p1/album/a1.png',
  duration: null,
  hdr: { status: 'ready', gainMapKey: 'user-1/hdr/a1_gm.jpg', gainMapMetadata: metadata },
};

describe('GET /api/projects/:projectId/hdr/items/:albumItemId/original', () => {
  beforeEach(() => {
    packageUltraHdrBuffer.mockReset();
  });

  it('sends the original with its full-size gain map as an inline Ultra HDR JPEG', async () => {
    packageUltraHdrBuffer.mockResolvedValue(Buffer.from('uhdr-jpeg'));
    const { router, storage, findFirst } = setup(readyItem);

    const res = await router.request(url, cookie);

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/jpeg');
    expect(res.headers.get('content-disposition')).toBe('inline; filename="a1_HDR.jpg"');
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe('uhdr-jpeg');
    expect(storage.read).toHaveBeenCalledWith('user-1/p1/album/a1.png');
    expect(storage.read).toHaveBeenCalledWith('user-1/hdr/a1_gm.jpg');
    expect(packageUltraHdrBuffer).toHaveBeenCalledWith(
      Buffer.from('bytes:user-1/p1/album/a1.png'),
      Buffer.from('bytes:user-1/hdr/a1_gm.jpg'),
      metadata,
    );
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'a1', projectId: 'p1', userId: 'user-1' } }));
  });

  it.each([
    ['no Ultra HDR row', { ...readyItem, hdr: null }],
    ['a gain map that is not ready', { ...readyItem, hdr: { ...readyItem.hdr, status: 'stale' } }],
    ['a ready row without its gain map', { ...readyItem, hdr: { ...readyItem.hdr, gainMapKey: null } }],
    ['a video', { ...readyItem, duration: 8 }],
  ])('redirects to the plain original for %s', async (_label, item) => {
    const { router } = setup(item);

    const res = await router.request(url, cookie);

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://files.example.test/user-1/p1/album/a1.png?sig=1');
    expect(packageUltraHdrBuffer).not.toHaveBeenCalled();
  });

  it('falls back to the plain original when packaging fails', async () => {
    packageUltraHdrBuffer.mockRejectedValue(new Error('ultrahdr_app failed'));
    const { router } = setup(readyItem);

    const res = await router.request(url, cookie);

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://files.example.test/user-1/p1/album/a1.png?sig=1');
  });

  it('answers 404 for an item the user does not have, and 401 without a session', async () => {
    const { router } = setup(null);
    expect((await router.request(url, cookie)).status).toBe(404);
    expect((await router.request(url)).status).toBe(401);
  });
});

describe('GET /api/projects/:projectId/hdr/items/:albumItemId/download', () => {
  beforeEach(() => {
    packageUltraHdrBuffer.mockReset();
  });

  it('downloads the packaged Ultra HDR JPEG with an _HDR.jpg filename derived from the original', async () => {
    packageUltraHdrBuffer.mockResolvedValue(Buffer.from('uhdr-download'));
    const defaultHash = hashUltraHdrParams(DEFAULT_ULTRA_HDR_PARAMS);
    const findFirst = vi.fn(async () => ({
      id: 'a1',
      imageUrl: 'user-1/p1/album/sunset_01.png',
      hdr: {
        status: 'ready',
        ...DEFAULT_ULTRA_HDR_PARAMS,
        paramsHash: defaultHash,
        generatedHash: defaultHash,
        gainMapKey: 'user-1/hdr/a1_gm.jpg',
        gainMapMetadata: metadata,
      },
    }));
    const storage = {
      read: vi.fn(async (key: string) => Buffer.from(`bytes:${key}`)),
      getPresignedUrl: vi.fn(),
    };
    const prisma = {
      albumItem: { findFirst },
      project: { findFirst: vi.fn(async () => ({ hdrDefaultParams: null })) },
      ultraHdrPreset: { findMany: vi.fn(async () => []) },
      albumItemHdr: {
        findMany: vi.fn(async () => [{
          albumItemId: 'a1',
          ...DEFAULT_ULTRA_HDR_PARAMS,
        }]),
      },
    };
    const router = createUltraHdrRouter(
      prisma as unknown as PrismaClient,
      storage as unknown as S3Storage,
      {} as UltraHdrQueue,
      {} as ExportManager,
      {} as UltraHdrPresetService,
    );

    const res = await router.request('/api/projects/p1/hdr/items/a1/download', cookie);

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/jpeg');
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="sunset_01_HDR.jpg"');
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe('uhdr-download');
  });
});

describe('ultraHdrFileName', () => {
  it('appends _HDR.jpg without duplicating existing HDR suffixes, preserves dots in stems, and drops header-unsafe characters', () => {
    expect(ultraHdrFileName('u/p/album/shot 1.webp')).toBe('shot_1_HDR.jpg');
    expect(ultraHdrFileName('u/p/album/shot.01.webp')).toBe('shot.01_HDR.jpg');
    expect(ultraHdrFileName('u/p/album/2026.12.25.png')).toBe('2026.12.25_HDR.jpg');
    expect(ultraHdrFileName('u/p/album/a"b.png')).toBe('a_b_HDR.jpg');
    expect(ultraHdrFileName('u/p/album/photo_HDR.jpg')).toBe('photo_HDR.jpg');
    expect(ultraHdrFileName('u/p/album/photo_hdr.png')).toBe('photo_HDR.jpg');
    expect(ultraHdrFileName('u/p/album/日落.png')).toBe('image_HDR.jpg');
    expect(ultraHdrFileName('')).toBe('image_HDR.jpg');
  });

  it('includes RFC 6266 UTF-8 filename* when the original key has non-ASCII characters', () => {
    expect(ultraHdrContentDisposition('attachment', 'u/p/album/sunset_01.png')).toBe(
      'attachment; filename="sunset_01_HDR.jpg"',
    );
    const nonAscii = ultraHdrContentDisposition('attachment', 'u/p/album/日落.png');
    expect(nonAscii).toBe(`attachment; filename="image_HDR.jpg"; filename*=UTF-8''${encodeURIComponent('日落_HDR.jpg')}`);
    expect(parseContentDispositionFilename(nonAscii)).toBe('日落_HDR.jpg');
    expect(parseContentDispositionFilename('attachment; filename="sunset_01_HDR.jpg"')).toBe('sunset_01_HDR.jpg');
  });
});

describe('albumOriginalUrl', () => {
  const item = { id: 'a1', imageUrl: 'https://files.example.test/a1.png?sig=1', createdAt: 0, hdr: { status: 'ready' } } as never;
  const setHdrScreen = (hdr: boolean) =>
    vi.stubGlobal('window', { matchMedia: (q: string) => ({ matches: hdr && q === '(dynamic-range: high)' }) });
  afterEach(() => vi.unstubAllGlobals());

  it('opens the packaged Ultra HDR original on an HDR screen', () => {
    setHdrScreen(true);
    expect(albumOriginalUrl('p 1', item)).toBe('/api/projects/p%201/hdr/items/a1/original');
  });

  it('opens the file itself on an SDR screen or without a ready gain map', () => {
    setHdrScreen(false);
    expect(albumOriginalUrl('p1', item)).toBe('https://files.example.test/a1.png?sig=1');
    setHdrScreen(true);
    expect(albumOriginalUrl('p1', { ...(item as object), hdr: { status: 'stale' } } as never)).toBe('https://files.example.test/a1.png?sig=1');
  });
});
