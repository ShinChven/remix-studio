import { Hono } from 'hono';
import { authMiddleware, JwtPayload } from '../auth/auth';
import { ProviderRepository } from '../db/provider-repository';
import type { ProviderType, CustomModelAlias, ProviderModelSettings } from '../../src/types';
import { PROVIDER_MODELS_MAP, getProviderRecordModels, isDeploymentIdRequiredProvider, parseProviderModelSettings, resolveCustomModels } from '../../src/types';
import crypto from 'crypto';
import { assertSafeProviderApiUrl } from '../utils/url-safety';
import { listProviderModels } from '../services/provider-model-lister';
import { fetchAzureFoundryDeployments, matchAzureFoundryDeployments } from '../services/azure-foundry-deployments';
import { fetchOpenRouterLiveModels, filterAdaptedOpenRouterModels, matchAdaptedOpenRouterModels } from '../services/openrouter-catalog';
import { listPrebuiltVoices, type LivePrebuiltVoice } from '../utils/gemini-live';

/** Prebuilt voice catalogs change rarely; one fetch per provider an hour. */
const VOICE_CACHE_MS = 60 * 60_000;
const voiceCache = new Map<string, { at: number; voices: Promise<LivePrebuiltVoice[]> }>();

const VALID_TYPES: ProviderType[] = ['GoogleAI', 'VertexAI', 'RunningHub', 'KlingAI', 'OpenAI', 'Grok', 'Claude', 'BytePlus', 'Replicate', 'BlackForestLabs', 'Alibabacloud', 'Kimi', 'MiniMax', 'Civitai', 'APIMart', 'AzureFoundry', 'OpenRouter'];
type Variables = { user: JwtPayload };

function parseCustomModels(raw: unknown, providerType: ProviderType): CustomModelAlias[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const baseModelIds = new Set((PROVIDER_MODELS_MAP[providerType] || []).map((m) => m.id));
  return raw
    .filter(
      (item: any) =>
        typeof item?.customName === 'string' &&
        item.customName.trim() &&
        typeof item?.customModelId === 'string' &&
        item.customModelId.trim() &&
        typeof item?.baseModelId === 'string' &&
        baseModelIds.has(item.baseModelId)
    )
    .map((item: any) => ({
      customName: item.customName.trim(),
      customModelId: item.customModelId.trim(),
      baseModelId: item.baseModelId,
    }));
}

function validateModelSettings(
  raw: unknown,
  providerType: ProviderType,
  customModels?: CustomModelAlias[]
): { settings?: ProviderModelSettings; error?: string } {
  if (raw === undefined) return {};
  if (raw === null) return { settings: {} };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'modelSettings must be an object' };
  }
  const parsed = parseProviderModelSettings(raw);
  const validIds = new Set<string>([
    ...(PROVIDER_MODELS_MAP[providerType] || []).map((m) => m.id),
    ...resolveCustomModels(providerType, customModels || []).map((m) => m.id),
  ]);
  const requiresDeploymentId = isDeploymentIdRequiredProvider(providerType);
  const sanitized: ProviderModelSettings = {};
  for (const [modelId, override] of Object.entries(parsed)) {
    if (!validIds.has(modelId)) continue;
    if (requiresDeploymentId && override.enabled && !override.deploymentId?.trim()) {
      return { error: `deploymentId is required when enabling model '${modelId}' on ${providerType}` };
    }
    sanitized[modelId] = override;
  }
  return { settings: sanitized };
}

