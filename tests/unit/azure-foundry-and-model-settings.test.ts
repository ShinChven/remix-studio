import { describe, expect, it } from 'vitest';
import {
  PROVIDER_MODELS_MAP,
  getProviderRecordModels,
  isProviderModelEnabled,
  parseProviderModelSettings,
} from '../../src/types';

describe('Provider model activation & settings', () => {
  it('enables all models by default on standard providers and supports manual disabling', () => {
    const allOpenAI = PROVIDER_MODELS_MAP.OpenAI;
    expect(getProviderRecordModels({ type: 'OpenAI' }).length).toBe(allOpenAI.length);

    const disabledId = allOpenAI[0].id;
    const filtered = getProviderRecordModels({
      type: 'OpenAI',
      modelSettings: { [disabledId]: { enabled: false } },
    });
    expect(filtered.length).toBe(allOpenAI.length - 1);
    expect(filtered.some((m) => m.id === disabledId)).toBe(false);
    expect(isProviderModelEnabled('OpenAI', disabledId, { [disabledId]: { enabled: false } })).toBe(false);
    expect(isProviderModelEnabled('OpenAI', allOpenAI[1].id, { [disabledId]: { enabled: false } })).toBe(true);
  });

  it('normalizes malformed modelSettings payloads safely', () => {
    expect(parseProviderModelSettings(null)).toEqual({});
    expect(parseProviderModelSettings([])).toEqual({});
    expect(
      parseProviderModelSettings({
        valid: { enabled: true, deploymentId: '  dep-1  ' },
        invalid: { enabled: 'yes' },
        emptyDep: { enabled: false, deploymentId: '   ' },
      }),
    ).toEqual({
      valid: { enabled: true, deploymentId: 'dep-1' },
      emptyDep: { enabled: false },
    });
  });
});
