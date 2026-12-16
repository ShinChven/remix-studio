import sharp from 'sharp';
import type { MediaKind } from './media-ingest';

/**
 * Helpers for files a user adds to an album by hand, as opposed to files a
 * generation job produced.
 */

/** The kind of file a project's album holds; text albums hold none. */
export function albumUploadKind(project: { type: string; format: string | null }): MediaKind | null {
  if (project.type === 'text') return null;
  if (project.type === 'video' || project.type === 'audio') return project.type;
  if ((project.type === 'comfyui' || project.type === 'civitai') && project.format === 'mp4') return 'video';
  return 'image';
}

/** The album format column for a stored key; null for formats the app has no value for (gif, mov, mkv). */
export function albumFormatForKey(key: string): string | null {
  const ext = key.split('.').pop()?.toLowerCase() ?? '';
  if (ext === 'jpg' || ext === 'jpeg') return 'jpeg';
  return ['png', 'webp', 'mp4', 'webm', 'wav', 'mp3', 'm4a', 'aac', 'ogg'].includes(ext) ? ext : null;
}

const COMMON_RATIOS: Array<[number, number]> = [
  [1, 1], [4, 3], [3, 4], [3, 2], [2, 3], [16, 9], [9, 16], [5, 4], [4, 5], [21, 9], [9, 21], [2, 1], [1, 2],
];

/**
 * An aspect ratio label for pixel dimensions: the nearest common ratio when it
 * is within 2%, so a 4032×3024 photo files under 4:3 next to generated
 * images, else the reduced fraction.
 */
export function aspectRatioLabel(width: number, height: number): string | undefined {
  if (!(width > 0 && height > 0)) return undefined;
  const actual = width / height;
  let best: [number, number] | null = null;
  let bestError = Infinity;
  for (const ratio of COMMON_RATIOS) {
    const error = Math.abs(actual / (ratio[0] / ratio[1]) - 1);
    if (error < bestError) {
      best = ratio;
      bestError = error;
    }
  }
  if (best && bestError <= 0.02) return `${best[0]}:${best[1]}`;
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  const divisor = gcd(Math.round(width), Math.round(height));
  return `${Math.round(width) / divisor}:${Math.round(height) / divisor}`;
}

export interface PreparedImage {
  buffer: Buffer;
  width?: number;
  height?: number;
}

/**
 * Camera photos often store their pixels sideways with an EXIF orientation
 * tag. Thumbnails, optimized copies and Ultra HDR gain maps all read the raw
 * pixels, so such a photo is turned upright once, here. It keeps all of its
 * metadata: EXIF (location, capture time, camera), XMP, and its own colour
 * profile, so a Display P3 photo stays P3 rather than being converted to
 * sRGB. Upright files are returned unchanged, byte for byte.
 */
export async function prepareUploadedImage(buffer: Buffer, mimeType: string): Promise<PreparedImage> {
  const meta = await sharp(buffer).metadata();
  const orientation = meta.orientation ?? 1;
  if (orientation <= 1 || mimeType === 'image/gif') {
    return { buffer, width: meta.width, height: meta.height };
  }

  let pipeline = sharp(buffer).rotate().keepMetadata();
  if (mimeType === 'image/jpeg') pipeline = pipeline.jpeg({ quality: 100, chromaSubsampling: '4:4:4' });
  else if (mimeType === 'image/webp') pipeline = pipeline.webp({ lossless: true });
  else pipeline = pipeline.png();
  const { data, info } = await pipeline.toBuffer({ resolveWithObject: true });
  return { buffer: data, width: info.width, height: info.height };
}

const MAX_UPLOAD_BASENAME = 120;

/**
 * The name an uploaded file is stored under, without extension: the device's
 * own file name, kept readable (letters and digits of any script, "-", "_",
 * "."), with anything else, spaces and path separators included, made "_".
 */
export function uploadFilenameBase(filename: string): string {
  const leaf = filename.split(/[\\/]/).pop() ?? '';
  const withoutExt = leaf.replace(/\.[^.]*$/, '');
  const cleaned = withoutExt
    .normalize('NFC')
    .replace(/[^\p{L}\p{N}._-]+/gu, '_')
    .replace(/^[._]+|[._]+$/g, '')
    .slice(0, MAX_UPLOAD_BASENAME);
  return cleaned || 'upload';
}

/**
 * The first of `base.ext`, `base_2.ext`, `base_3.ext`… that no album item
 * uses yet (compared without case, as album renames do) and `isFree` accepts.
 */
export async function uniqueUploadFilename(
  base: string,
  ext: string,
  takenNames: ReadonlySet<string>,
  isFree: (filename: string) => Promise<boolean>,
): Promise<string> {
  for (let n = 1; n < 1000; n += 1) {
    const name = n === 1 ? `${base}.${ext}` : `${base}_${n}.${ext}`;
    if (takenNames.has(name.toLowerCase())) continue;
    if (await isFree(name)) return name;
  }
  return `${base}_${Date.now()}.${ext}`;
}
