import crypto from 'crypto';
import { RUNNER_LORA_LIMITS, sanitizeLoras } from '../../src/lib/runnerLoras';
import type { WorkflowItem } from '../../src/types';

/**
 * A workflow save made from a workflow that has changed since: nothing was saved, so newer
 * steps added or edited elsewhere (another tab, the assistant) are kept.
 */
export class WorkflowConflictError extends Error {
  constructor(readonly currentHash: string) {
    super('The workflow was changed elsewhere since it was loaded. Reload it and make the change again.');
  }
}

/** A save that would empty a workflow that has steps, from a writer that cannot show it saw them. */
export class WorkflowWipeError extends Error {
  constructor() {
    super('This save would remove every step of the workflow. Reload the workflow, or say clearWorkflow: true to empty it on purpose.');
  }
}

/** A workflow in a save that cannot be stored as sent. */
export class WorkflowInputError extends Error {}

export interface SaveWorkflowOptions {
  /** The version the save starts from (`workflowHash`); refused when the stored workflow differs. */
  ifWorkflowHash?: string;
  /** The writer means to empty the workflow. */
  allowEmpty?: boolean;
}

interface StoredWorkflowRow {
  id: string;
  type: string;
  value: string | null;
  order: number;
  thumbnailUrl: string | null;
  optimizedUrl: string | null;
  selectedTags: unknown;
  tagMatchMode: string | null;
  disabled: boolean;
  comfyTarget: unknown;
  civitai: unknown;
  runnerLora: unknown;
}

/** The version of a workflow as stored: it changes whenever any step changes, from any writer. */
export function workflowHash(rows: readonly StoredWorkflowRow[]): string {
  const canonical = [...rows]
    .sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((r) => [r.id, r.type, r.value, r.order, r.thumbnailUrl, r.optimizedUrl, r.selectedTags ?? null, r.tagMatchMode, r.disabled, r.comfyTarget ?? null, r.civitai ?? null,
      // Only on the steps that have it, so other workflows keep the version open pages hold.
      ...(r.runnerLora ? [r.runnerLora] : [])]);
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex').slice(0, 16);
}

/** Refuses the save when it starts from an older workflow, or would empty one it cannot show it saw. */
export function checkWorkflowSave(currentRows: readonly StoredWorkflowRow[], next: readonly unknown[], options: SaveWorkflowOptions): void {
  const current = workflowHash(currentRows);
  if (options.ifWorkflowHash !== undefined && options.ifWorkflowHash !== current) {
    throw new WorkflowConflictError(current);
  }
  if (next.length === 0 && currentRows.length > 0 && !options.allowEmpty && options.ifWorkflowHash === undefined) {
    throw new WorkflowWipeError();
  }
}

const WORKFLOW_ITEM_TYPES = new Set(['text', 'library', 'image', 'video', 'audio', 'model', 'lora']);
const MAX_WORKFLOW_ITEMS = 2000;

const optionalString = (v: unknown) => v === undefined || v === null || typeof v === 'string';

/**
 * Checks a workflow a request asks to store. Anything malformed is refused as a whole rather than
 * stored in part or dropped, since dropping a step is losing it.
 */
export function readWorkflowInput(input: unknown): WorkflowItem[] {
  if (!Array.isArray(input)) throw new WorkflowInputError('workflow must be an array of steps.');
  if (input.length > MAX_WORKFLOW_ITEMS) throw new WorkflowInputError(`A workflow holds at most ${MAX_WORKFLOW_ITEMS} steps.`);
  input.forEach((item, index) => {
    const at = `workflow[${index}]`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new WorkflowInputError(`${at} must be an object.`);
    const step = item as Record<string, unknown>;
    if (typeof step.type !== 'string' || !WORKFLOW_ITEM_TYPES.has(step.type)) {
      throw new WorkflowInputError(`${at}.type must be one of ${[...WORKFLOW_ITEM_TYPES].join(', ')}.`);
    }
    if (!optionalString(step.id)) throw new WorkflowInputError(`${at}.id must be a string.`);
    if (!optionalString(step.value)) throw new WorkflowInputError(`${at}.value must be a string.`);
    if (!optionalString(step.thumbnailUrl)) throw new WorkflowInputError(`${at}.thumbnailUrl must be a string.`);
    if (!optionalString(step.optimizedUrl)) throw new WorkflowInputError(`${at}.optimizedUrl must be a string.`);
    if (step.order !== undefined && step.order !== null && !(typeof step.order === 'number' && Number.isInteger(step.order))) {
      throw new WorkflowInputError(`${at}.order must be a whole number.`);
    }
    if (step.disabled !== undefined && step.disabled !== null && typeof step.disabled !== 'boolean') {
      throw new WorkflowInputError(`${at}.disabled must be true or false.`);
    }
    if (step.selectedTags !== undefined && step.selectedTags !== null
      && !(Array.isArray(step.selectedTags) && step.selectedTags.every((t) => typeof t === 'string'))) {
      throw new WorkflowInputError(`${at}.selectedTags must be a list of tags.`);
    }
    if (step.type === 'lora') {
      const options = (step.runnerLora as { options?: unknown } | null | undefined)?.options ?? [];
      if (!Array.isArray(options) || options.length > RUNNER_LORA_LIMITS.options || sanitizeLoras(options).length !== options.length) {
        throw new WorkflowInputError(`${at}.runnerLora.options must be a list of at most ${RUNNER_LORA_LIMITS.options} LoRAs, each with a key, a name and a strength.`);
      }
    }
  });
  return input as WorkflowItem[];
}
