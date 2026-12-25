import crypto from 'crypto';

export type {
  UltraHdrBuiltInPresetId,
  UltraHdrCustomPreset,
  UltraHdrEncoding,
  UltraHdrLook,
  UltraHdrParams,
  UltraHdrPresetId,
} from '../../../src/types';
import type { UltraHdrCustomPreset, UltraHdrEncoding, UltraHdrParams } from '../../../src/types';
import {
  DEFAULT_ULTRA_HDR_ENCODING,
  DEFAULT_ULTRA_HDR_PARAMS,
  normalizeUltraHdrEncoding,
  normalizeUltraHdrParams,
} from '../../../src/lib/ultra-hdr-params';

export interface UltraHdrGainMapMetadata {
  maxContentBoost: number;
  minContentBoost: number;
  hdrCapacityMax: number;
  channels: 1 | 3;
}

export {
  DEFAULT_ULTRA_HDR_ENCODING,
  DEFAULT_ULTRA_HDR_PARAMS,
  ULTRA_HDR_CUSTOM_PRESET_LIMIT,
  ULTRA_HDR_GAIN_MAP_QUALITIES,
  ULTRA_HDR_GAIN_MAP_SCALES,
  ULTRA_HDR_PARAM_RANGES,
  ULTRA_HDR_PRESET_IDS,
  ULTRA_HDR_PRESET_NAME_MAX,
  ULTRA_HDR_PRESETS,
  matchUltraHdrPreset,
  normalizeUltraHdrLook,
  normalizeUltraHdrParams,
} from '../../../src/lib/ultra-hdr-params';

/**
 * Identifies the gain map a set of params produces. Quality and size enter the hash only when they
 * differ from the best (the defaults), so gain maps made before they existed keep their hash.
 */
export function hashUltraHdrParams(
  params: Pick<UltraHdrParams, 'stops' | 'knee' | 'curve' | 'sat'> & Partial<UltraHdrEncoding>,
): string {
  let canonical = `${params.stops.toFixed(2)}:${params.knee.toFixed(3)}:${params.curve.toFixed(2)}:${params.sat.toFixed(2)}`;
  const quality = params.gainMapQuality ?? DEFAULT_ULTRA_HDR_ENCODING.gainMapQuality;
  const scale = params.gainMapScale ?? DEFAULT_ULTRA_HDR_ENCODING.gainMapScale;
  if (quality !== DEFAULT_ULTRA_HDR_ENCODING.gainMapQuality || scale !== DEFAULT_ULTRA_HDR_ENCODING.gainMapScale) {
    canonical += `:q${quality}:s${scale}`;
  }
  return crypto.createHash('sha1').update(canonical).digest('hex').slice(0, 12);
}

/** An item's (or a queue row's) stored HDR columns. */
export interface UltraHdrParamRow {
  preset?: string | null;
  stops: number;
  knee: number;
  curve: number;
  sat: number;
  gainMapQuality?: number | null;
  gainMapScale?: number | null;
}

/** The params an item's stored columns describe. */
export function ultraHdrParamsFromRow(
  row: UltraHdrParamRow,
  customPresets: readonly UltraHdrCustomPreset[] = [],
): UltraHdrParams {
  return normalizeUltraHdrParams(
    {
      preset: row.preset ?? undefined,
      stops: row.stops,
      knee: row.knee,
      curve: row.curve,
      sat: row.sat,
      gainMapQuality: row.gainMapQuality ?? undefined,
      gainMapScale: row.gainMapScale ?? undefined,
    },
    { customPresets },
  );
}

/** A project's default params as stored (JSON, possibly from before quality and size existed). */
export function projectDefaultUltraHdrParams(
  stored: unknown,
  customPresets: readonly UltraHdrCustomPreset[] = [],
): UltraHdrParams {
  const value = stored && typeof stored === 'object' && !Array.isArray(stored) ? (stored as Partial<UltraHdrParams>) : DEFAULT_ULTRA_HDR_PARAMS;
  return normalizeUltraHdrParams(value, { customPresets });
}

/**
 * A project's Ultra HDR auto-generation setting as a job records it when it is
 * queued. The job's images get gain maps by this, not by whatever the project
 * says when they finish. `params` is the project's stored default, as stored.
 */
export interface JobHdrSnapshot {
  enabled: boolean;
  params?: unknown;
}

