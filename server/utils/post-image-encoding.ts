import sharp, { type Sharp } from 'sharp';
import { buildPostWatermarkOverlay, type PostWatermarkConfig } from './watermark';

/**
 * How campaign post images are encoded, and how big they may be when they
 * leave for a social platform.
 *
 * A post's stored image (its `.raw.jpg`) is the file that gets published, so
 * it is encoded once, at high quality, straight from the source pixels with
 * the watermark drawn in the same pass. The `.opt` and `.thumb` copies are
 * previews for the app only.
 */

/** Longest edge of a stored post image. X serves up to 4096 px. */
export const POST_IMAGE_MAX_DIMENSION = 4096;

/**
 * Largest image file we hand to X. X's one-shot media upload takes the file as
 * base64 inside a JSON body, which is 4/3 the size of the file, and the 5 MB
 * limit X documents is enforced on that: a 3.8 MB JPEG already fails. 3.5 MB
 * of file is about 4.67 MB of base64, which leaves room under 5 MB.
 */
export const X_IMAGE_UPLOAD_MAX_BYTES = 3_500_000;

/** Threads fetches the image from a URL itself and takes up to 8 MB. */
export const THREADS_IMAGE_MAX_BYTES = 8_000_000;

/**
 * DeviantArt takes the file as a multipart upload. Its API documents no size
 * cap, only an "upload is too large" error; stored post images sit well below
 * this, so it only guards media added from an arbitrary source.
 */
export const DEVIANTART_IMAGE_MAX_BYTES = 8_000_000;

/**
 * A stored post image is kept within the strictest platform's budget, so it
 * can be published byte for byte without being re-encoded at send time.
 */
export const POST_IMAGE_STORED_MAX_BYTES = X_IMAGE_UPLOAD_MAX_BYTES;

type ChromaSubsampling = '4:4:4' | '4:2:0';

export interface JpegStep {
  quality: number;
  chromaSubsampling: ChromaSubsampling;
  /** Shrink so the longest edge is at most this, when set. */
  maxDimension?: number;
}

/**
 * Fallbacks for an image over its budget, mildest first: lower quality at full
 * size, then halved colour resolution, then smaller sizes. Almost every image
 * fits at the first step; the rest exist so a send never fails on size.
 */
export const BUDGET_FALLBACK_STEPS: readonly JpegStep[] = [
  { quality: 92, chromaSubsampling: '4:4:4' },
  { quality: 88, chromaSubsampling: '4:4:4' },
  { quality: 88, chromaSubsampling: '4:2:0' },
  { quality: 85, chromaSubsampling: '4:2:0' },
  { quality: 82, chromaSubsampling: '4:2:0' },
  { quality: 82, chromaSubsampling: '4:2:0', maxDimension: 3584 },
  { quality: 82, chromaSubsampling: '4:2:0', maxDimension: 3072 },
  { quality: 82, chromaSubsampling: '4:2:0', maxDimension: 2560 },
  { quality: 82, chromaSubsampling: '4:2:0', maxDimension: 2048 },
];

/** The first try for a stored post image: near-lossless, full colour. */
export const POST_IMAGE_STORE_STEP: JpegStep = { quality: 95, chromaSubsampling: '4:4:4' };

export class ImageBudgetError extends Error {
  constructor(readonly bytes: number, readonly maxBytes: number) {
    super(`Image is still ${bytes} bytes after every fallback; the limit is ${maxBytes} bytes.`);
    this.name = 'ImageBudgetError';
  }
}

async function encodeStep(make: () => Sharp, step: JpegStep): Promise<Buffer> {
  let pipeline = make();
  if (step.maxDimension) {
    pipeline = pipeline.resize(step.maxDimension, step.maxDimension, { fit: 'inside', withoutEnlargement: true });
  }
  return pipeline
    .jpeg({ quality: step.quality, chromaSubsampling: step.chromaSubsampling })
    .toBuffer();
}

/**
 * Encode with each step in turn until the JPEG is at most `maxBytes`.
 * `make` returns a fresh pipeline over the same pixels for every try.
 */
async function encodeWithinBudget(
  make: () => Sharp,
  maxBytes: number,
  steps: readonly JpegStep[],
): Promise<{ buffer: Buffer; step: JpegStep }> {
  let last: Buffer | null = null;
  for (const step of steps) {
    const buffer = await encodeStep(make, step);
    if (buffer.length <= maxBytes) return { buffer, step };
    last = buffer;
  }
  throw new ImageBudgetError(last?.length ?? 0, maxBytes);
}

function isWatermarkActive(setting?: PostWatermarkConfig | null): setting is PostWatermarkConfig {
  return Boolean(setting?.enabled && setting.text?.trim());
}

/**
 * Turn an uploaded or imported image into a post's stored image: upright, at
 * most 4096 px on its longest edge, watermarked if the user has a watermark
 * on, and JPEG-encoded exactly once at quality 95 with full colour resolution.
 *
 * A JPEG that already fits as-is (no watermark, upright, small enough in both
 * pixels and bytes) is kept byte for byte, so it is never compressed again.
 */
