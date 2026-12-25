import fs from 'fs';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { UltraHdrQueue } from '../../../server/queue/ultra-hdr-queue';
import {
  buildGainMapMetadata,
  DEFAULT_ULTRA_HDR_PARAMS,
  hashUltraHdrParams,
  jobHdrSnapshot,
  matchUltraHdrPreset,
  nextUltraHdrStatus,
  normalizeUltraHdrParams,
  projectDefaultUltraHdrParams,
  readJobHdrSnapshot,
  ULTRA_HDR_PRESETS,
  ultraHdrParamsFromRow,
} from '../../../server/services/ultra-hdr/constants';
import { UltraHdrPresetError, UltraHdrPresetService } from '../../../server/services/ultra-hdr/presets';
import { parseUltraHdrSettings, UltraHdrSettingsError } from '../../../server/services/ultra-hdr/settings-input';
import {
  generateGainMapFromBuffer,
  getUhdrAppBin,
  getUhdrItmBin,
  packageUltraHdrBuffer,
  prepareVisualInspectionImage,
} from '../../../server/services/ultra-hdr/engine';
import { spliceUltraHdrJpeg } from '../../../src/lib/ultra-hdr-compositor';

describe('Ultra HDR constants & normalization', () => {
  it('resolves named presets and clamps out-of-range inputs', () => {
    const portrait = normalizeUltraHdrParams({ preset: 'cinema_portrait' });
    expect(portrait).toEqual({ preset: 'cinema_portrait', ...ULTRA_HDR_PRESETS.cinema_portrait, gainMapQuality: 100, gainMapScale: 1 });

    const clamped = normalizeUltraHdrParams({ stops: 10, knee: 0.1, curve: 9, sat: -1 });
    expect(clamped.stops).toBe(4.0);
    expect(clamped.knee).toBe(0.35);
    expect(clamped.curve).toBe(2.0);
    expect(clamped.sat).toBe(0.0);
    expect(clamped.preset).toBe('custom');
  });

  it('produces deterministic hashes and accurate boost metadata', () => {
    const h1 = hashUltraHdrParams(DEFAULT_ULTRA_HDR_PARAMS);
    const h2 = hashUltraHdrParams({ ...DEFAULT_ULTRA_HDR_PARAMS });
    expect(h1).toBe(h2);

    const meta3 = buildGainMapMetadata({ stops: 2.5, sat: 0.25 });
    expect(meta3.channels).toBe(3);
    expect(meta3.hdrCapacityMax).toBeCloseTo(2 ** 2.5, 4);
    expect(meta3.maxContentBoost).toBeCloseTo(2 ** 3.0, 4);

    const meta1 = buildGainMapMetadata({ stops: 3.0, sat: 0 });
    expect(meta1.channels).toBe(1);
    expect(meta1.maxContentBoost).toBeCloseTo(8, 4);
  });
});

describe('Ultra HDR gain map quality and size', () => {
  it('defaults to the best quality at full size and snaps other values to the allowed choices', () => {
    expect(normalizeUltraHdrParams({})).toMatchObject({ gainMapQuality: 100, gainMapScale: 1 });
    expect(normalizeUltraHdrParams({ gainMapQuality: 97, gainMapScale: 4 })).toMatchObject({ gainMapQuality: 98, gainMapScale: 4 });
    expect(normalizeUltraHdrParams({ gainMapQuality: 10, gainMapScale: 8 })).toMatchObject({ gainMapQuality: 90, gainMapScale: 4 });
    // Left out, they come from the given fallback rather than resetting to the best.
    expect(normalizeUltraHdrParams({ preset: 'mono' }, { encoding: { gainMapQuality: 95, gainMapScale: 2 } }))
      .toMatchObject({ preset: 'mono', gainMapQuality: 95, gainMapScale: 2 });
  });

  it('is not part of a preset', () => {
    expect(normalizeUltraHdrParams({ preset: 'high_impact', gainMapQuality: 90, gainMapScale: 4 }).preset).toBe('high_impact');
  });

  it('keeps the hash of gain maps made before it existed, and changes it otherwise', () => {
    const look = { stops: 2.5, knee: 0.55, curve: 1.2, sat: 0.25 };
    const legacy = hashUltraHdrParams(look);
    expect(hashUltraHdrParams({ ...look, gainMapQuality: 100, gainMapScale: 1 })).toBe(legacy);
    expect(hashUltraHdrParams({ ...look, gainMapQuality: 98, gainMapScale: 1 })).not.toBe(legacy);
    expect(hashUltraHdrParams({ ...look, gainMapQuality: 100, gainMapScale: 4 })).not.toBe(legacy);
  });

  it('reads stored rows and project defaults saved before it existed', () => {
    expect(ultraHdrParamsFromRow({ preset: 'mono', stops: 3, knee: 0.55, curve: 1.2, sat: 0 })).toMatchObject({ preset: 'mono', gainMapQuality: 100, gainMapScale: 1 });
    expect(projectDefaultUltraHdrParams({ preset: 'cinema_natural', stops: 2.5, knee: 0.55, curve: 1.2, sat: 0.25 })).toEqual(DEFAULT_ULTRA_HDR_PARAMS);
    expect(projectDefaultUltraHdrParams(null)).toEqual(DEFAULT_ULTRA_HDR_PARAMS);
  });
});

