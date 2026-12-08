import { describe, expect, it } from 'vitest';
import {
  PROVIDER_MODELS_MAP,
  getAllProviderRecordModels,
  getProviderRecordModels,
  isManualModelActivationProvider,
  isProviderModelEnabled,
  parseProviderModelSettings,
} from '../../src/types';
import {
  azureFoundryAnthropicBaseUrl,
  azureFoundryBflUrl,
  azureFoundryMaiBaseUrl,
  azureFoundryOpenAIBaseUrl,
  normalizeAzureFoundryOrigin,
} from '../../server/utils/azure-foundry';
import { matchAzureFoundryDeployments } from '../../server/services/azure-foundry-deployments';

describe('Provider model activation & Azure Foundry deployment IDs', () => {
  it('treats AzureFoundry as manual activation and other providers as enabled by default', () => {
    expect(isManualModelActivationProvider('AzureFoundry')).toBe(true);
    expect(isManualModelActivationProvider('OpenAI')).toBe(false);
    expect(isManualModelActivationProvider('GoogleAI')).toBe(false);
  });

  it('returns zero enabled models by default for AzureFoundry', () => {
    const models = getProviderRecordModels({ type: 'AzureFoundry', models: null, modelSettings: null });
    expect(models).toEqual([]);
    expect(getAllProviderRecordModels({ type: 'AzureFoundry' }).length).toBeGreaterThan(0);
  });

  it('enables only explicitly activated AzureFoundry models and applies their deploymentId as modelId', () => {
    const models = getProviderRecordModels({
      type: 'AzureFoundry',
      modelSettings: {
        'azure-foundry-mai-image-2-7': { enabled: true, deploymentId: 'my-prod-mai-27' },
        'azure-foundry-claude-sonnet-5-5-text': { enabled: true, deploymentId: 'corp-claude-sonnet' },
        'azure-foundry-sora-2-video': { enabled: false, deploymentId: 'disabled-sora' },
      },
    });

    expect(models.map((m) => m.id)).toEqual([
      'azure-foundry-mai-image-2-7',
      'azure-foundry-claude-sonnet-5-5-text',
    ]);
    expect(models.find((m) => m.id === 'azure-foundry-mai-image-2-7')?.modelId).toBe('my-prod-mai-27');
    expect(models.find((m) => m.id === 'azure-foundry-mai-image-2-7')?.modelVariant).toBe('mai');
    expect(models.find((m) => m.id === 'azure-foundry-claude-sonnet-5-5-text')?.modelId).toBe('corp-claude-sonnet');
    expect(models.find((m) => m.id === 'azure-foundry-claude-sonnet-5-5-text')?.modelVariant).toBe('anthropic');
  });

  it('enables all models by default on non-AzureFoundry providers and supports manual disabling', () => {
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

describe('Azure Foundry URL normalization & deployment auto-matching', () => {
  it('strips accidental sub-paths and builds each Foundry API surface URL', () => {
    expect(normalizeAzureFoundryOrigin('https://demo.services.ai.azure.com/')).toBe('https://demo.services.ai.azure.com');
    expect(normalizeAzureFoundryOrigin('https://demo.services.ai.azure.com/openai/v1/')).toBe('https://demo.services.ai.azure.com');
    expect(normalizeAzureFoundryOrigin('https://demo.services.ai.azure.com/anthropic/v1/messages')).toBe('https://demo.services.ai.azure.com');
    expect(azureFoundryOpenAIBaseUrl('https://demo.services.ai.azure.com')).toBe('https://demo.services.ai.azure.com/openai/v1');
    expect(azureFoundryMaiBaseUrl('https://demo.services.ai.azure.com')).toBe('https://demo.services.ai.azure.com/mai/v1');
    expect(azureFoundryAnthropicBaseUrl('https://demo.services.ai.azure.com')).toBe('https://demo.services.ai.azure.com/anthropic');
    expect(azureFoundryBflUrl('https://demo.services.ai.azure.com', 'flux-2-pro')).toBe(
      'https://demo.services.ai.azure.com/providers/blackforestlabs/v1/flux-2-pro?api-version=preview',
    );
  });

  it('matches by baseModel, version-dated model names, custom deployment IDs, and all 9 rg-remix deployments', () => {
    const result = matchAzureFoundryDeployments([
      { deploymentId: 'gpt-6.1-sol', baseModel: 'gpt-6.1-sol' },
      { deploymentId: 'gpt-6-astra', baseModel: 'gpt-6-astra' },
      { deploymentId: 'gpt-6-luna', baseModel: 'gpt-6-luna' },
      { deploymentId: 'DeepSeek-V4-Pro', baseModel: 'DeepSeek-V4-Pro' },
      { deploymentId: 'DeepSeek-V4.1-Flash-1017', baseModel: 'DeepSeek-V4.1-Flash-1017' },
      { deploymentId: 'Kimi-K3.1-Pro', baseModel: 'Kimi-K3.1-Pro' },
      { deploymentId: 'Kimi-K2.7-Code', baseModel: 'Kimi-K2.7-Code' },
      { deploymentId: 'gpt-image-2.5-flare', baseModel: 'gpt-image-2.5-flare' },
      { deploymentId: 'gpt-image-2.5-sunburst', baseModel: 'gpt-image-2.5-sunburst' },
    ]);
    expect(result.matched).toHaveLength(9);
    expect(result.unmatched).toEqual([]);
  });
});
