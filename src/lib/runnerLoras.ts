import type { JobLora, ModelConfig, RunnerLoraBinding, WorkflowItem } from '../types';

/**
 * LoRAs on the user's own Remix Runners: what a `lora` workflow step holds and
 * how it is checked. A LoRA is known by its key, the SHA-256 of its file, so
 * the same file on two machines is the same LoRA.
 */
export const RUNNER_LORA_LIMITS = {
  strength: { min: -4, max: 4, step: 0.05 },
  /** LoRAs one step holds to choose between. */
  options: 50,
  nameLength: 200,
} as const;

const KEY = /^[0-9a-f]{64}$/;

const roundStrength = (value: number) => Math.round(value * 100) / 100;

export function clampLoraStrength(value: unknown): number {
  const { min, max } = RUNNER_LORA_LIMITS.strength;
  return typeof value === 'number' && Number.isFinite(value) ? roundStrength(Math.min(max, Math.max(min, value))) : 1;
}

/** The LoRAs in untrusted input, with anything that is not one left out. */
export function sanitizeLoras(input: unknown): JobLora[] {
  if (!Array.isArray(input)) return [];
  return input.slice(0, RUNNER_LORA_LIMITS.options).flatMap((entry): JobLora[] => {
    if (!entry || typeof entry !== 'object' || typeof entry.key !== 'string' || !KEY.test(entry.key)) return [];
    const name = typeof entry.name === 'string' ? entry.name.trim().slice(0, RUNNER_LORA_LIMITS.nameLength) : '';
    return [{ key: entry.key, name: name || entry.key.slice(0, 12), strength: clampLoraStrength(entry.strength) }];
  });
}

/** What a workflow step may keep in `runnerLora`: nothing, unless it is a LoRA step. */
export function sanitizeRunnerLora(input: unknown, type: string): RunnerLoraBinding | undefined {
  if (type !== 'lora') return undefined;
  return { options: sanitizeLoras((input as RunnerLoraBinding | undefined)?.options) };
}

export function loraLabel(lora: JobLora): string {
  return `${lora.name} (${lora.strength})`;
}

/** A LoRA step's `value`: empty while it has no LoRA, as any unfinished step's is. */
export function runnerLoraValue(options: JobLora[] | undefined): string {
  return (options ?? []).map(loraLabel).join(', ');
}

/** The LoRAs of several steps for one job. One picked twice applies once, at the later strength. */
export function combineLoras(loras: JobLora[]): JobLora[] {
  const byKey = new Map<string, JobLora>();
  for (const lora of loras) {
    byKey.delete(lora.key);
    byKey.set(lora.key, lora);
  }
  return [...byKey.values()];
}

/** Why a workflow's LoRA steps cannot run on a model. */
export type RunnerLoraProblem =
  | { code: 'lora_not_offered'; lora: string; model: string }
  | { code: 'lora_limit'; max: number; model: string };

/**
 * Checked before drafts are made: a job that quietly left a LoRA out would look
 * like a LoRA that does not work.
 */
export function runnerLoraProblem(workflow: WorkflowItem[], model: Pick<ModelConfig, 'name' | 'loras'> | undefined): RunnerLoraProblem | undefined {
  const steps = workflow.filter((item) => item.type === 'lora' && !item.disabled && item.runnerLora?.options.length);
  if (steps.length === 0) return undefined;
  const offered = new Set(model?.loras?.items.map((lora) => lora.key));
  const missing = steps.flatMap((item) => item.runnerLora!.options).find((lora) => !offered.has(lora.key));
  if (missing) return { code: 'lora_not_offered', lora: missing.name, model: model?.name ?? '' };
  // Nothing is missing, so the model is known and takes LoRAs.
  const { name, loras } = model!;
  return steps.length > loras!.max ? { code: 'lora_limit', max: loras!.max, model: name } : undefined;
}