export function createProviderRouter(repo: ProviderRepository) {
  const router = new Hono<{ Variables: Variables }>();

  function normalizeConcurrency(value: unknown, fallback: number) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    return Math.max(1, Math.floor(value));
  }

  // List all providers for the current user (no raw API keys)
  router.get('/api/providers', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const providers = await repo.listProviders(user.userId);
      return c.json(providers);
    } catch (e) {
      console.error('[GET /api/providers]', e);
      return c.json({ error: 'Failed to list providers' }, 500);
    }
  });

  // Get one provider for the current user (no raw API keys)
  router.get('/api/providers/:id', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const providerId = c.req.param('id');
      const provider = await repo.getPublicProvider(user.userId, providerId);
      if (!provider) return c.json({ error: 'Provider not found' }, 404);
      return c.json(provider);
    } catch (e) {
      console.error('[GET /api/providers/:id]', e);
      return c.json({ error: 'Failed to get provider' }, 500);
    }
  });

  // Create a new provider
  router.post('/api/providers', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const body = await c.req.json();

      const name = typeof body?.name === 'string' ? body.name.trim() : '';
      const type = body?.type as ProviderType;
      const apiKey = typeof body?.apiKey === 'string' ? body.apiKey.trim() : '';
      const apiSecret = typeof body?.apiSecret === 'string' ? body.apiSecret.trim() : '';
      const apiUrl = typeof body?.apiUrl === 'string' ? body.apiUrl.trim() || undefined : undefined;
      const concurrency = normalizeConcurrency(body?.concurrency, 1);

      if (!name) return c.json({ error: 'name is required' }, 400);
      if (!VALID_TYPES.includes(type)) return c.json({ error: `type must be one of: ${VALID_TYPES.join(', ')}` }, 400);
      if (type === 'AzureFoundry' && !apiUrl) return c.json({ error: 'apiUrl is required for AzureFoundry' }, 400);

      const customModels = parseCustomModels(body?.customModels, type);
      const { settings: modelSettings, error: settingsError } = validateModelSettings(body?.modelSettings, type, customModels);
      if (settingsError) return c.json({ error: settingsError }, 400);

      const id = crypto.randomUUID();
      await repo.createProvider(user.userId, {
        id,
        name,
        type,
        apiKey: apiKey || undefined,
        apiSecret: apiSecret || undefined,
        apiUrl: assertSafeProviderApiUrl(type, apiUrl),
        concurrency,
        customModels,
        modelSettings,
      });
      return c.json({ id }, 201);
    } catch (e: any) {
      if (typeof e?.message === 'string' && e.message.startsWith('Provider API URL')) {
        return c.json({ error: e.message }, 400);
      }
      console.error('[POST /api/providers]', e);
      return c.json({ error: e?.message || 'Failed to create provider' }, 500);
    }
  });

  // Update a provider (apiKey is optional — omit to keep existing)
  router.put('/api/providers/:id', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const providerId = c.req.param('id');
      const body = await c.req.json();

      const updates: {
        name?: string;
        type?: ProviderType;
        apiKey?: string;
        apiSecret?: string;
        apiUrl?: string | null;
        concurrency?: number;
        customModels?: CustomModelAlias[];
        modelSettings?: ProviderModelSettings;
      } = {};

      if (typeof body?.name === 'string') updates.name = body.name.trim();
      if (body?.type !== undefined) {
        if (!VALID_TYPES.includes(body.type) && body.type !== 'RemixRunner') return c.json({ error: `type must be one of: ${VALID_TYPES.join(', ')}` }, 400);
        updates.type = body.type;
      }
      if (typeof body?.apiKey === 'string' && body.apiKey.trim()) {
        updates.apiKey = body.apiKey.trim();
      }
      if (typeof body?.apiSecret === 'string' && body.apiSecret.trim()) {
        updates.apiSecret = body.apiSecret.trim();
      }
      // null = clear; string = update; undefined = leave unchanged
      if (body?.apiUrl === null) {
        updates.apiUrl = null;
      } else if (typeof body?.apiUrl === 'string') {
        updates.apiUrl = body.apiUrl.trim() || null;
      }

      if (body?.concurrency !== undefined) {
        updates.concurrency = normalizeConcurrency(body.concurrency, 1);
      }

      const currentProvider = await repo.getProvider(user.userId, providerId);
      const effectiveType = (updates.type ?? body?.type ?? currentProvider?.type) as ProviderType | undefined;
      if (!currentProvider || !effectiveType) return c.json({ error: 'Provider not found' }, 404);
      if (effectiveType === 'RemixRunner' || currentProvider.type === 'RemixRunner') {
        // Its models come from the runners, and it has no key or address: only the name is the user's.
        if (effectiveType !== currentProvider.type) return c.json({ error: 'The type of this provider cannot be changed' }, 400);
        if (updates.name) await repo.updateProvider(user.userId, providerId, { name: updates.name });
        return c.json({ success: true });
      }
      if (effectiveType === 'AzureFoundry') {
        const effectiveApiUrl = updates.apiUrl !== undefined ? updates.apiUrl : currentProvider.apiUrl;
        if (!effectiveApiUrl) return c.json({ error: 'apiUrl is required for AzureFoundry' }, 400);
      }
      if (updates.apiUrl !== undefined) {
        updates.apiUrl = assertSafeProviderApiUrl(effectiveType, updates.apiUrl);
      }

      if (body?.customModels !== undefined) {
        updates.customModels = parseCustomModels(body.customModels, effectiveType);
      }

      if (body?.modelSettings !== undefined) {
        const effectiveCustomModels = updates.customModels ?? (Array.isArray(currentProvider.models) ? currentProvider.models as CustomModelAlias[] : []);
        const { settings: modelSettings, error: settingsError } = validateModelSettings(body.modelSettings, effectiveType, effectiveCustomModels);
        if (settingsError) return c.json({ error: settingsError }, 400);
        updates.modelSettings = modelSettings;
      }

      await repo.updateProvider(user.userId, providerId, updates);
      return c.json({ success: true });
    } catch (e: any) {
      if (e?.message === 'Provider not found') return c.json({ error: 'Provider not found' }, 404);
      if (typeof e?.message === 'string' && e.message.startsWith('Provider API URL')) {
        return c.json({ error: e.message }, 400);
      }
      console.error('[PUT /api/providers/:id]', e);
      return c.json({ error: e?.message || 'Failed to update provider' }, 500);
    }
  });

  // List models available from a provider's API
  router.get('/api/providers/:id/models', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const providerId = c.req.param('id');
      const provider = await repo.getProvider(user.userId, providerId);
      if (!provider) return c.json({ error: 'Provider not found' }, 404);

      const providerType = provider.type as ProviderType;
      if (providerType === 'RemixRunner') {
        return c.json({ models: getProviderRecordModels(provider).map(({ id, name, category }) => ({ id, name, category, supported: true })) });
      }

      if (providerType === 'RunningHub' || providerType === 'KlingAI' || providerType === 'BytePlus' || providerType === 'Replicate' || providerType === 'BlackForestLabs' || providerType === 'APIMart' || providerType === 'AzureFoundry' || providerType === 'OpenRouter') {
        const result = await listProviderModels(providerType, '', provider.apiUrl);
        return c.json(result);
      }

      const apiKey = await repo.getDecryptedApiKey(user.userId, providerId);
      if (!apiKey) return c.json({ error: 'No API key configured for this provider' }, 400);

      const result = await listProviderModels(providerType, apiKey, provider.apiUrl);
      return c.json(result);
    } catch (e) {
      console.error('[GET /api/providers/:id/models]', e);
      return c.json({ error: 'Failed to list provider models' }, 500);
    }
  });

  // Sync deployed models from an Azure Foundry resource and auto-match deployment IDs
  router.post('/api/providers/:id/sync-deployments', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const providerId = c.req.param('id');
      const provider = await repo.getProvider(user.userId, providerId);
      if (!provider) return c.json({ error: 'Provider not found' }, 404);
      if (provider.type !== 'AzureFoundry') {
        return c.json({ error: 'Deployment sync is only supported for AzureFoundry providers' }, 400);
      }
      if (!provider.apiUrl) {
        return c.json({ error: 'Azure Foundry resource endpoint (API URL) is not configured' }, 400);
      }
      const apiKey = await repo.getDecryptedApiKey(user.userId, providerId);
      if (!apiKey) {
        return c.json({ error: 'No API key configured for this provider' }, 400);
      }

      const deployments = await fetchAzureFoundryDeployments(apiKey, provider.apiUrl);
      const matchResult = matchAzureFoundryDeployments(deployments);

      const existingSettings = parseProviderModelSettings(provider.modelSettings);
      const nextSettings: ProviderModelSettings = { ...existingSettings };
      for (const item of matchResult.matched) {
        nextSettings[item.modelConfigId] = {
          enabled: true,
          deploymentId: item.deploymentId,
        };
      }

      if (matchResult.matched.length > 0) {
        await repo.updateProvider(user.userId, providerId, { modelSettings: nextSettings });
      }

      const updated = await repo.getPublicProvider(user.userId, providerId);
      return c.json({
        provider: updated,
        totalDiscovered: matchResult.totalDiscovered,
        matched: matchResult.matched,
        unmatched: matchResult.unmatched,
      });
    } catch (e: any) {
      console.error('[POST /api/providers/:id/sync-deployments]', e);
      return c.json({ error: e?.message || 'Failed to sync Azure Foundry deployments' }, 502);
    }
  });

  // Search Remix Studio-adapted models auto-matched against OpenRouter's live catalog
  router.get('/api/providers/:id/openrouter-catalog', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const providerId = c.req.param('id');
      const provider = await repo.getProvider(user.userId, providerId);
      if (!provider) return c.json({ error: 'Provider not found' }, 404);
      if (provider.type !== 'OpenRouter') {
        return c.json({ error: 'OpenRouter catalog search is only supported for OpenRouter providers' }, 400);
      }

      const apiKey = await repo.getDecryptedApiKey(user.userId, providerId);
      const forceRefresh = c.req.query('refresh') === '1';
      const q = c.req.query('q') || '';
      const { models: liveModels, live, error } = await fetchOpenRouterLiveModels(provider.apiUrl, apiKey, { forceRefresh });
      const matched = matchAdaptedOpenRouterModels(liveModels);
      const items = filterAdaptedOpenRouterModels(matched, q);

      return c.json({
        live,
        liveTotal: liveModels.length,
        adaptedTotal: matched.length,
        items,
        ...(error ? { error } : {}),
      });
    } catch (e: any) {
      console.error('[GET /api/providers/:id/openrouter-catalog]', e);
      return c.json({ error: e?.message || 'Failed to search OpenRouter catalog' }, 502);
    }
  });

  // List the provider's prebuilt speech voices (Gemini API voice catalog)
  router.get('/api/providers/:id/voices', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const providerId = c.req.param('id');
      const provider = await repo.getProvider(user.userId, providerId);
      if (!provider) return c.json({ error: 'Provider not found' }, 404);
      if (provider.type !== 'GoogleAI') return c.json({ error: 'This provider has no voice catalog' }, 400);

      const apiKey = await repo.getDecryptedApiKey(user.userId, providerId);
      if (!apiKey) return c.json({ error: 'No API key configured for this provider' }, 400);

      const cacheKey = `${user.userId}:${providerId}:${provider.apiUrl || ''}`;
      let entry = voiceCache.get(cacheKey);
      if (!entry || Date.now() - entry.at > VOICE_CACHE_MS || c.req.query('refresh') === '1') {
        entry = { at: Date.now(), voices: listPrebuiltVoices(apiKey, provider.apiUrl || undefined) };
        voiceCache.set(cacheKey, entry);
      }
      try {
        return c.json({ voices: await entry.voices });
      } catch (e) {
        voiceCache.delete(cacheKey);
        throw e;
      }
    } catch (e) {
      console.error('[GET /api/providers/:id/voices]', e);
      return c.json({ error: 'Failed to list provider voices' }, 502);
    }
  });

  // Delete a provider
  router.delete('/api/providers/:id', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const providerId = c.req.param('id');
      await repo.deleteProvider(user.userId, providerId);
      return c.json({ success: true });
    } catch (e: any) {
      if (e?.message === 'Provider not found') return c.json({ error: 'Provider not found' }, 404);
      if (e?.message?.startsWith('Remove your runners')) return c.json({ error: e.message }, 409);
      console.error('[DELETE /api/providers/:id]', e);
      return c.json({ error: 'Failed to delete provider' }, 500);
    }
  });

  return router;
}
