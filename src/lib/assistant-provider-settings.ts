import { fetchAssistantSettings, updateAssistantSettings, type AssistantSettings } from '../api';
import type { Provider } from '../types';
import { getEnabledTextModelsForProvider } from '../types';

/** Keys these preferences used to live under in the browser, imported once into the account. */
const LEGACY_ENABLED_PROVIDERS_KEY = 'assistant_enabled_provider_ids';
const LEGACY_PROVIDER_KEY = 'assistant_last_provider';
const LEGACY_MODEL_KEY = 'assistant_last_model';

const EMPTY_SETTINGS: AssistantSettings = {
  enabledProviderIds: [],
  lastProviderId: null,
  lastModelId: null,
  multiAgentEnabled: false,
  multiAgentWorkerProviderId: null,
  multiAgentWorkerModelId: null,
  multiAgentPresets: [],
  webSearchEnabled: false,
  autoModeEnabled: false,
  disabledTools: [],
  customInstructions: '',
  memoryEnabled: true,
};

let cached: AssistantSettings | null = null;
let loading: Promise<AssistantSettings> | null = null;

function readLegacy(): Partial<AssistantSettings> | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const storage = window.localStorage;
    const patch: Partial<AssistantSettings> = {};
    const raw = storage.getItem(LEGACY_ENABLED_PROVIDERS_KEY);
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          const ids = parsed.filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
          if (ids.length > 0) patch.enabledProviderIds = ids;
        }
      } catch {
        // Ignore a malformed value.
      }
    }
    const providerId = storage.getItem(LEGACY_PROVIDER_KEY);
    const modelId = storage.getItem(LEGACY_MODEL_KEY);
    if (providerId) patch.lastProviderId = providerId;
    if (modelId) patch.lastModelId = modelId;
    return Object.keys(patch).length > 0 ? patch : null;
  } catch {
    return null;
  }
}

function clearLegacy() {
  try {
    window.localStorage.removeItem(LEGACY_ENABLED_PROVIDERS_KEY);
    window.localStorage.removeItem(LEGACY_PROVIDER_KEY);
    window.localStorage.removeItem(LEGACY_MODEL_KEY);
  } catch {
    // Storage unavailable: nothing to clear.
  }
}

function isEmpty(settings: AssistantSettings) {
  return settings.enabledProviderIds.length === 0 && !settings.lastProviderId && !settings.lastModelId;
}

/** Settings already loaded in this tab, or null before the first load. */
export function getCachedAssistantSettings(): AssistantSettings | null {
  return cached;
}

/** Fetch the account's settings into the cache, rejecting when the server cannot be read. */
function fetchIntoCache(): Promise<AssistantSettings> {
  if (cached) return Promise.resolve(cached);
  if (loading) return loading;
  loading = (async () => {
    let settings = await fetchAssistantSettings();
    const legacy = readLegacy();
    if (legacy && isEmpty(settings)) {
      settings = await updateAssistantSettings(legacy);
    }
    if (legacy) clearLegacy();
    cached = settings;
    return settings;
  })().finally(() => {
    loading = null;
  });
  return loading;
}

/**
 * Load the account's chat preferences. The first load moves preferences an older version
 * kept in this browser into the account, when the account has none yet.
 *
 * When the server cannot be read this resolves to defaults (nothing is cached, so the next
 * call tries again), unless `throwOnError` is set, which rejects instead.
 */
export function loadAssistantSettings(options: { throwOnError?: boolean } = {}): Promise<AssistantSettings> {
  return fetchIntoCache().catch((error) => {
    console.error('Failed to load assistant settings:', error);
    if (options.throwOnError) throw error;
    return cached ?? EMPTY_SETTINGS;
  });
}

/**
 * Save part of the chat preferences. Unchanged values are not sent. Compares against the
 * account's stored settings, loading them first if needed; a failed save is rolled back.
 */
