import type { ModelConfig, ModelInputLimit, ModelInputLimits, ModelInputType, RunnerModel } from '../../src/types';
import type { ModelManifest } from './protocol';

export const modelKeyOf = (model: { id: string; version: string }) => `${model.id}@${model.version}`;

export function splitModelKey(key: string): { model: string; version: string } | null {
  const at = key.lastIndexOf('@');
  return at > 0 && at < key.length - 1 ? { model: key.slice(0, at), version: key.slice(at + 1) } : null;
}

const INPUT_TYPES: ModelInputType[] = ['image', 'video', 'audio'];

/** What the Runners list shows about one model of one runner. */
export function describeModel(manifest: ModelManifest): RunnerModel {
  const { options, inputLimits } = manifest;
  return {
    key: modelKeyOf(manifest),
    name: manifest.name,
    aspectRatios: options.aspectRatios,
    qualities: options.qualities,
    resolutions: options.resolutions ?? [],
    inputs: Object.fromEntries(INPUT_TYPES.flatMap((type) => (inputLimits[type] ? [[type, inputLimits[type].maxFiles]] : []))),
  };
}

function intersect<T>(lists: T[][]): T[] {
  return lists[0].filter((value) => lists.every((list) => list.includes(value)));
}

function lowest(values: (number | undefined)[]): number | undefined {
  const known = values.filter((value) => value !== undefined);
  return known.length > 0 ? Math.min(...known) : undefined;
}

function combineLimit(limits: ModelInputLimit[]): ModelInputLimit | undefined {
  const roles = intersect(limits.map((limit) => limit.roles));
  if (roles.length === 0) return undefined;
  const minSeconds = limits.flatMap((limit) => limit.minSeconds ?? []);
  const maxSeconds = lowest(limits.map((limit) => limit.maxSeconds));
  const maxTotalSeconds = lowest(limits.map((limit) => limit.maxTotalSeconds));
  return {
    maxFiles: Math.min(...limits.map((limit) => limit.maxFiles)),
    roles,
    ...(minSeconds.length > 0 ? { minSeconds: Math.max(...minSeconds) } : {}),
    ...(maxSeconds !== undefined ? { maxSeconds } : {}),
    ...(maxTotalSeconds !== undefined ? { maxTotalSeconds } : {}),
  };
}

function combineInputLimits(manifests: ModelManifest[]): ModelInputLimits {
  const result: ModelInputLimits = { maxFiles: Math.min(...manifests.map((manifest) => manifest.inputLimits.maxFiles)) };
  for (const type of INPUT_TYPES) {
    const limits = manifests.flatMap((manifest) => manifest.inputLimits[type] ?? []);
    const combined = limits.length === manifests.length ? combineLimit(limits) : undefined;
    if (combined) result[type] = combined;
  }
  return result;
}

/**
 * The models a user's runners offer together. Runners that report different
 * options for one version narrow it to what all of them support, so any of them
 * can take any job.
 */
export function combineManifests(manifests: ModelManifest[]): ModelConfig[] {
  const byKey = new Map<string, ModelManifest[]>();
  for (const manifest of manifests) {
    const key = modelKeyOf(manifest);
    byKey.set(key, [...(byKey.get(key) ?? []), manifest]);
  }
  return Array.from(byKey, ([key, group]): ModelConfig => {
    const inputLimits = combineInputLimits(group);
    const [first] = group;
    const resolutions = group.every((m) => m.options.resolutions) ? intersect(group.map((m) => m.options.resolutions!)) : undefined;
    const durations = group.every((m) => m.options.durations) ? intersect(group.map((m) => m.options.durations!)) : undefined;
    return {
      id: key,
      name: first.name,
      generatorId: 'RemixRunner',
      modelId: key,
      category: first.category,
      options: {
        aspectRatios: intersect(group.map((m) => m.options.aspectRatios)),
        qualities: intersect(group.map((m) => m.options.qualities)),
        supportsReferenceImages: !!inputLimits.image && group.every((m) => m.options.supportsReferenceImages),
        ...(resolutions ? { resolutions } : {}),
        ...(durations ? { durations } : {}),
        ...(inputLimits.video ? { supportsReferenceVideo: true } : {}),
        ...(inputLimits.audio ? { supportsReferenceAudio: true } : {}),
      },
      inputLimits,
    };
  }).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/** Compares dotted version numbers; a version that is not one counts as the oldest. */
export function isOlderVersion(version: string, minimum: string): boolean {
  const parse = (value: string) => (/^\d+(\.\d+)*/.exec(value)?.[0] ?? '0').split('.').map(Number);
  const [a, b] = [parse(version), parse(minimum)];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    if (difference !== 0) return difference < 0;
  }
  return false;
}
