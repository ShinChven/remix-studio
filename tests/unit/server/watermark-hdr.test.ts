import sharp from 'sharp';
import { describe, expect, test, vi } from 'vitest';
import { applyWatermarkToGainMap, normalizePostWatermarkPayload } from '../../../server/utils/watermark';
import { buildContactSheet, CONTACT_SHEET_GAP, CONTACT_SHEET_TILE } from '../../../server/utils/contact-sheet';
import { createCampaignMediaService } from '../../../server/services/campaign-media';
import { summarizeToolEffect } from '../../../server/mcp/tool-confirmation';

const watermark = normalizePostWatermarkPayload({ enabled: true, text: 'REMIX STUDIO', position: 'center', fontSize: 96, opacity: 1 });

const grey = (width: number, height: number, level: number, channels: 1 | 3 = 3) =>
  sharp({ create: { width, height, channels: 3, background: { r: level, g: level, b: level } } })
    .toColourspace(channels === 1 ? 'b-w' : 'srgb')
    .jpeg({ quality: 100 })
    .toBuffer();

/** Pixel stats of a region. sharp's stats() reads the input, not the pipeline, so the crop is made first. */
async function stats(buffer: Buffer, region?: { left: number; top: number; width: number; height: number }) {
  const input = region ? await sharp(buffer).extract(region).toBuffer() : buffer;
  return sharp(input).stats();
}

describe('applyWatermarkToGainMap', () => {
  test('holds the gain map at no boost under the watermark and leaves the rest alone', async () => {
    const gainMap = await grey(800, 600, 200, 1);
    const marked = await applyWatermarkToGainMap(gainMap, watermark);
    const meta = await sharp(marked).metadata();

    expect([meta.width, meta.height, meta.channels]).toEqual([800, 600, 1]);
    const centre = await stats(marked, { left: 250, top: 280, width: 300, height: 40 });
    const corner = await stats(marked, { left: 0, top: 0, width: 100, height: 100 });
    expect(centre.channels[0].min).toBeLessThan(40);
    expect(corner.channels[0].mean).toBeGreaterThan(190);
  });

  test('keeps a three-channel gain map three-channel', async () => {
    const marked = await applyWatermarkToGainMap(await grey(400, 400, 180), watermark);
    expect((await sharp(marked).metadata()).channels).toBe(3);
  });

  test('returns the gain map untouched when the watermark is off', async () => {
    const gainMap = await grey(100, 100, 128, 1);
    expect(await applyWatermarkToGainMap(gainMap, { ...watermark, enabled: false })).toBe(gainMap);
    expect(await applyWatermarkToGainMap(gainMap, { ...watermark, text: '  ' })).toBe(gainMap);
  });
});

describe('packageWatermarkedUltraHdr', () => {
  test('exports watermarked SDR when the gain map does not match the image', async () => {
    vi.resetModules();
    const packageUltraHdrBuffer = vi.fn();
    vi.doMock('../../../server/services/ultra-hdr/engine', async (importOriginal) => ({
      ...(await importOriginal<object>()),
      packageUltraHdrBuffer,
    }));
    const { packageWatermarkedUltraHdr } = await import('../../../server/queue/export-manager');
    const result = await packageWatermarkedUltraHdr(await grey(1200, 800, 90), await grey(400, 400, 200, 1), {} as any, watermark, 'test');

    expect(packageUltraHdrBuffer).not.toHaveBeenCalled();
    expect(result.packagedAsHdr).toBe(false);
    expect((await sharp(result.buffer).metadata()).width).toBe(1200);
    vi.doUnmock('../../../server/services/ultra-hdr/engine');
  });

  test('packages the watermarked base with the marked gain map when they match', async () => {
    vi.resetModules();
    const packageUltraHdrBuffer = vi.fn(async (base: Buffer) => base);
    vi.doMock('../../../server/services/ultra-hdr/engine', async (importOriginal) => ({
      ...(await importOriginal<object>()),
      packageUltraHdrBuffer,
    }));
    const { packageWatermarkedUltraHdr } = await import('../../../server/queue/export-manager');
    const source = await grey(1200, 800, 90);
    const gainMap = await grey(600, 400, 200, 1);
    const result = await packageWatermarkedUltraHdr(source, gainMap, { version: 1 } as any, watermark, 'test');

    expect(result.packagedAsHdr).toBe(true);
    expect(packageUltraHdrBuffer).toHaveBeenCalledTimes(1);
    const [base, markedGainMap, metadata] = packageUltraHdrBuffer.mock.calls[0] as unknown as [Buffer, Buffer, unknown];
    expect(base.equals(source)).toBe(false);
    expect(markedGainMap.equals(gainMap)).toBe(false);
    expect((await sharp(markedGainMap).metadata()).width).toBe(600);
    expect(metadata).toEqual({ version: 1 });
    vi.doUnmock('../../../server/services/ultra-hdr/engine');
  });
});

