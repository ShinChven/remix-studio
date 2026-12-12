import crypto from 'crypto';

export type UltraHdrPresetId =
  | 'cinema_natural'
  | 'cinema_dramatic'
  | 'cinema_portrait'
  | 'high_impact'
  | 'mono'
  | 'custom';

export interface UltraHdrParams {
  preset?: UltraHdrPresetId;
  stops: number;
  knee: number;
  curve: number;
  sat: number;
}

export interface UltraHdrGainMapMetadata {
  maxContentBoost: number;
  minContentBoost: number;
  hdrCapacityMax: number;
  channels: 1 | 3;
}

export {
  DEFAULT_ULTRA_HDR_PARAMS,
  ULTRA_HDR_PARAM_RANGES,
  ULTRA_HDR_PRESETS,
  normalizeUltraHdrParams,
} from '../../../src/lib/ultra-hdr-params';

export function hashUltraHdrParams(params: Pick<UltraHdrParams, 'stops' | 'knee' | 'curve' | 'sat'>): string {
  const canonical = `${params.stops.toFixed(2)}:${params.knee.toFixed(3)}:${params.curve.toFixed(2)}:${params.sat.toFixed(2)}`;
  return crypto.createHash('sha1').update(canonical).digest('hex').slice(0, 12);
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
    paramsHash,
  };
}
