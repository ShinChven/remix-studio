import type { ModelConfig, ModelInputLimit, ModelInputLimits, ModelInputType, RunnerLora, RunnerModel } from '../../src/types';
import type { ModelManifest } from './protocol';

export const modelKeyOf = (model: { id: string; version: string }) => `${model.id}@${model.version}`;

/** A LoRA as one model has it. A task needs these, and a runner lists the ones it has. */
export const loraKeyOf = (modelKey: string, lora: { key: string }) => `${modelKey}#${lora.key}`;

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
    ...(manifest.task ? { task: manifest.task } : {}),
    ...(manifest.loras ? { loras: manifest.loras.items.map((lora) => lora.name) } : {}),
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
 * Every LoRA any of the runners has, unlike the options, which are cut down to
 * what all of them support: a job goes to a runner that has its LoRAs.
 */
function combineLoras(manifests: ModelManifest[]): ModelConfig['loras'] {
  const supported = manifests.flatMap((manifest) => manifest.loras ?? []);
  if (supported.length === 0) return undefined;
  const items = new Map<string, RunnerLora>();
  for (const { key, name, strength, trigger, partial } of supported.flatMap((loras) => loras.items)) {
    if (!items.has(key)) items.set(key, { key, name, strength, ...(trigger ? { trigger } : {}), ...(partial ? { partial } : {}) });
  }
  return {
    max: Math.min(...supported.map((loras) => loras.max)),
    items: [...items.values()].sort((a, b) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key)),
  };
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
    const loras = combineLoras(group);
    const resolutions = group.every((m) => m.options.resolutions) ? intersect(group.map((m) => m.options.resolutions!)) : undefined;
    const durations = group.every((m) => m.options.durations) ? intersect(group.map((m) => m.options.durations!)) : undefined;
    return {
      id: key,
      name: first.name,
      generatorId: 'RemixRunner',
      modelId: key,
      category: first.category,
      ...(first.task ? { task: first.task } : {}),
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
      ...(loras ? { loras } : {}),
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
