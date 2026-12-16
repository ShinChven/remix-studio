import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

/**
 * HEIC / HEIF photos (what iPhones take by default) as album uploads.
 *
 * sharp's bundled libheif decodes AVIF only, not HEVC, so HEIC is turned into
 * a JPEG with libheif's own `heif-convert` (Debian: libheif-examples), which
 * keeps the photo's EXIF, colour profile and XMP. Everything after that —
 * thumbnails, Ultra HDR gain maps, downloads — sees an ordinary JPEG.
 */

/** ISO-BMFF brands of HEVC-coded HEIF stills, and the generic HEIF brands. */
const HEIF_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1']);

/** JPEG quality for converted photos: past what the HEVC original holds, short of doubling its size. */
export const HEIF_JPEG_QUALITY = 95;

/** Whether a file head is a HEIF still image (HEIC and kin; AVIF is not this). */
export function isHeifImage(head: Buffer): boolean {
  if (head.length < 12 || head.toString('latin1', 4, 8) !== 'ftyp') return false;
  return HEIF_BRANDS.has(head.toString('latin1', 8, 12));
}

export class HeifConvertError extends Error {}

function heifConvertBin(): string {
  const fromEnv = process.env.HEIF_CONVERT_BIN;
  if (fromEnv) return fromEnv;
  for (const candidate of ['/usr/bin/heif-convert', '/usr/local/bin/heif-convert', '/opt/homebrew/bin/heif-convert']) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return 'heif-convert';
}

/** Whether this server can convert HEIC at all. */
export async function heifConvertAvailable(): Promise<boolean> {
  try {
    await execFileAsync(heifConvertBin(), ['--version'], { timeout: 10_000 });
    return true;
  } catch (e: any) {
    // Older heif-convert prints its version and exits non-zero; only a missing binary counts.
    return e?.code !== 'ENOENT';
  }
}

/**
 * Sets the EXIF orientation tag of a JPEG to 1 (upright), in place, when it
 * has one. libheif turns the pixels upright as it decodes (the HEIF `irot` and
 * `imir` boxes), but some versions copy the EXIF tag over unchanged, which
 * would have the photo turned a second time. Returns whether a tag was set.
 */
export function resetJpegExifOrientation(jpeg: Buffer): boolean {
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return false;
  let i = 2;
  while (i + 4 <= jpeg.length && jpeg[i] === 0xff) {
    const marker = jpeg[i + 1];
    if (marker === 0xda || marker === 0xd9) return false;
    const length = jpeg.readUInt16BE(i + 2);
    const payload = i + 4;
    if (marker === 0xe1 && jpeg.toString('latin1', payload, payload + 6) === 'Exif\0\0') {
      const tiff = payload + 6;
      const order = jpeg.toString('latin1', tiff, tiff + 2);
      if (order !== 'II' && order !== 'MM') return false;
      const le = order === 'II';
      const u16 = (at: number) => (le ? jpeg.readUInt16LE(at) : jpeg.readUInt16BE(at));
      const u32 = (at: number) => (le ? jpeg.readUInt32LE(at) : jpeg.readUInt32BE(at));
      const ifd = tiff + u32(tiff + 4);
      const end = i + 2 + length;
      if (ifd + 2 > end) return false;
      const count = u16(ifd);
      for (let n = 0; n < count; n += 1) {
        const entry = ifd + 2 + n * 12;
        if (entry + 12 > end) return false;
        if (u16(entry) !== 0x0112) continue;
        if (le) jpeg.writeUInt16LE(1, entry + 8);
        else jpeg.writeUInt16BE(1, entry + 8);
        return true;
      }
      return false;
    }
    i += 2 + length;
  }
  return false;
}

/** The photo's primary image as an upright JPEG, with its EXIF, colour profile and XMP. */
export async function convertHeifToJpeg(heif: Buffer): Promise<Buffer> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'heif-'));
  const input = path.join(dir, 'in.heic');
  const output = path.join(dir, 'out.jpg');
  try {
    await fs.promises.writeFile(input, heif);
    try {
      await execFileAsync(heifConvertBin(), ['-q', String(HEIF_JPEG_QUALITY), input, output], { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
    } catch (e: any) {
      if (e?.code === 'ENOENT') throw new HeifConvertError('This server cannot read HEIC photos (heif-convert is not installed)');
      throw new HeifConvertError('The HEIC photo could not be read');
    }
    // heif-convert may also write auxiliary images (depth, an HDR gain map) beside it; only the primary is kept.
    const jpeg = await fs.promises.readFile(output).catch(() => null);
    if (!jpeg) throw new HeifConvertError('The HEIC photo could not be read');
    resetJpegExifOrientation(jpeg);
    return jpeg;
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