export async function encodePostImage(source: Buffer, watermark?: PostWatermarkConfig | null): Promise<Buffer> {
  const metadata = await sharp(source).metadata();
  const width = metadata.autoOrient?.width || metadata.width || 0;
  const height = metadata.autoOrient?.height || metadata.height || 0;
  const upright = !metadata.orientation || metadata.orientation === 1;
  const withWatermark = isWatermarkActive(watermark);

  if (
    metadata.format === 'jpeg' &&
    !withWatermark &&
    upright &&
    width > 0 &&
    Math.max(width, height) <= POST_IMAGE_MAX_DIMENSION &&
    source.length <= POST_IMAGE_STORED_MAX_BYTES
  ) {
    return source;
  }

  // Decode, stand upright and resize once into raw pixels; nothing in between
  // is compressed, so the JPEG below is the only lossy step.
  const resized = await sharp(source)
    .autoOrient()
    .resize(POST_IMAGE_MAX_DIMENSION, POST_IMAGE_MAX_DIMENSION, { fit: 'inside', withoutEnlargement: true })
    .raw()
    .toBuffer({ resolveWithObject: true });
  let pixels = resized.data;
  let info = resized.info;

  const overlay = withWatermark ? buildPostWatermarkOverlay(info.width, info.height, watermark) : null;
  if (overlay) {
    // A separate raw pass: sharp resizes before it composites, so drawing the
    // watermark in the same pipeline as a later fallback resize would not work.
    const marked = await sharp(pixels, { raw: { width: info.width, height: info.height, channels: info.channels } })
      .composite([{ input: overlay, blend: 'over' }])
      .raw()
      .toBuffer({ resolveWithObject: true });
    pixels = marked.data;
    info = marked.info;
  }

  const raw = { width: info.width, height: info.height, channels: info.channels };
  const { buffer } = await encodeWithinBudget(
    () => sharp(pixels, { raw }),
    POST_IMAGE_STORED_MAX_BYTES,
    [POST_IMAGE_STORE_STEP, ...BUDGET_FALLBACK_STEPS],
  );
  return buffer;
}

export interface FitImageResult {
  buffer: Buffer;
  mimeType: string;
  originalBytes: number;
  finalBytes: number;
  /** False when the image was already within budget and is sent unchanged. */
  reencoded: boolean;
  step?: JpegStep;
}

/**
 * Make sure an image about to be published is at most `maxBytes`. One that
 * already fits is returned untouched; one that does not is re-encoded with the
 * mildest fallback that brings it under the limit.
 */
export async function fitImageToBudget(input: Buffer, mimeType: string, maxBytes: number): Promise<FitImageResult> {
  if (input.length <= maxBytes) {
    return { buffer: input, mimeType, originalBytes: input.length, finalBytes: input.length, reencoded: false };
  }

  const { buffer, step } = await encodeWithinBudget(
    () => sharp(input).autoOrient(),
    maxBytes,
    BUDGET_FALLBACK_STEPS,
  );
  return {
    buffer,
    mimeType: 'image/jpeg',
    originalBytes: input.length,
    finalBytes: buffer.length,
    reencoded: true,
    step,
  };
}

/** Instagram fetches the image from a URL itself and takes JPEGs up to 8 MB. */
export const INSTAGRAM_IMAGE_MAX_BYTES = 8_000_000;
/** Instagram shows images up to 1440 px wide and scales larger ones down. */
export const INSTAGRAM_IMAGE_MAX_WIDTH = 1440;
/**
 * The frames Instagram accepts, from 4:5 portrait to 1.91:1 landscape, kept a
 * hair inside so rounding a pixel never lands just outside.
 */
export const INSTAGRAM_MIN_RATIO = 0.801;
export const INSTAGRAM_MAX_RATIO = 1.9;

export interface InstagramImage {
  buffer: Buffer;
  width: number;
  height: number;
  /** Whether bars were added to bring the image into the frame. */
  padded: boolean;
}

/** The frame an image of this shape goes into on Instagram: its own, or the nearest it accepts. */
export function instagramFrameRatio(width: number, height: number): number {
  const ratio = width / height;
  return Math.min(INSTAGRAM_MAX_RATIO, Math.max(INSTAGRAM_MIN_RATIO, ratio));
}

/**
 * An image as Instagram takes it: an sRGB JPEG at most 1440 px wide, in a
 * frame from 4:5 to 1.91:1. An image outside that frame, or not in the frame
 * given for a carousel (Instagram crops every carousel image to the first
 * one's shape), gets black bars rather than being cropped, so nothing at its
 * edges, a watermark included, is cut off.
 */
export async function fitInstagramImage(input: Buffer, frameRatio?: number): Promise<InstagramImage> {
  const metadata = await sharp(input).metadata();
  const width = metadata.autoOrient?.width || metadata.width || 0;
  const height = metadata.autoOrient?.height || metadata.height || 0;
  if (!width || !height) throw new Error('Cannot read the image size for Instagram.');

  const target = frameRatio ?? instagramFrameRatio(width, height);
  let padX = 0;
  let padY = 0;
  if (width / height < target - 0.001) padX = Math.ceil(height * target) - width;
  else if (width / height > target + 0.001) padY = Math.ceil(width / target) - height;

  const framed = await sharp(input)
    .autoOrient()
    .extend({
      left: Math.floor(padX / 2),
      right: Math.ceil(padX / 2),
      top: Math.floor(padY / 2),
      bottom: Math.ceil(padY / 2),
      background: { r: 0, g: 0, b: 0, alpha: 1 },
    })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const raw = { width: framed.info.width, height: framed.info.height, channels: framed.info.channels };

  const { buffer } = await encodeWithinBudget(
    () => sharp(framed.data, { raw })
      .resize({ width: INSTAGRAM_IMAGE_MAX_WIDTH, withoutEnlargement: true })
      .flatten({ background: { r: 0, g: 0, b: 0 } })
      .toColourspace('srgb'),
    INSTAGRAM_IMAGE_MAX_BYTES,
    [{ quality: 92, chromaSubsampling: '4:4:4' }, ...BUDGET_FALLBACK_STEPS],
  );
  const out = await sharp(buffer).metadata();
  return { buffer, width: out.width || 0, height: out.height || 0, padded: padX > 0 || padY > 0 };
}