describe('buildContactSheet', () => {
  test('lays tiles out four to a row and survives an unreadable image', async () => {
    const tiles = await Promise.all([1, 2, 3, 4, 5].map(async (n) => ({ label: String(n), image: await grey(300, 200, n * 40) })));
    tiles[2] = { label: '3', image: Buffer.from('not an image') };
    const sheet = await buildContactSheet([...tiles, { label: '6', image: null }]);
    const meta = await sharp(sheet).metadata();

    expect(meta.format).toBe('jpeg');
    expect(meta.width).toBe(4 * CONTACT_SHEET_TILE + 3 * CONTACT_SHEET_GAP);
    expect(meta.height).toBe(2 * CONTACT_SHEET_TILE + CONTACT_SHEET_GAP);
  });

  test('refuses more tiles than one sheet holds', async () => {
    await expect(buildContactSheet(Array.from({ length: 17 }, (_, i) => ({ label: String(i), image: null })))).rejects.toThrow();
  });
});

describe('resolveWatermarkOption', () => {
  const saved = { id: 'w1', userId: 'u1', enabled: true, text: 'Saved', position: 'bottom_right', padding: 32, fontSize: 48, opacity: 0.35, color: '#ffffff' };
  const service = createCampaignMediaService({
    prisma: { postWatermarkSetting: { findUnique: vi.fn(async () => saved) } } as any,
    storage: {} as any,
    exportStorage: {} as any,
    repository: {} as any,
    userRepository: {} as any,
  });

  test('falls back to the mode the tool chose', async () => {
    expect((await service.resolveWatermarkOption('u1', undefined, 'saved'))?.text).toBe('Saved');
    expect(await service.resolveWatermarkOption('u1', undefined, 'none')).toBeNull();
    expect(await service.resolveWatermarkOption('u1', { mode: 'none' }, 'saved')).toBeNull();
  });

  test('one-off settings win, are switched on, and take defaults for what they leave out', async () => {
    const setting = await service.resolveWatermarkOption('u1', { mode: 'none', settings: { text: 'Once', position: 'top' } }, 'saved');
    expect(setting).toMatchObject({ enabled: true, text: 'Once', position: 'top', fontSize: 48 });
  });

  test('one-off settings need text', async () => {
    await expect(service.resolveWatermarkOption('u1', { settings: { position: 'top' } }, 'saved')).rejects.toThrow(/text/);
  });
});

describe('confirmation summaries', () => {
  const tool = (name: string) => ({ name, title: name, category: 'mutate' as const });

  test('bulk posts say how many posts and which watermark', () => {
    const text = summarizeToolEffect(tool('create_posts_from_album_items'), {
      campaignId: 'c1',
      posts: [{ media: [{ itemId: 'a' }, { itemId: 'b' }] }, { media: [{ itemId: 'c' }] }],
      watermarkSettings: { text: 'Mine' },
    });
    expect(text).toContain('Create 2 draft posts (3 media items in all)');
    expect(text).toContain('with the watermark "Mine"');
  });

  test('exports mention a watermark only when there is one', () => {
    expect(summarizeToolEffect(tool('export_project_album'), { project_id: 'p1' })).not.toMatch(/watermark/);
    expect(summarizeToolEffect(tool('export_project_album'), { project_id: 'p1', watermark: 'saved' })).toContain('with the saved post watermark');
  });
});