describe('Ultra HDR custom presets', () => {
  const neon = { id: 'p-neon', name: 'Neon', stops: 3.2, knee: 0.47, curve: 1.4, sat: 0.4 };
  const twin = { id: 'p-twin', name: 'Twin', ...ULTRA_HDR_PRESETS.cinema_natural };

  it('resolves a custom preset id to its look, with values passed alongside overriding it', () => {
    expect(normalizeUltraHdrParams({ preset: 'p-neon' }, { customPresets: [neon] })).toMatchObject({ preset: 'p-neon', stops: 3.2, knee: 0.47 });
    expect(normalizeUltraHdrParams({ preset: 'p-neon', knee: 0.5 }, { customPresets: [neon] })).toMatchObject({ preset: 'custom', stops: 3.2, knee: 0.5 });
    // Unknown ids fall back to the default look.
    expect(normalizeUltraHdrParams({ preset: 'gone' }, { customPresets: [neon] })).toMatchObject({ preset: 'cinema_natural' });
  });

  it('names a look by the preset it was picked from when two presets share it', () => {
    expect(matchUltraHdrPreset(twin, [twin])).toBe('cinema_natural');
    expect(matchUltraHdrPreset(twin, [twin], 'p-twin')).toBe('p-twin');
    expect(matchUltraHdrPreset(neon, [neon])).toBe('p-neon');
  });

  it('creates, edits and deletes only the user\'s own presets, with clamped looks', async () => {
    const rows: any[] = [];
    let n = 0;
    const own = (where: any) => rows.find((r) => r.id === where.id && (!where.userId || r.userId === where.userId)) ?? null;
    const prisma: any = {
      ultraHdrPreset: {
        findMany: async ({ where }: any) => rows.filter((r) => r.userId === where.userId),
        count: async ({ where }: any) => rows.filter((r) => r.userId === where.userId).length,
        findFirst: async ({ where }: any) => own(where),
        create: async ({ data }: any) => {
          const row = { id: `p${++n}`, createdAt: new Date(), updatedAt: new Date(), ...data };
          rows.push(row);
          return row;
        },
        update: async ({ where, data }: any) => Object.assign(own(where), data, { updatedAt: new Date() }),
        delete: async ({ where }: any) => rows.splice(rows.indexOf(own(where)), 1)[0],
      },
    };
    const events: any[] = [];
    const service = new UltraHdrPresetService(prisma, { publishChange: (userId, change) => events.push({ userId, ...change }) });

    const created = await service.create('u1', { name: '  Neon   night ', stops: 9, knee: 0.47 });
    expect(created).toMatchObject({ name: 'Neon night', stops: 4, knee: 0.47, curve: 1.2, sat: 0.25 });
    await expect(service.create('u1', { name: '   ' })).rejects.toBeInstanceOf(UltraHdrPresetError);

    const renamed = await service.update('u1', created.id, { name: 'Neon', sat: 0.4 });
    expect(renamed).toMatchObject({ name: 'Neon', stops: 4, knee: 0.47, sat: 0.4 });
    await expect(service.update('u2', created.id, { name: 'Mine now' })).rejects.toMatchObject({ status: 404 });
    await expect(service.delete('u2', created.id)).rejects.toMatchObject({ status: 404 });
    await expect(service.update('u1', 'mono', { sat: 0.4 })).rejects.toMatchObject({ status: 400 });

    expect(await service.list('u2')).toEqual([]);
    await service.delete('u1', created.id);
    expect(await service.list('u1')).toEqual([]);
    expect(events.map((e) => `${e.userId}:${e.resource}:${e.action}`)).toEqual([
      'u1:hdr_preset:created',
      'u1:hdr_preset:updated',
      'u1:hdr_preset:deleted',
    ]);
  });
});

