import { describe, expect, it } from 'vitest';
import { combineManifests } from '../../../server/runners/models';
import type { ModelManifest } from '../../../server/runners/protocol';
import { buildWorkflowChoices, choicesToCombination, countWorkflowCombinations } from '../../../src/lib/remixEngine';
import { clampLoraStrength, combineLoras, runnerLoraProblem, sanitizeLoras, sanitizeRunnerLora } from '../../../src/lib/runnerLoras';
import type { JobLora, WorkflowItem } from '../../../src/types';
import { VIDEO_MODEL } from '../../support/fake-runner';

const lora = (letter: string, strength = 1): JobLora => ({ key: letter.repeat(64), name: `LoRA ${letter}`, strength });
const step = (options: JobLora[], changes: Partial<WorkflowItem> = {}): WorkflowItem =>
  ({ id: crypto.randomUUID(), type: 'lora', value: '', order: 0, runnerLora: { options }, ...changes });
const model = (max: number, ...loras: JobLora[]) => ({ name: 'H3', loras: { max, items: loras } });

describe('LoRAs from outside', () => {
  it('keeps what is a LoRA, within the limits', () => {
    expect(sanitizeLoras([{ ...lora('a', 9), extra: 1 }, { ...lora('b'), name: ' ' }, { key: 'nope' }, null, 'x'])).toEqual([
      lora('a', 4), { key: 'b'.repeat(64), name: 'b'.repeat(12), strength: 1 },
    ]);
    expect(sanitizeLoras('x')).toEqual([]);
    expect([clampLoraStrength(-9), clampLoraStrength(0.1 + 0.2), clampLoraStrength(NaN), clampLoraStrength('1')]).toEqual([-4, 0.3, 1, 1]);
  });

  it('belongs to LoRA steps only', () => {
    expect(sanitizeRunnerLora({ options: [lora('a')] }, 'text')).toBeUndefined();
    expect(sanitizeRunnerLora(undefined, 'lora')).toEqual({ options: [] });
  });
});

describe('LoRA steps in a workflow', () => {
  it('makes one job for each LoRA in a step, and one for all of them across steps', () => {
    const workflow = [step([lora('a'), lora('b')]), step([lora('c', 0.5)]), step([]), step([lora('d')], { disabled: true })];
    const choices = buildWorkflowChoices(workflow, []);
    expect(choices.map((options) => options.length)).toEqual([2, 1]);
    expect(countWorkflowCombinations(workflow, () => 0)).toBe(2);
    expect(choicesToCombination([choices[0][1], choices[1][0]]).loras).toEqual([lora('b'), lora('c', 0.5)]);
  });

  it('applies a LoRA picked twice once, at the later strength', () => {
    expect(combineLoras([lora('a', 1), lora('b'), lora('a', 0.4)])).toEqual([lora('b'), lora('a', 0.4)]);
  });

  it('says why its LoRAs cannot run on a model', () => {
    const workflow = [step([lora('a')]), step([lora('b')])];
    expect(runnerLoraProblem(workflow, model(2, lora('a'), lora('b')))).toBeUndefined();
    expect(runnerLoraProblem(workflow, model(1, lora('a'), lora('b')))).toEqual({ code: 'lora_limit', max: 1, model: 'H3' });
    expect(runnerLoraProblem(workflow, model(2, lora('a')))).toEqual({ code: 'lora_not_offered', lora: 'LoRA b', model: 'H3' });
    expect(runnerLoraProblem(workflow, { name: 'Flash' })).toMatchObject({ code: 'lora_not_offered' });
    expect(runnerLoraProblem(workflow, undefined)).toMatchObject({ code: 'lora_not_offered' });
    expect(runnerLoraProblem([step([]), step([lora('z')], { disabled: true })], { name: 'Flash' })).toBeUndefined();
  });
});

describe('the LoRAs of several runners', () => {
  const withLoras = (max: number, ...loras: JobLora[]): ModelManifest =>
    ({ ...VIDEO_MODEL, loras: { max, items: loras.map((item) => ({ ...item, partial: false })) } });

  it('are all offered, also next to a runner that has none', () => {
    const [combined] = combineManifests([withLoras(4, lora('b')), VIDEO_MODEL, withLoras(2, lora('a'), lora('b', 0.5))]);
    expect(combined.loras).toEqual({ max: 2, items: [lora('a'), lora('b')] });
  });

  it('are absent for a model that takes none', () => {
    expect(combineManifests([VIDEO_MODEL])[0]).not.toHaveProperty('loras');
    expect(combineManifests([withLoras(4)])[0].loras).toEqual({ max: 4, items: [] });
  });
});
