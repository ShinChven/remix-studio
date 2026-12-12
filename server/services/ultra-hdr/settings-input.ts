import type { UltraHdrCustomPreset, UltraHdrLook, UltraHdrParams } from '../../../src/types';
import {
  isBuiltInUltraHdrPreset,
  matchUltraHdrPreset,
  normalizeUltraHdrEncoding,
  normalizeUltraHdrLook,
  ULTRA_HDR_PRESETS,
  ultraHdrEncodingOf,
  ultraHdrLookOf,
} from '../../../src/lib/ultra-hdr-params';

/** Settings a request asked to save that cannot be saved: the write is refused, nothing changes. */
export class UltraHdrSettingsError extends Error {
  readonly status = 400 as const;
}

const LOOK_KEYS = ['stops', 'knee', 'curve', 'sat'] as const;
const ENCODING_KEYS = ['gainMapQuality', 'gainMapScale'] as const;

export interface ParseUltraHdrSettingsOptions {
  customPresets: readonly UltraHdrCustomPreset[];
  /** What is saved now. Values the request leaves out keep these. */
  current: UltraHdrParams;
  /** The request must say every value itself: a preset (or all four look values), quality and size. */
  requireComplete?: boolean;
}

/**
 * Reads settings a request asks to save, strictly. Nothing is guessed: an empty or malformed
 * request, a value that is not a number, or a preset that does not exist is refused, so a bad
 * request can never quietly reset an image to defaults. Values left out keep their saved ones;
 * numbers out of range are clamped and quality and size snap to the nearest choice.
 */
export function parseUltraHdrSettings(input: unknown, options: ParseUltraHdrSettingsOptions): UltraHdrParams {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new UltraHdrSettingsError('Ultra HDR settings must be an object.');
  }
  const raw = input as Record<string, unknown>;

  for (const key of [...LOOK_KEYS, ...ENCODING_KEYS]) {
    const value = raw[key];
    if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) {
      throw new UltraHdrSettingsError(`${key} must be a number.`);
    }
  }

  let presetLook: UltraHdrLook | undefined;
  const preset = raw.preset;
  if (preset !== undefined && preset !== null && preset !== 'custom') {
    if (typeof preset !== 'string' || preset.length === 0) {
      throw new UltraHdrSettingsError('preset must be a preset id.');
    }
    presetLook = isBuiltInUltraHdrPreset(preset)
      ? ULTRA_HDR_PRESETS[preset]
      : options.customPresets.find((p) => p.id === preset);
    if (!presetLook) throw new UltraHdrSettingsError(`Unknown preset "${preset}".`);
  }

  const givenLook = LOOK_KEYS.filter((key) => raw[key] !== undefined);
  const givenEncoding = ENCODING_KEYS.filter((key) => raw[key] !== undefined);
  if (!presetLook && givenLook.length === 0 && givenEncoding.length === 0) {
    throw new UltraHdrSettingsError('No Ultra HDR settings given: pass a preset or at least one value.');
  }
  if (options.requireComplete) {
    if (!presetLook && givenLook.length < LOOK_KEYS.length) {
      throw new UltraHdrSettingsError('Pass a preset or all four look values (stops, knee, curve, sat).');
    }
    if (givenEncoding.length < ENCODING_KEYS.length) {
      throw new UltraHdrSettingsError('Pass both gainMapQuality and gainMapScale.');
    }
  }

  const look = normalizeUltraHdrLook(raw as Partial<UltraHdrLook>, presetLook ?? ultraHdrLookOf(options.current));
  const encoding = normalizeUltraHdrEncoding(raw, ultraHdrEncodingOf(options.current));
  return {
    preset: matchUltraHdrPreset(look, options.customPresets, typeof preset === 'string' ? preset : undefined),
    ...look,
    ...encoding,
  };
}