describe('Ultra HDR status on saving params', () => {
  const row = (over: Partial<{ status: string; paramsHash: string; generatedHash: string | null; gainMapKey: string | null }>) => ({
    status: 'ready', paramsHash: 'a', generatedHash: 'a', gainMapKey: 'k', ...over,
  });

  it('starts a new row stale, or pending when asked to generate', () => {
    expect(nextUltraHdrStatus(null, 'a', false)).toBe('stale');
    expect(nextUltraHdrStatus(null, 'a', true)).toBe('pending');
  });

  it('is ready when the stored gain map already matches', () => {
    expect(nextUltraHdrStatus(row({ status: 'stale', paramsHash: 'b' }), 'a', true)).toBe('ready');
    expect(nextUltraHdrStatus(row({ status: 'pending', paramsHash: 'b' }), 'a', false)).toBe('ready');
  });

  it('keeps a queued item queued when params are saved without generating', () => {
    expect(nextUltraHdrStatus(row({ status: 'pending', paramsHash: 'b', generatedHash: null }), 'c', false)).toBe('pending');
    expect(nextUltraHdrStatus(row({ status: 'ready' }), 'c', false)).toBe('stale');
  });

  it('leaves a run alone that already targets these params, and requeues one that does not', () => {
    expect(nextUltraHdrStatus(row({ status: 'processing', paramsHash: 'c' }), 'c', true)).toBe('processing');
    expect(nextUltraHdrStatus(row({ status: 'processing', paramsHash: 'b' }), 'a', false)).toBe('pending');
  });
});

describe('Ultra HDR native C++ engine & pure-JS compositor', () => {
  const hasBins = fs.existsSync(getUhdrItmBin()) && fs.existsSync(getUhdrAppBin());

  it.skipIf(!hasBins)('generates Q100 Gain Map, packages Ultra HDR, computes luminance stats, and splices in JS', async () => {
    // Synthesize a 128x64 gradient JPEG with dark shadows + bright highlights in memory
    const w = 128;
    const h = 64;
    const raw = Buffer.alloc(w * h * 3);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 3;
        const v = Math.round((x / (w - 1)) * 255);
        raw[idx] = v;
        raw[idx + 1] = Math.round(v * 0.85);
        raw[idx + 2] = Math.round(v * 0.6);
      }
    }
    const buf = await sharp(raw, { raw: { width: w, height: h, channels: 3 } })
      .jpeg({ quality: 98, chromaSubsampling: '4:4:4' })
      .toBuffer();

    // 1. Native C++ streaming uhdr_itm
    const gm = await generateGainMapFromBuffer(buf, { preset: 'cinema_natural' });
    expect(gm.gainMapBuffer[0]).toBe(0xff);
    expect(gm.gainMapBuffer[1]).toBe(0xd8);
    expect(gm.metadata.channels).toBe(3);

    // 2. Native ultrahdr_app Scenario 4 packaging
    const packaged = await packageUltraHdrBuffer(buf, gm.gainMapBuffer, gm.metadata);
    expect(packaged.length).toBeGreaterThan(buf.length);
    expect(packaged.includes(Buffer.from('MPF\0'))).toBe(true);
    expect(
      packaged.includes(Buffer.from('urn:iso:std:iso:ts:21496')) ||
      packaged.includes(Buffer.from('hdrgm')),
    ).toBe(true);

    // 3. Pure-JS browser compositor
    const blob = spliceUltraHdrJpeg(new Uint8Array(buf), new Uint8Array(gm.gainMapBuffer), gm.metadata);
    const spliced = Buffer.from(await blob.arrayBuffer());
    expect(spliced[0]).toBe(0xff);
    expect(spliced[1]).toBe(0xd8);
    expect(spliced.includes(Buffer.from('hdrgm:GainMapMax'))).toBe(true);
    expect(spliced.includes(Buffer.from('MPF\0'))).toBe(true);

    // 4. Visual inspection image + brightness histogram stats
    const vis = await prepareVisualInspectionImage(buf);
    expect(vis.dataUri.startsWith('data:image/jpeg;base64,')).toBe(true);
    expect(vis.stats.width).toBe(w);
    expect(vis.stats.height).toBe(h);
    expect(vis.stats.p99).toBeGreaterThan(vis.stats.p50);
  }, 30_000);

  it.skipIf(!hasBins)('stores the gain map at the asked quality and a fraction of the image size', async () => {
    const w = 130;
    const h = 66;
    const raw = Buffer.alloc(w * h * 3);
    for (let i = 0; i < w * h; i++) {
      const x = i % w;
      const y = Math.floor(i / w);
      const v = Math.round(128 + 120 * Math.sin(x / 5) * Math.cos(y / 4));
      raw.fill(v, i * 3, i * 3 + 3);
    }
    const buf = await sharp(raw, { raw: { width: w, height: h, channels: 3 } }).jpeg({ quality: 95 }).toBuffer();

    const full = await generateGainMapFromBuffer(buf, { preset: 'cinema_natural' });
    const q90 = await generateGainMapFromBuffer(buf, { preset: 'cinema_natural', gainMapQuality: 90 });
    const quarter = await generateGainMapFromBuffer(buf, { preset: 'cinema_natural', gainMapScale: 4 });

    expect(await sharp(full.gainMapBuffer).metadata()).toMatchObject({ width: w, height: h });
    expect(await sharp(quarter.gainMapBuffer).metadata()).toMatchObject({ width: Math.ceil(w / 4), height: Math.ceil(h / 4) });
    expect(q90.gainMapBuffer.length).toBeLessThan(full.gainMapBuffer.length);
    expect(quarter.gainMapBuffer.length).toBeLessThan(full.gainMapBuffer.length);
    expect(quarter.metadata).toEqual(full.metadata);

    // The packager takes a gain map smaller than the image.
    const packaged = await packageUltraHdrBuffer(buf, quarter.gainMapBuffer, quarter.metadata);
    expect(packaged.includes(Buffer.from('MPF\0'))).toBe(true);
  }, 30_000);
});

