import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { describe, expect, test } from 'vitest';
import { convertHeifToJpeg, heifConvertAvailable, isHeifImage, resetJpegExifOrientation } from '../../../server/services/heif-convert';

// A 96×64 HEIC as an iPhone writes one: turned by an `irot` box and tagged
// EXIF orientation 6, with a Display P3 profile, GPS, capture time and an XMP rating.
const portrait = fs.readFileSync(path.join(__dirname, '../../fixtures/portrait.heic'));
const canConvert = await heifConvertAvailable();

describe('isHeifImage', () => {
  test('knows a HEIC by its brand', () => {
    expect(isHeifImage(portrait.subarray(0, 128))).toBe(true);
  });

  test('is not fooled by AVIF, MP4 or JPEG', async () => {
    const ftyp = (brand: string) => Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from(`ftyp${brand}`, 'latin1'), Buffer.alloc(12)]);
    expect(isHeifImage(ftyp('avif'))).toBe(false);
    expect(isHeifImage(ftyp('isom'))).toBe(false);
    expect(isHeifImage(await sharp({ create: { width: 4, height: 4, channels: 3, background: '#000' } }).jpeg().toBuffer())).toBe(false);
  });
});

describe('resetJpegExifOrientation', () => {
  test('sets a sideways tag to upright without touching the pixels', async () => {
    const tagged = await sharp({ create: { width: 30, height: 20, channels: 3, background: '#39c' } }).withMetadata({ orientation: 6 }).jpeg().toBuffer();
    const before = Buffer.from(tagged);
    expect(resetJpegExifOrientation(tagged)).toBe(true);
    const meta = await sharp(tagged).metadata();
    expect(meta).toMatchObject({ orientation: 1, width: 30, height: 20 });
    expect(tagged.length).toBe(before.length);
  });

  test('does nothing to a JPEG without EXIF', async () => {
    const plain = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#000' } }).jpeg().toBuffer();
    expect(resetJpegExifOrientation(plain)).toBe(false);
  });
});

describe.skipIf(!canConvert)('convertHeifToJpeg', () => {
  test('makes an upright JPEG that keeps the photo’s metadata', async () => {
    const jpeg = await convertHeifToJpeg(portrait);
    const meta = await sharp(jpeg).metadata();
    expect(meta).toMatchObject({ format: 'jpeg', width: 64, height: 96 });
    expect(meta.orientation ?? 1).toBe(1);
    expect(meta.icc?.length).toBeGreaterThan(0);
    expect(meta.exif?.toString('latin1')).toContain('iPhone 16 Pro');
    expect(meta.xmp?.toString()).toMatch(/Rating[^0-9]*5/);
  });

  test('refuses bytes that only look like HEIC', async () => {
    const broken = Buffer.concat([portrait.subarray(0, 64), Buffer.alloc(200)]);
    await expect(convertHeifToJpeg(broken)).rejects.toThrow('could not be read');
  });
});
