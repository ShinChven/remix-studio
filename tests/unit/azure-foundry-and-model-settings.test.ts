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
import { createAssistantToolDefinitions } from '../../server/mcp/tool-definitions';
import { matchAzureFoundryDeployments } from '../../server/services/azure-foundry-deployments';
import { filterAdaptedOpenRouterModels, matchAdaptedOpenRouterModels } from '../../server/services/openrouter-catalog';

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

describe('Azure Foundry URL normalization', () => {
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
});

describe('MCP provider setup & search tools', () => {
  function makeMockTools(initialRecords: any[] = []) {
    const records = new Map<string, any>(initialRecords.map((r) => [r.id, { ...r }]));
    const toPublic = (r: any) => ({
      id: r.id,
      name: r.name,
      type: r.type,
      apiUrl: r.apiUrl ?? undefined,
      concurrency: r.concurrency ?? 1,
      hasKey: Boolean(r.apiKeyEncrypted),
      hasSecret: Boolean(r.apiSecretEncrypted),
      createdAt: Date.now(),
      models: getProviderRecordModels(r),
      customModels: Array.isArray(r.models) ? r.models : undefined,
      modelSettings: r.modelSettings ?? undefined,
    });
    const providerRepository = {
      listProviders: async () => Array.from(records.values()).map(toPublic),
      getProvider: async (_userId: string, id: string) => records.get(id) ?? null,
      getPublicProvider: async (_userId: string, id: string) => (records.has(id) ? toPublic(records.get(id)) : null),
      createProvider: async (_userId: string, data: any) => {
        records.set(data.id, {
          id: data.id,
          name: data.name,
          type: data.type,
          apiKeyEncrypted: data.apiKey ? `enc:${data.apiKey}` : null,
          apiSecretEncrypted: data.apiSecret ? `enc:${data.apiSecret}` : null,
          apiUrl: data.apiUrl ?? null,
          concurrency: data.concurrency ?? 1,
          models: data.customModels ?? null,
          modelSettings: data.modelSettings ?? null,
        });
      },
      updateProvider: async (_userId: string, id: string, updates: any) => {
        const rec = records.get(id);
        if (!rec) throw new Error('Provider not found');
        if (updates.name !== undefined) rec.name = updates.name;
        if (updates.apiUrl !== undefined) rec.apiUrl = updates.apiUrl;
        if (updates.concurrency !== undefined) rec.concurrency = updates.concurrency;
        if (updates.customModels !== undefined) rec.models = updates.customModels;
        if (updates.modelSettings !== undefined) rec.modelSettings = updates.modelSettings;
      },
    };
    const tools = createAssistantToolDefinitions({ providerRepository } as any);
    const byName = new Map(tools.map((t) => [t.name, t]));
    return { byName, records };
  }

  it('creates a keyless AzureFoundry provider with deployment IDs and searches it via search_available_models', async () => {
    const { byName } = makeMockTools();
    const createTool = byName.get('create_provider')!;
    expect(createTool.requiresConfirmation).toBe(true);

    const res = await createTool.handler('user-1', {
      name: 'Azure Prod',
      type: 'AzureFoundry',
      apiUrl: 'https://prod.services.ai.azure.com',
      concurrency: 3,
      modelSettings: {
        'azure-foundry-sora-2-video': { enabled: true, deploymentId: 'my-sora-deployment' },
      },
    });
    expect(res.isError).toBeFalsy();
    const created = JSON.parse(res.text);
    expect(created.hasKey).toBe(false);
    expect(created.enabledModelCount).toBe(1);
    expect(created.editUrl).toBe(`/provider/${created.providerId}/edit`);

    const searchTool = byName.get('search_available_models')!;
    const searchRes = await searchTool.handler('user-1', {
      query: 'azure sora',
      includeUnusable: false,
      limit: 25,
    });
    const searchJson = JSON.parse(searchRes.text);
    expect(searchJson.usableModels).toHaveLength(1);
    expect(searchJson.usableModels[0].modelId).toBe('my-sora-deployment');
    expect(searchJson.usableModels[0].docsUrl).toBe(
      'https://learn.microsoft.com/en-us/azure/foundry/foundry-models/concepts/models-sold-directly-by-azure#video-generation-models',
    );
  });

  it('blocks apiUrl changes on keyed providers while allowing modelSettings merge and keyless apiUrl edits', async () => {
    const { byName } = makeMockTools([
      {
        id: 'prov-keyed',
        name: 'Keyed Azure',
        type: 'AzureFoundry',
        apiKeyEncrypted: 'enc:secret',
        apiUrl: 'https://real.services.ai.azure.com',
        concurrency: 2,
        modelSettings: {
          'azure-foundry-sora-2-video': { enabled: true, deploymentId: 'sora-dep' },
        },
      },
      {
        id: 'prov-keyless',
        name: 'Keyless Azure',
        type: 'AzureFoundry',
        apiKeyEncrypted: null,
        apiUrl: 'https://old.services.ai.azure.com',
        concurrency: 1,
        modelSettings: {},
      },
    ]);
    const updateTool = byName.get('update_provider')!;
    expect(updateTool.requiresConfirmation).toBe(true);

    // Blocked: redirecting apiUrl on a provider with stored credentials
    const blocked = await updateTool.handler('user-1', {
      providerId: 'prov-keyed',
      apiUrl: 'https://evil.example.com',
      replaceModelSettings: false,
    });
    expect(blocked.isError).toBe(true);
    expect(blocked.text).toContain('already has stored credentials');

    // Allowed: merging modelSettings on a keyed provider keeps existing models intact
    const merged = await updateTool.handler('user-1', {
      providerId: 'prov-keyed',
      modelSettings: {
        'azure-foundry-mai-image-2-7': { enabled: true, deploymentId: 'mai-dep' },
      },
      replaceModelSettings: false,
    });
    expect(merged.isError).toBeFalsy();
    const mergedJson = JSON.parse(merged.text);
    expect(mergedJson.enabledModelCount).toBe(2);

    // Allowed: updating apiUrl on a keyless provider
    const keylessOk = await updateTool.handler('user-1', {
      providerId: 'prov-keyless',
      apiUrl: 'https://new.services.ai.azure.com',
      replaceModelSettings: false,
    });
    expect(keylessOk.isError).toBeFalsy();
    expect(JSON.parse(keylessOk.text).apiUrl).toBe('https://new.services.ai.azure.com/');
  });
});

