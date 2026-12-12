import fs from 'fs';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import {
  buildGainMapMetadata,
  DEFAULT_ULTRA_HDR_PARAMS,
  hashUltraHdrParams,
  nextUltraHdrStatus,
  normalizeUltraHdrParams,
  ULTRA_HDR_PRESETS,
} from '../../../server/services/ultra-hdr/constants';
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
    expect(portrait).toEqual({ preset: 'cinema_portrait', ...ULTRA_HDR_PRESETS.cinema_portrait });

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
});
