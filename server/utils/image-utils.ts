import sharp from 'sharp';

const THUMBNAIL_MAX_DIMENSION = 768;
const OPTIMIZED_MAX_DIMENSION = 2048;

export function detectImageMimeType(base64: string): string {
  const header = Buffer.from(base64.slice(0, 24), 'base64');
  if (header.length < 12) return 'image/png';

  if (header[0] === 0xff && header[1] === 0xd8) return 'image/jpeg';
  if (
    header.subarray(0, 4).toString('ascii') === 'RIFF' &&
    header.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (header.subarray(0, 3).toString('ascii') === 'GIF') return 'image/gif';

  return 'image/png';
}

/**
 * Generate a thumbnail for list/grid views.
 * 768px keeps album cards sharper on high-density displays without
 * jumping all the way to the optimized asset size.
 */
export async function generateThumbnail(buffer: Buffer): Promise<Buffer> {
  return sharp(buffer)
    .resize(THUMBNAIL_MAX_DIMENSION, THUMBNAIL_MAX_DIMENSION, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 80 })
    .toBuffer();
}

/**
 * Generate an optimized image: max 2048px (2K), 90% JPEG quality.
 */
export async function generateOptimized(buffer: Buffer): Promise<Buffer> {
  return sharp(buffer)
    .resize(OPTIMIZED_MAX_DIMENSION, OPTIMIZED_MAX_DIMENSION, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 90 })
    .toBuffer();
}

/** An image's size as it is shown, after its EXIF rotation. */
export async function imageDimensions(bytes: Buffer): Promise<{ width: number; height: number }> {
  const { width, height, orientation = 1 } = await sharp(bytes).metadata();
  if (!width || !height) throw new Error('The image has no size');
  return orientation >= 5 ? { width: height, height: width } : { width, height };
}
