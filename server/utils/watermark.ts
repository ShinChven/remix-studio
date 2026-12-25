import sharp from 'sharp';
import { z } from 'zod';

const WATERMARK_BASE_SHORT_EDGE = 1080;
const WATERMARK_JPEG_QUALITY = 90;
const IMAGE_EXTENSION = /\.(png|jpe?g|webp|gif|avif|heic|heif|tiff?|bmp)$/i;

export const WATERMARK_EXPORT_MAX_DIMENSIONS = [1024, 1600, 2048] as const;
export const exportMaxDimensionSchema = z.number().int().min(256).max(8192);

/** Export/download filename for a watermarked JPEG copy (e.g. `photo.png` -> `photo_watermark.jpg`). */
export function watermarkExportFileName(filename: string): string {
  const base = filename
    .trim()
    .replace(IMAGE_EXTENSION, '')
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, '_')
    .trim();
  return `${base || 'image'}_watermark.jpg`;
}

export const postWatermarkPositions = [
  'top',
  'bottom',
  'left',
  'right',
  'center',
  'top_left',
  'top_right',
  'bottom_left',
  'bottom_right',
] as const;

export type PostWatermarkPosition = typeof postWatermarkPositions[number];

export type PostWatermarkConfig = {
  enabled: boolean;
  text: string;
  position: PostWatermarkPosition;
  padding: number;
  fontSize: number;
  opacity: number;
  color: string;
};

export const DEFAULT_POST_WATERMARK_SETTING: PostWatermarkConfig = {
  enabled: false,
  text: '',
  position: 'center',
  padding: 32,
  fontSize: 48,
  opacity: 0.35,
  color: '#ffffff',
};