export function jobHdrSnapshot(project: { hdrEnabled: boolean; hdrDefaultParams: unknown }): JobHdrSnapshot {
  return project.hdrEnabled ? { enabled: true, params: project.hdrDefaultParams ?? null } : { enabled: false };
}

/** The snapshot a job's `hdr` column holds, or null when it holds none. */
export function readJobHdrSnapshot(value: unknown): JobHdrSnapshot | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { enabled, params } = value as Record<string, unknown>;
  if (typeof enabled !== 'boolean') return null;
  return enabled ? { enabled, params: params ?? null } : { enabled };
}

/** Gain map quality and size of a stored row, or of a project's defaults. */
export function encodingOfRow(row: { gainMapQuality?: number | null; gainMapScale?: number | null } | null | undefined): UltraHdrEncoding {
  return normalizeUltraHdrEncoding({ gainMapQuality: row?.gainMapQuality ?? undefined, gainMapScale: row?.gainMapScale ?? undefined });
}

export function buildGainMapMetadata(params: Pick<UltraHdrParams, 'stops' | 'sat'>): UltraHdrGainMapMetadata {
  const isRgb = params.sat > 1e-6;
  const maxStops = isRgb ? params.stops + 0.5 : params.stops;
  return {
    maxContentBoost: Number((2 ** maxStops).toFixed(6)),
    minContentBoost: 1,
    hdrCapacityMax: Number((2 ** params.stops).toFixed(6)),
    channels: isRgb ? 3 : 1,
  };
}

export interface UltraHdrStatusInput {
  status: string;
  paramsHash: string;
  generatedHash?: string | null;
  gainMapKey?: string | null;
}

/**
 * The status an item's HDR row takes when new params are saved for it.
 *
 * - The run in flight already targets these params: it stays processing.
 * - A stored gain map was made with these params: ready, nothing to do.
 * - Asked to generate, or already queued: pending (a queued item stays queued
 *   even when the new params are saved without asking to generate).
 * - Otherwise: stale, waiting for the user to generate.
 */
export function nextUltraHdrStatus(
  existing: UltraHdrStatusInput | null | undefined,
  paramsHash: string,
  enqueue: boolean,
): 'processing' | 'ready' | 'pending' | 'stale' {
  if (existing?.status === 'processing' && existing.paramsHash === paramsHash) return 'processing';
  if (existing?.status !== 'processing' && existing?.gainMapKey && existing.generatedHash === paramsHash) {
    return 'ready';
  }
  if (enqueue) return 'pending';
  if (existing?.status === 'pending' || existing?.status === 'processing') return 'pending';
  return 'stale';
}

/** The param columns written with a saved set of params. */
export function ultraHdrParamColumns(params: UltraHdrParams, paramsHash: string) {
  return {
    preset: params.preset ?? 'custom',
    stops: params.stops,
    knee: params.knee,
    curve: params.curve,
    sat: params.sat,
    gainMapQuality: params.gainMapQuality,
    gainMapScale: params.gainMapScale,
    paramsHash,
  };
}

const UNSAFE_EXPORT_FILENAME_CHARS = /[\u0000-\u001f\u007f/\\:*?"<>|]/g;
const IMAGE_EXTENSION = /\.(png|jpe?g|webp|gif|avif|heic|heif|tiff?|bmp)$/i;

/**
 * Export/download filename for an Ultra HDR JPEG (e.g. `photo.png` -> `photo_HDR.jpg`,
 * or `photo_HDR_watermark.jpg` when watermarked). Existing `_HDR` / `_watermark`
 * suffixes are normalized so they are never duplicated, and dots inside the stem
 * (e.g. `shot.01.png` or `v1.2`) are preserved.
 */
export function ultraHdrExportFileName(
  filename: string,
  options?: { watermarked?: boolean },
): string {
  let base = filename
    .trim()
    .replace(IMAGE_EXTENSION, '')
    .replace(UNSAFE_EXPORT_FILENAME_CHARS, '_')
    .trim();

  const watermarked = Boolean(options?.watermarked);
  base = watermarked
    ? base.replace(/(?:_hdr|_watermark)+$/i, '')
    : base.replace(/(?:_hdr)+$/i, '');

  const safeBase = base || 'image';
  return watermarked ? `${safeBase}_HDR_watermark.jpg` : `${safeBase}_HDR.jpg`;
}
