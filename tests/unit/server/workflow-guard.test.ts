import { describe, expect, it } from 'vitest';
import {
  checkWorkflowSave,
  readWorkflowInput,
  WorkflowConflictError,
  WorkflowInputError,
  WorkflowWipeError,
  workflowHash,
} from '../../../server/db/workflow-guard';

const row = (id: string, order: number, value = `step ${id}`) => ({
  id, type: 'text', value, order, thumbnailUrl: null, optimizedUrl: null,
  selectedTags: null, tagMatchMode: null, disabled: false, comfyTarget: null, civitai: null, runnerLora: null as unknown,
});

describe('workflow version', () => {
  it('is the same for the same steps in any row order', () => {
    expect(workflowHash([row('a', 0), row('b', 1)])).toBe(workflowHash([row('b', 1), row('a', 0)]));
  });

  it('changes when any step changes, moves or goes', () => {
    const base = workflowHash([row('a', 0), row('b', 1)]);
    expect(workflowHash([row('a', 0), row('b', 1, 'edited')])).not.toBe(base);
    expect(workflowHash([row('a', 1), row('b', 0)])).not.toBe(base);
    expect(workflowHash([row('a', 0)])).not.toBe(base);
    expect(workflowHash([{ ...row('a', 0), disabled: true }, row('b', 1)])).not.toBe(base);
  });
});

describe('a LoRA step', () => {
  const lora = { key: 'a'.repeat(64), name: 'Neon', strength: 0.8 };
  const step = (options: unknown) => ({ id: 'l', type: 'lora', value: '', order: 0, runnerLora: { options } });

  it('is part of the workflow version', () => {
    const at = (strength: number) => workflowHash([{ ...row('a', 0), type: 'lora', runnerLora: { options: [{ ...lora, strength }] } }]);
    expect(at(1)).not.toBe(at(0.8));
  });

  it('is accepted empty and with LoRAs, and refused when it holds anything else', () => {
    expect(readWorkflowInput([step([])])).toHaveLength(1);
    expect(readWorkflowInput([step([lora])])).toHaveLength(1);
    for (const bad of ['x', [{ ...lora, key: '../file' }], [null], Array(51).fill(lora)]) {
      expect(() => readWorkflowInput([step(bad)])).toThrow(WorkflowInputError);
    }
  });
});

describe('checking a workflow save', () => {
  const stored = [row('a', 0), row('b', 1)];
  const version = workflowHash(stored);

  it('refuses a save made from an older workflow', () => {
    expect(() => checkWorkflowSave(stored, [{}], { ifWorkflowHash: 'older' })).toThrow(WorkflowConflictError);
    try {
      checkWorkflowSave(stored, [{}], { ifWorkflowHash: 'older' });
    } catch (e) {
      expect((e as WorkflowConflictError).currentHash).toBe(version);
    }
  });

  it('accepts a save made from the stored workflow', () => {
    expect(() => checkWorkflowSave(stored, [{}], { ifWorkflowHash: version })).not.toThrow();
  });

  it('refuses to empty a workflow that has steps from a writer that cannot show it saw them', () => {
    expect(() => checkWorkflowSave(stored, [], {})).toThrow(WorkflowWipeError);
  });

  it('empties it when the writer saw the steps or means it', () => {
    expect(() => checkWorkflowSave(stored, [], { ifWorkflowHash: version })).not.toThrow();
    expect(() => checkWorkflowSave(stored, [], { allowEmpty: true })).not.toThrow();
    expect(() => checkWorkflowSave([], [], {})).not.toThrow();
  });

  it('still refuses an older version that would empty it, even when emptying is allowed', () => {
    expect(() => checkWorkflowSave(stored, [], { ifWorkflowHash: 'older', allowEmpty: true })).toThrow(WorkflowConflictError);
  });
});

describe('reading a workflow from a request', () => {
  it('takes well-formed steps', () => {
    const steps = [
      { id: 'a', type: 'text', value: 'a cat', order: 0 },
      { type: 'library', value: 'lib-1', selectedTags: ['red'], disabled: true },
      { type: 'image', value: null, thumbnailUrl: 'k/t.jpg' },
    ];
    expect(readWorkflowInput(steps)).toBe(steps);
    expect(readWorkflowInput([])).toEqual([]);
  });

  it('refuses anything malformed as a whole', () => {
    for (const bad of [
      null, 'steps', {}, [null], [[]], [{ value: 'no type' }], [{ type: 'banana' }],
      [{ type: 'text', value: 42 }], [{ type: 'text', id: 7 }], [{ type: 'text', order: 1.5 }],
      [{ type: 'text', disabled: 'yes' }], [{ type: 'library', selectedTags: 'red' }],
      [{ type: 'text', value: 'ok' }, { type: 'text', value: {} }],
    ]) {
      expect(() => readWorkflowInput(bad)).toThrow(WorkflowInputError);
    }
  });

  it('names the step at fault', () => {
    expect(() => readWorkflowInput([{ type: 'text' }, { type: 'nope' }])).toThrow(/workflow\[1\]\.type/);
  });
});
