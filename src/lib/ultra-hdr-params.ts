import type {
  UltraHdrBuiltInPresetId,
  UltraHdrCustomPreset,
  UltraHdrEncoding,
  UltraHdrLook,
  UltraHdrParams,
} from '../types';

export type { UltraHdrBuiltInPresetId } from '../types';
export type UltraHdrParamKey = keyof UltraHdrLook;

/** Built-in looks, in the order the UI lists them. Shared by the server and the browser. */
export const ULTRA_HDR_PRESETS: Record<UltraHdrBuiltInPresetId, UltraHdrLook> = {
  soft_hdr: { stops: 1.5, knee: 0.66, curve: 1.2, sat: 0.6 },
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

/** JPEG quality the gain map can be stored at, best first. */
export const ULTRA_HDR_GAIN_MAP_QUALITIES = [100, 98, 95, 90] as const;
/** How many times smaller than the image (per side) the gain map can be stored, full size first. */
export const ULTRA_HDR_GAIN_MAP_SCALES = [1, 2, 4] as const;

/** Best quality: a full-size gain map at JPEG quality 100. */
export const DEFAULT_ULTRA_HDR_ENCODING: UltraHdrEncoding = { gainMapQuality: 100, gainMapScale: 1 };

const DEFAULT_PRESET_ID = 'soft_hdr' satisfies UltraHdrBuiltInPresetId;

export const DEFAULT_ULTRA_HDR_PARAMS: UltraHdrParams = {
  preset: DEFAULT_PRESET_ID,
  ...ULTRA_HDR_PRESETS[DEFAULT_PRESET_ID],
  ...DEFAULT_ULTRA_HDR_ENCODING,
};

/** Longest name a preset of the user's own can have, and how many one user can keep. */
export const ULTRA_HDR_PRESET_NAME_MAX = 60;
export const ULTRA_HDR_CUSTOM_PRESET_LIMIT = 50;

export function isBuiltInUltraHdrPreset(id: unknown): id is UltraHdrBuiltInPresetId {
  return typeof id === 'string' && Object.prototype.hasOwnProperty.call(ULTRA_HDR_PRESETS, id);
}

/** A built-in look, at the default (best) gain map quality and size. */
export function ultraHdrPresetParams(id: UltraHdrBuiltInPresetId): UltraHdrParams {
  return { preset: id, ...ULTRA_HDR_PRESETS[id], ...DEFAULT_ULTRA_HDR_ENCODING };
}

export function ultraHdrLookOf(values: UltraHdrLook): UltraHdrLook {
  return { stops: values.stops, knee: values.knee, curve: values.curve, sat: values.sat };
}

export function ultraHdrEncodingOf(values: UltraHdrEncoding): UltraHdrEncoding {
  return { gainMapQuality: values.gainMapQuality, gainMapScale: values.gainMapScale };
}

function clampRound(key: UltraHdrParamKey, value: unknown, fallback: number): number {
  const { min, max, decimals } = ULTRA_HDR_PARAM_RANGES[key];
  const n = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  const f = 10 ** decimals;
  return Math.round(Math.min(max, Math.max(min, n)) * f) / f;
}

/** The allowed choice nearest to `value`, or `fallback` when there is no number. */
function nearestChoice(choices: readonly number[], value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return choices.reduce((best, c) => (Math.abs(c - value) < Math.abs(best - value) ? c : best), choices[0]);
}

/** Clamps a look to the allowed ranges; values left out come from `base`. */
export function normalizeUltraHdrLook(input: Partial<UltraHdrLook> | null | undefined, base: UltraHdrLook = ULTRA_HDR_PRESETS[DEFAULT_PRESET_ID]): UltraHdrLook {
  return {
    stops: clampRound('stops', input?.stops, base.stops),
    knee: clampRound('knee', input?.knee, base.knee),
    curve: clampRound('curve', input?.curve, base.curve),
    sat: clampRound('sat', input?.sat, base.sat),
  };
}

/** Snaps quality and scale to the allowed choices; values left out come from `base`. */
export function normalizeUltraHdrEncoding(input: Partial<UltraHdrEncoding> | null | undefined, base: UltraHdrEncoding = DEFAULT_ULTRA_HDR_ENCODING): UltraHdrEncoding {
  return {
    gainMapQuality: nearestChoice(ULTRA_HDR_GAIN_MAP_QUALITIES, input?.gainMapQuality, base.gainMapQuality),
    gainMapScale: nearestChoice(ULTRA_HDR_GAIN_MAP_SCALES, input?.gainMapScale, base.gainMapScale),
  };
}

export function sameUltraHdrLook(a: UltraHdrLook, b: UltraHdrLook): boolean {
  return a.stops === b.stops && a.knee === b.knee && a.curve === b.curve && a.sat === b.sat;
}

/**
 * The preset whose look these values are, or `custom`. Built-in presets are checked first, then
 * the user's own; `preferred` wins when it matches, so two presets with one look keep the one chosen.
 * Gain map quality and size are not part of a preset.
 */
export function matchUltraHdrPreset(
  look: UltraHdrLook,
  customPresets: readonly UltraHdrCustomPreset[] = [],
  preferred?: string,
): string {
  if (preferred) {
    const p = isBuiltInUltraHdrPreset(preferred) ? ULTRA_HDR_PRESETS[preferred] : customPresets.find((c) => c.id === preferred);
    if (p && sameUltraHdrLook(p, look)) return preferred;
  }
  for (const id of ULTRA_HDR_PRESET_IDS) {
    if (sameUltraHdrLook(ULTRA_HDR_PRESETS[id], look)) return id;
  }
  return customPresets.find((c) => sameUltraHdrLook(c, look))?.id ?? 'custom';
}

export interface NormalizeUltraHdrOptions {
  /** The user's own presets, so their ids resolve and their looks are recognised. */
  customPresets?: readonly UltraHdrCustomPreset[];
  /** Gain map quality and size to keep when the input leaves them out. Defaults to the best. */
  encoding?: UltraHdrEncoding;
}

/**
 * Clamps and rounds every value to its range. A preset id alone selects that preset (built-in, or
 * one of `customPresets`); look values left out fall back to the named preset, or to the default
 * one. Gain map quality and size left out fall back to `encoding`, or to the best.
 */
export function normalizeUltraHdrParams(
  input?: Partial<UltraHdrParams> | null,
  options: NormalizeUltraHdrOptions = {},
): UltraHdrParams {
  const customPresets = options.customPresets ?? [];
  const requested = input?.preset;
  const base: UltraHdrLook = isBuiltInUltraHdrPreset(requested)
    ? ULTRA_HDR_PRESETS[requested]
    : customPresets.find((c) => c.id === requested) ?? ULTRA_HDR_PRESETS[DEFAULT_PRESET_ID];
  const look = normalizeUltraHdrLook(input, base);
  const encoding = normalizeUltraHdrEncoding(input, options.encoding);
  return { preset: matchUltraHdrPreset(look, customPresets, requested), ...look, ...encoding };
}

/** Same look and the same gain map quality and size. */
export function sameUltraHdrValues(a: UltraHdrParams, b: UltraHdrParams): boolean {
  return sameUltraHdrLook(a, b) && a.gainMapQuality === b.gainMapQuality && a.gainMapScale === b.gainMapScale;
}