describe('saving Ultra HDR settings strictly', () => {
  const current = { preset: 'custom', stops: 3.2, knee: 0.48, curve: 1.6, sat: 0.4, gainMapQuality: 95, gainMapScale: 2 } as const;
  const lantern = { id: 'lantern', name: 'Lantern', stops: 2.8, knee: 0.5, curve: 1.3, sat: 0.3 };
  const parse = (input: unknown, requireComplete = false) =>
    parseUltraHdrSettings(input, { customPresets: [lantern], current, requireComplete });

  it('refuses an empty or malformed request instead of resetting to defaults', () => {
    for (const input of [undefined, null, {}, [], 'cinema_natural', 42, { enqueue: true }]) {
      expect(() => parse(input)).toThrow(UltraHdrSettingsError);
    }
  });

  it('refuses values that are not numbers and presets that do not exist', () => {
    expect(() => parse({ stops: '2.5' })).toThrow(/stops must be a number/);
    expect(() => parse({ knee: Number.NaN })).toThrow(/knee must be a number/);
    expect(() => parse({ gainMapQuality: Infinity })).toThrow(/gainMapQuality must be a number/);
    expect(() => parse({ preset: 'no_such_preset' })).toThrow(/Unknown preset/);
    expect(() => parse({ preset: 7 })).toThrow(/preset must be a preset id/);
  });

  it('keeps every saved value a request leaves out', () => {
    expect(parse({ knee: 0.6 })).toEqual({ ...current, knee: 0.6 });
    expect(parse({ gainMapQuality: 100 })).toEqual({ ...current, gainMapQuality: 100 });
  });

  it('takes a preset as the whole look and keeps quality and size', () => {
    expect(parse({ preset: 'mono' })).toEqual({ preset: 'mono', ...ULTRA_HDR_PRESETS.mono, gainMapQuality: 95, gainMapScale: 2 });
    expect(parse({ preset: 'lantern', sat: 0.35 })).toMatchObject({ stops: 2.8, knee: 0.5, curve: 1.3, sat: 0.35 });
    expect(parse({ preset: 'lantern' }).preset).toBe('lantern');
  });

  it('asks a request for many images to be complete', () => {
    expect(() => parse({ knee: 0.6 }, true)).toThrow(/all four look values/);
    expect(() => parse({ preset: 'mono' }, true)).toThrow(/gainMapQuality and gainMapScale/);
    expect(parse({ preset: 'mono', gainMapQuality: 100, gainMapScale: 1 }, true)).toEqual({
      preset: 'mono', ...ULTRA_HDR_PRESETS.mono, gainMapQuality: 100, gainMapScale: 1,
    });
  });

  it('still clamps and snaps numbers that are out of range', () => {
    expect(parse({ stops: 99, gainMapQuality: 97, gainMapScale: 3 })).toMatchObject({ stops: 4, gainMapQuality: 98, gainMapScale: 2 });
  });
});

