import type { UltraHdrParams, UltraHdrPresetId } from '../types';

export type UltraHdrBuiltInPresetId = Exclude<UltraHdrPresetId, 'custom'>;
export type UltraHdrParamKey = 'stops' | 'knee' | 'curve' | 'sat';

/** Built-in looks, in the order the UI lists them. Shared by the server and the browser. */
export const ULTRA_HDR_PRESETS: Record<UltraHdrBuiltInPresetId, Omit<UltraHdrParams, 'preset'>> = {
  cinema_natural: { stops: 2.5, knee: 0.55, curve: 1.2, sat: 0.25 },
  cinema_dramatic: { stops: 3.0, knee: 0.55, curve: 1.2, sat: 0.25 },
  cinema_portrait: { stops: 3.0, knee: 0.62, curve: 1.2, sat: 0.25 },
  high_impact: { stops: 3.5, knee: 0.55, curve: 1.2, sat: 0.25 },
  mono: { stops: 3.0, knee: 0.55, curve: 1.2, sat: 0.0 },
};

export const ULTRA_HDR_PRESET_IDS = Object.keys(ULTRA_HDR_PRESETS) as UltraHdrBuiltInPresetId[];

/** Allowed range, slider step and stored precision of each parameter. */
export const ULTRA_HDR_PARAM_RANGES: Record<UltraHdrParamKey, { min: number; max: number; step: number; decimals: number }> = {
  stops: { min: 1.5, max: 4.0, step: 0.1, decimals: 2 },
  knee: { min: 0.35, max: 0.75, step: 0.01, decimals: 3 },
  curve: { min: 0.8, max: 2.0, step: 0.1, decimals: 2 },
  sat: { min: 0.0, max: 0.6, step: 0.05, decimals: 2 },
};

export const DEFAULT_ULTRA_HDR_PARAMS: UltraHdrParams = {
  preset: 'cinema_natural',
  ...ULTRA_HDR_PRESETS.cinema_natural,
};

export function ultraHdrPresetParams(id: UltraHdrBuiltInPresetId): UltraHdrParams {
  return { preset: id, ...ULTRA_HDR_PRESETS[id] };
}

function isBuiltInPreset(id: unknown): id is UltraHdrBuiltInPresetId {
  return typeof id === 'string' && Object.prototype.hasOwnProperty.call(ULTRA_HDR_PRESETS, id);
}

function clampRound(key: UltraHdrParamKey, value: unknown, fallback: number): number {
  const { min, max, decimals } = ULTRA_HDR_PARAM_RANGES[key];
  const n = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  const f = 10 ** decimals;
  return Math.round(Math.min(max, Math.max(min, n)) * f) / f;
}

/** The preset whose values these are, or `custom`. */
export function matchUltraHdrPreset(params: Omit<UltraHdrParams, 'preset'>): UltraHdrPresetId {
  for (const id of ULTRA_HDR_PRESET_IDS) {
    const p = ULTRA_HDR_PRESETS[id];
    if (p.stops === params.stops && p.knee === params.knee && p.curve === params.curve && p.sat === params.sat) return id;
  }
  return 'custom';
}

/**
 * Clamps and rounds every value to its range. A preset id alone selects that preset; values
 * left out fall back to the named preset, or to the default one.
 */
export function normalizeUltraHdrParams(input?: Partial<UltraHdrParams> | null): UltraHdrParams {
  const presetId = isBuiltInPreset(input?.preset) ? input.preset : undefined;
  const base = presetId ? ULTRA_HDR_PRESETS[presetId] : DEFAULT_ULTRA_HDR_PARAMS;
  const values = {
    stops: clampRound('stops', input?.stops, base.stops),
    knee: clampRound('knee', input?.knee, base.knee),
    curve: clampRound('curve', input?.curve, base.curve),
    sat: clampRound('sat', input?.sat, base.sat),
  };
  return { preset: matchUltraHdrPreset(values), ...values };
}

export function sameUltraHdrValues(a: Omit<UltraHdrParams, 'preset'>, b: Omit<UltraHdrParams, 'preset'>): boolean {
  return a.stops === b.stops && a.knee === b.knee && a.curve === b.curve && a.sat === b.sat;
}