export const postWatermarkSettingSchema = z.object({
  enabled: z.boolean().optional(),
  text: z.string().max(200).optional(),
  position: z.enum(postWatermarkPositions).optional(),
  padding: z.number().int().min(0).max(512).optional(),
  fontSize: z.number().int().min(8).max(256).optional(),
  opacity: z.number().min(0).max(1).optional(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
});

export function serializePostWatermarkSetting(setting: any): PostWatermarkConfig & { id?: string; userId?: string } {
  return {
    id: setting.id,
    userId: setting.userId,
    enabled: Boolean(setting.enabled),
    text: setting.text || '',
    position: postWatermarkPositions.includes(setting.position) ? setting.position : DEFAULT_POST_WATERMARK_SETTING.position,
    padding: Number.isFinite(setting.padding) ? setting.padding : DEFAULT_POST_WATERMARK_SETTING.padding,
    fontSize: Number.isFinite(setting.fontSize) ? setting.fontSize : DEFAULT_POST_WATERMARK_SETTING.fontSize,
    opacity: Number.isFinite(setting.opacity) ? setting.opacity : DEFAULT_POST_WATERMARK_SETTING.opacity,
    color: /^#[0-9a-fA-F]{6}$/.test(setting.color || '') ? setting.color : DEFAULT_POST_WATERMARK_SETTING.color,
  };
}

export function normalizePostWatermarkPayload(setting: z.infer<typeof postWatermarkSettingSchema>): PostWatermarkConfig {
  return serializePostWatermarkSetting({ ...DEFAULT_POST_WATERMARK_SETTING, ...setting });
}

function escapeSvgText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function getWatermarkPoint(
  position: PostWatermarkPosition,
  width: number,
  height: number,
  padding: number,
  fontSize: number,
) {
  const topY = padding + (fontSize / 2);
  const bottomY = height - padding - (fontSize / 2);
  switch (position) {
    case 'top':
      return { x: width / 2, y: topY, anchor: 'middle' };
    case 'bottom':
      return { x: width / 2, y: bottomY, anchor: 'middle' };
    case 'left':
      return { x: padding, y: height / 2, anchor: 'start' };
    case 'right':
      return { x: width - padding, y: height / 2, anchor: 'end' };
    case 'top_left':
      return { x: padding, y: topY, anchor: 'start' };
    case 'top_right':
      return { x: width - padding, y: topY, anchor: 'end' };
    case 'bottom_left':
      return { x: padding, y: bottomY, anchor: 'start' };
    case 'bottom_right':
      return { x: width - padding, y: bottomY, anchor: 'end' };
    case 'center':
    default:
      return { x: width / 2, y: height / 2, anchor: 'middle' };
  }
}

function getScaledWatermarkMetrics(width: number, height: number, setting: PostWatermarkConfig) {
  const shortEdge = Math.min(width, height);
  const scale = shortEdge / WATERMARK_BASE_SHORT_EDGE;
  const fontSize = Math.max(1, Math.min(setting.fontSize * scale, shortEdge * 0.5));
  const padding = Math.max(0, Math.min(setting.padding * scale, shortEdge / 2));
  return { fontSize, padding };
}

/**
 * The watermark as an SVG the size of the image, ready to composite over it,
 * or null when there is nothing to draw.
 */
export function buildPostWatermarkOverlay(
  width: number,
  height: number,
  setting?: PostWatermarkConfig | null,
): Buffer | null {
  const text = setting?.text?.trim();
  if (!setting?.enabled || !text || !width || !height) return null;

  const { padding, fontSize } = getScaledWatermarkMetrics(width, height, setting);
  const point = getWatermarkPoint(setting.position, width, height, padding, fontSize);
  const svg = `
    <svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
      <text
        x="${point.x}"
        y="${point.y}"
        text-anchor="${point.anchor}"
        dominant-baseline="middle"
        font-family="Arial, Helvetica, sans-serif"
        font-size="${fontSize}"
        font-weight="700"
        fill="${setting.color}"
        fill-opacity="${setting.opacity}"
      >${escapeSvgText(text)}</text>
    </svg>`;
  return Buffer.from(svg);
}

/**
 * Hold an Ultra HDR gain map at "no boost" wherever the watermark is drawn, so
 * the watermark shows at the same brightness on an HDR screen as on an SDR one
 * instead of being lifted like a highlight. The same text is drawn in black,
 * which a gain map reads as no boost, at the same opacity. A gain map is the
 * image scaled evenly, and the watermark's size and spacing follow the short
 * edge, so drawing it at the gain map's own size lines it up with the image.
 */
export async function applyWatermarkToGainMap(gainMap: Buffer, setting?: PostWatermarkConfig | null): Promise<Buffer> {
  if (!setting?.enabled || !setting.text?.trim()) return gainMap;
  const metadata = await sharp(gainMap).metadata();
  const width = metadata.width || 0;
  const height = metadata.height || 0;
  const overlay = buildPostWatermarkOverlay(width, height, { ...setting, color: '#000000' });
  if (!overlay) return gainMap;

  let pipeline = sharp(gainMap).composite([{ input: overlay, blend: 'over' }]);
  if (metadata.channels === 1) pipeline = pipeline.toColourspace('b-w');
  return pipeline.jpeg({ quality: 100, chromaSubsampling: '4:4:4' }).toBuffer();
}

export interface ApplyPostWatermarkOptions {
  /** Shrink so the longest edge is at most this many pixels before drawing the watermark. */
  maxDimension?: number;
}

export async function applyPostWatermark(
  buffer: Buffer,
  setting?: PostWatermarkConfig | null,
  options?: ApplyPostWatermarkOptions,
): Promise<Buffer> {
  if (!setting?.enabled || !setting.text?.trim()) return buffer;

  // Measure the image the way it will be drawn: autoOrient() below stands an
  // EXIF-rotated photo upright before the watermark is laid over it.
  const metadata = await sharp(buffer).metadata();
  const origWidth = metadata.autoOrient?.width || metadata.width || 0;
  const origHeight = metadata.autoOrient?.height || metadata.height || 0;
  const maxDimension = options?.maxDimension;

  if (maxDimension && Math.max(origWidth, origHeight) > maxDimension) {
    // Decode, stand upright and resize once to raw pixels so the SVG overlay
    // matches the exact resized size and the image is JPEG-encoded only once.
    const resized = await sharp(buffer)
      .autoOrient()
      .resize(maxDimension, maxDimension, { fit: 'inside', withoutEnlargement: true })
      .toColourspace('srgb')
      .raw()
      .toBuffer({ resolveWithObject: true });
    const overlay = buildPostWatermarkOverlay(resized.info.width, resized.info.height, setting);
    if (!overlay) return buffer;

    return sharp(resized.data, {
      raw: {
        width: resized.info.width,
        height: resized.info.height,
        channels: resized.info.channels,
      },
    })
      .composite([{ input: overlay, blend: 'over' }])
      .jpeg({ quality: WATERMARK_JPEG_QUALITY })
      .toBuffer();
  }

  const overlay = buildPostWatermarkOverlay(origWidth, origHeight, setting);
  if (!overlay) return buffer;

  return sharp(buffer)
    .autoOrient()
    .composite([{ input: overlay, blend: 'over' }])
    .jpeg({ quality: WATERMARK_JPEG_QUALITY })
    .toBuffer();
}