describe('job HDR snapshot', () => {
  it('records the project default only while auto-generation is on', () => {
    const stored = { preset: 'vivid', stops: 3 };
    expect(jobHdrSnapshot({ hdrEnabled: true, hdrDefaultParams: stored })).toEqual({ enabled: true, params: stored });
    expect(jobHdrSnapshot({ hdrEnabled: true, hdrDefaultParams: null })).toEqual({ enabled: true, params: null });
    expect(jobHdrSnapshot({ hdrEnabled: false, hdrDefaultParams: stored })).toEqual({ enabled: false });
  });

  it('reads back what it wrote, so a later project change does not apply', () => {
    const queued = readJobHdrSnapshot(jobHdrSnapshot({ hdrEnabled: false, hdrDefaultParams: null }));
    expect(queued).toEqual({ enabled: false });
    const on = readJobHdrSnapshot(JSON.parse(JSON.stringify(jobHdrSnapshot({ hdrEnabled: true, hdrDefaultParams: { stops: 2 } }))));
    expect(projectDefaultUltraHdrParams(on?.params)).toEqual(projectDefaultUltraHdrParams({ stops: 2 }));
  });

  it('treats a missing or malformed column as no snapshot', () => {
    expect(readJobHdrSnapshot(null)).toBeNull();
    expect(readJobHdrSnapshot(undefined)).toBeNull();
    expect(readJobHdrSnapshot([])).toBeNull();
    expect(readJobHdrSnapshot({ enabled: 'yes' })).toBeNull();
  });
});

describe('UltraHdrQueue.enqueueProjectItems', () => {
  it('enqueues selected subset items that need generation and separates up-to-date vs in-flight items', async () => {
    const hash = hashUltraHdrParams(DEFAULT_ULTRA_HDR_PARAMS);
    const created: string[] = [];
    const updated: string[] = [];
    const items = [
      { id: 'unset', imageUrl: 'u/1.png', duration: null, hdr: null },
      { id: 'stale', imageUrl: 'u/2.png', duration: null, hdr: { id: 'h-stale', status: 'stale', gainMapKey: 'k', paramsHash: hash, generatedHash: 'old' } },
      { id: 'ready', imageUrl: 'u/3.png', duration: null, hdr: { id: 'h-ready', status: 'ready', gainMapKey: 'k', paramsHash: hash, generatedHash: hash } },
      { id: 'pending', imageUrl: 'u/4.png', duration: null, hdr: { id: 'h-pending', status: 'pending', gainMapKey: null, paramsHash: hash, generatedHash: null } },
      { id: 'processing', imageUrl: 'u/5.png', duration: null, hdr: { id: 'h-processing', status: 'processing', gainMapKey: null, paramsHash: hash, generatedHash: null } },
      { id: 'video', imageUrl: 'u/6.mp4', duration: 5, hdr: null },
    ];
    const prisma: any = {
      project: { findFirst: vi.fn(async () => ({ hdrDefaultParams: null })) },
      albumItem: {
        findMany: vi.fn(async ({ where }: any) => {
          const ids: string[] | undefined = where.id?.in;
          return ids ? items.filter((it) => ids.includes(it.id)) : items;
        }),
      },
      albumItemHdr: {
        create: vi.fn(async ({ data }: any) => { created.push(data.albumItemId); }),
        update: vi.fn(async ({ where }: any) => { updated.push(where.id); }),
      },
    };
    const queue = new UltraHdrQueue(prisma, {} as any);
    queue.stop();

    const subset = await queue.enqueueProjectItems('u1', 'p1', ['unset', 'stale', 'ready', 'pending', 'processing', 'video']);
    expect(subset).toEqual({ enqueued: 2, skipped: 1, inFlight: 2 });
    expect(created).toEqual(['unset']);
    expect(updated).toEqual(['h-stale']);

    const readyOnly = await queue.enqueueProjectItems('u1', 'p1', ['ready']);
    expect(readyOnly).toEqual({ enqueued: 0, skipped: 1, inFlight: 0 });

    const inFlightOnly = await queue.enqueueProjectItems('u1', 'p1', ['pending', 'processing']);
    expect(inFlightOnly).toEqual({ enqueued: 0, skipped: 0, inFlight: 2 });

    const forced = await queue.enqueueProjectItems('u1', 'p1', ['ready'], true);
    expect(forced).toEqual({ enqueued: 1, skipped: 0, inFlight: 0 });
  });
});