describe('Azure Foundry deployment auto-matching', () => {
  it('matches by baseModel, version-dated model names, custom deployment IDs, and prefers longer variant matches', () => {
    const result = matchAzureFoundryDeployments([
      { deploymentId: 'corp-chat-prod', baseModel: 'gpt-6.2-sol' },
      { deploymentId: 'my-tts', baseModel: 'gpt-4o-mini-tts-2025-12-15' },
      { deploymentId: 'fast-mai-image-2-7-flash' },
      { deploymentId: 'mai-image-2.7' },
      { deploymentId: 'prod-sora-2' },
      { deploymentId: 'completely-custom-internal-model' },
    ]);

    expect(result.totalDiscovered).toBe(6);
    expect(result.unmatched).toEqual([{ deploymentId: 'completely-custom-internal-model' }]);

    const byConfig = new Map(result.matched.map((m) => [m.modelConfigId, m.deploymentId]));
    expect(byConfig.get('azure-foundry-gpt-6-2-sol-text')).toBe('corp-chat-prod');
    expect(byConfig.get('azure-foundry-gpt-4o-mini-tts-audio')).toBe('my-tts');
    expect(byConfig.get('azure-foundry-mai-image-2-7-flash')).toBe('fast-mai-image-2-7-flash');
    expect(byConfig.get('azure-foundry-mai-image-2-7')).toBe('mai-image-2.7');
    expect(byConfig.get('azure-foundry-sora-2-video')).toBe('prod-sora-2');
  });

  it('auto-matches all 9 real Azure Foundry deployments from rg-remix cleanly', () => {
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

describe('OpenRouter adapted catalog live matching & search', () => {
  it('auto-matches Remix Studio adapted models to OpenRouter live IDs and filters by multi-word query', () => {
    const matched = matchAdaptedOpenRouterModels([
      { id: 'anthropic/claude-sonnet-5-5', contextLength: 1000000, supportsTools: true, supportsVision: true },
      { id: 'anthropic/claude-sonnet-5-5:free', contextLength: 1000000, isFree: true },
      { id: 'deepseek/deepseek-r1-20250528', contextLength: 128000, supportsTools: true },
      { id: 'minimax/minimax-m3', contextLength: 1000000, supportsTools: true, supportsVision: true },
      { id: 'google/gemini-nano-banana-2.1', supportsImageOutput: true },
      { id: 'some-unadapted/random-model-999' },
    ]);

    const sonnet = matched.find((m) => m.modelConfigId === 'openrouter-claude-sonnet-5-5-text');
    expect(sonnet?.liveMatched).toBe(true);
    // Prefers canonical non-:free ID
    expect(sonnet?.modelId).toBe('anthropic/claude-sonnet-5-5');
    expect(sonnet?.supportsTools).toBe(true);

    const deepseek = matched.find((m) => m.modelConfigId === 'openrouter-deepseek-r1-text');
    expect(deepseek?.liveMatched).toBe(true);
    expect(deepseek?.modelId).toBe('deepseek/deepseek-r1-20250528');

    // Unadapted models are never injected
    expect(matched.some((m) => m.modelId === 'some-unadapted/random-model-999')).toBe(false);

    const filtered = filterAdaptedOpenRouterModels(matched, 'minimax m3');
    expect(filtered.map((m) => m.modelConfigId)).toEqual(['openrouter-minimax-m3-text']);
  });
});