export async function saveAssistantSettings(patch: Partial<AssistantSettings>): Promise<AssistantSettings> {
  const current = cached ?? await fetchIntoCache();
  const changed: Partial<AssistantSettings> = {};
  if (patch.enabledProviderIds !== undefined && patch.enabledProviderIds.join('\n') !== current.enabledProviderIds.join('\n')) {
    changed.enabledProviderIds = [...new Set(patch.enabledProviderIds)];
  }
  if (patch.lastProviderId !== undefined && (patch.lastProviderId || null) !== current.lastProviderId) {
    changed.lastProviderId = patch.lastProviderId || null;
  }
  if (patch.lastModelId !== undefined && (patch.lastModelId || null) !== current.lastModelId) {
    changed.lastModelId = patch.lastModelId || null;
  }
  if (patch.multiAgentEnabled !== undefined && patch.multiAgentEnabled !== current.multiAgentEnabled) {
    changed.multiAgentEnabled = patch.multiAgentEnabled;
  }
  if (patch.multiAgentWorkerProviderId !== undefined && (patch.multiAgentWorkerProviderId || null) !== current.multiAgentWorkerProviderId) {
    changed.multiAgentWorkerProviderId = patch.multiAgentWorkerProviderId || null;
  }
  if (patch.multiAgentWorkerModelId !== undefined && (patch.multiAgentWorkerModelId || null) !== current.multiAgentWorkerModelId) {
    changed.multiAgentWorkerModelId = patch.multiAgentWorkerModelId || null;
  }
  if (patch.multiAgentPresets !== undefined) {
    changed.multiAgentPresets = patch.multiAgentPresets;
  }
  if (patch.webSearchEnabled !== undefined && patch.webSearchEnabled !== current.webSearchEnabled) {
    changed.webSearchEnabled = patch.webSearchEnabled;
  }
  if (patch.autoModeEnabled !== undefined && patch.autoModeEnabled !== current.autoModeEnabled) {
    changed.autoModeEnabled = patch.autoModeEnabled;
  }
  if (patch.disabledTools !== undefined) {
    const next = [...new Set(patch.disabledTools)].sort();
    if (next.join('\n') !== [...(current.disabledTools ?? [])].sort().join('\n')) changed.disabledTools = next;
  }
  if (patch.customInstructions !== undefined && patch.customInstructions.trim() !== current.customInstructions) {
    changed.customInstructions = patch.customInstructions.trim();
  }
  if (patch.memoryEnabled !== undefined && patch.memoryEnabled !== current.memoryEnabled) {
    changed.memoryEnabled = patch.memoryEnabled;
  }
  if (Object.keys(changed).length === 0) return current;
  // Update the cache first so quick successive picks compare against the latest choice.
  const optimistic: AssistantSettings = { ...current, ...changed };
  cached = optimistic;
  try {
    const saved = await updateAssistantSettings(changed);
    cached = saved;
    return saved;
  } catch (error) {
    // Put back what this save changed, unless a later save has changed it since.
    const latest = (cached ?? optimistic) as unknown as Record<string, unknown>;
    const reverted: Record<string, unknown> = { ...latest };
    for (const key of Object.keys(changed)) {
      if (latest[key] === (optimistic as unknown as Record<string, unknown>)[key]) {
        reverted[key] = (current as unknown as Record<string, unknown>)[key];
      }
    }
    cached = reverted as unknown as AssistantSettings;
    throw error;
  }
}

/**
 * The saved multi-agent worker model, or nulls (same as the Coordinator) when its provider
 * or model no longer exists.
 */
export function resolveAssistantWorkerModel(
  providers: Provider[],
  providerId: string | null | undefined,
  modelId: string | null | undefined,
): { providerId: string | null; modelId: string | null } {
  const provider = providerId ? providers.find((p) => p.id === providerId) : undefined;
  const model = provider ? getEnabledTextModelsForProvider(provider).find((m) => m.id === modelId) : undefined;
  return provider && model ? { providerId: provider.id, modelId: model.id } : { providerId: null, modelId: null };
}

/** Remember the provider and model last picked in the composer. Failures are logged, not thrown. */
export function rememberAssistantModel(providerId: string, modelId: string) {
  if (!providerId || !cached) return;
  saveAssistantSettings({ lastProviderId: providerId, lastModelId: modelId || null }).catch((error) => {
    console.error('Failed to save assistant model preference:', error);
  });
}

export function resolveEnabledAssistantProviderIds(providers: Provider[], storedIds: string[] = cached?.enabledProviderIds ?? []): string[] {
  const availableIds = providers
    .filter((provider) => getEnabledTextModelsForProvider(provider).length > 0)
    .map((provider) => provider.id);

  if (availableIds.length === 0) return [];
  if (storedIds.length === 0) return availableIds;

  const normalized = storedIds.filter((providerId) => availableIds.includes(providerId));
  return normalized.length > 0 ? normalized : availableIds;
}

export function filterEnabledAssistantProviders(providers: Provider[], storedIds?: string[]) {
  const enabledIds = resolveEnabledAssistantProviderIds(providers, storedIds);
  return providers.filter((provider) => enabledIds.includes(provider.id));
}

export function normalizeAssistantProviderSelection(
  providers: Provider[],
  preferredProviderId: string,
  preferredModelId: string,
) {
  const selectedProvider = providers.find((provider) => provider.id === preferredProviderId && getEnabledTextModelsForProvider(provider).length > 0)
    || providers.find((provider) => getEnabledTextModelsForProvider(provider).length > 0)
    || null;

  if (!selectedProvider) {
    return { providerId: '', modelId: '' };
  }

  const models = getEnabledTextModelsForProvider(selectedProvider);
  const selectedModelId = models.find((model) => model.id === preferredModelId)?.id
    || models[0]?.id
    || '';

  return {
    providerId: selectedProvider.id,
    modelId: selectedModelId,
  };
}
