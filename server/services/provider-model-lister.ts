import type { ProviderType } from '../../src/types';
import { NANO_BANANA_3_MODEL_ID, PROVIDER_MODELS_MAP } from '../../src/types';
import { APIMartClient } from '../utils/apimart';
import { vertexProjectRoot } from '../utils/vertex-project';

export interface ProviderModel {
  id: string;
  name: string;
  description?: string;
  category: 'text' | 'image' | 'video' | 'audio';
  supported: boolean;
}

export interface ProviderModelsResult {
  models: ProviderModel[];
  error?: string;
}

/** Returns the set of modelId strings we support for a given provider type. */
function getSupportedModelIds(type: ProviderType): Set<string> {
  const configs = PROVIDER_MODELS_MAP[type] || [];
  return new Set(configs.map(c => c.modelId));
}

/**
 * Fetch the list of available models from a provider's API,
 * categorised into text / image / video / audio generation.
 * Only returns models that we have configured support for.
 */
export async function listProviderModels(
  type: ProviderType,
  apiKey: string,
  apiUrl?: string | null,
): Promise<ProviderModelsResult> {
  let result: ProviderModelsResult;

  switch (type) {
    case 'GoogleAI':
      result = await listGoogleAIModels(apiKey, apiUrl);
      break;
    case 'VertexAI':
      result = await listVertexAIModels(apiKey, apiUrl);
      break;
    case 'Claude':
      result = await listClaudeModels(apiKey, apiUrl);
      break;
    case 'OpenAI':
      result = await listOpenAIModels(apiKey, apiUrl);
      break;
    case 'Grok':
      result = await listGrokModels(apiKey, apiUrl);
      break;
    case 'Alibabacloud':
      result = await listAlibabacloudModels(apiKey, apiUrl);
      break;
    case 'Kimi':
      result = await listKimiModels(apiKey, apiUrl);
      break;
    case 'APIMart':
      return listAPIMartModels(apiKey, apiUrl);
    case 'RunningHub':
    case 'KlingAI':
    case 'BytePlus':
    case 'Replicate':
    case 'BlackForestLabs':
    case 'MiniMax':
    case 'Civitai':
    case 'AzureFoundry':
    case 'OpenRouter': {
      // These providers have no model listing API — return our static supported models
      const staticModels: ProviderModel[] = (PROVIDER_MODELS_MAP[type] || []).map(c => ({
        id: c.modelId,
        name: c.name,
        category: c.category,
        supported: true,
      }));
      return { models: staticModels };
    }
    default:
      return { models: [], error: `Unsupported provider type: ${type}` };
  }

  // Mark supported models and filter to only show supported ones
  const supportedIds = getSupportedModelIds(type);
  result.models = result.models
    .map(m => ({ ...m, supported: supportedIds.has(m.id) }))
    .filter(m => m.supported);

  return result;
}

async function listAPIMartModels(apiKey: string, apiUrl?: string | null): Promise<ProviderModelsResult> {
  try {
    const json = await new APIMartClient(apiKey, apiUrl).json('models?expand=category');
    const available = new Set<string>((json.data || []).map((m: any) => m.id));
    // The public marketplace and API manual use these equivalent channel IDs.
    const aliases: Record<string, string[]> = {
      'seedream-4.0': ['seedream-4-0'], 'seedream-4.5': ['seedream-4-5'],
      'grok-imagine-1.5-apimart': ['grok-imagine-1.5-edit-apimart', 'grok-imagine-1.5-ext'],
      'grok-imagine-1.5-video-ext': ['grok-imagine-1.5-video-apimart'],
      'gemini-omni-1.1-flash-ext': ['Omni-Flash-Ext'],
    };
    const seen = new Set<string>();
    const models = PROVIDER_MODELS_MAP.APIMart.filter((m) => {
      if (seen.has(m.modelId)) return false;
      const found = [m.modelId, ...(aliases[m.modelId] || [])].some((id) => available.has(id));
      if (found) seen.add(m.modelId);
      return found;
    }).map((m) => ({ id: m.modelId, name: m.name, category: m.category, supported: true }));
    return { models };
  } catch (e: any) {
    return { models: [], error: e.message || 'Failed to list APIMart models' };
  }
}

// ---------------------------------------------------------------------------
// Google AI (Gemini)
// ---------------------------------------------------------------------------

async function listGoogleAIModels(
  apiKey: string,
  apiUrl?: string | null,
): Promise<ProviderModelsResult> {
  const base = (apiUrl || 'https://generativelanguage.googleapis.com').replace(/\/$/, '');
  const url = `${base}/v1beta/models?key=${apiKey}&pageSize=100`;

  try {
    const res = await fetch(url, { headers: { 'Content-Type': 'application/json' } });
    if (!res.ok) {
      const text = await res.text();
      return { models: [], error: `HTTP ${res.status}: ${text}` };
    }
    const data: any = await res.json();
    const models: ProviderModel[] = (data.models || []).map((m: any) => ({
      id: (m.name || '').replace('models/', ''),
      name: m.displayName || m.name || '',
      description: m.description || '',
      category: categorizeGoogleModel(m),
    }));
    return { models };
  } catch (e: any) {
    return { models: [], error: e.message };
  }
}

function categorizeGoogleModel(m: any): 'text' | 'image' | 'video' | 'audio' {
  const methods: string[] = m.supportedGenerationMethods || [];
  const name = ((m.name || '') + ' ' + (m.displayName || '')).toLowerCase();

  if (name.includes('lyria')) return 'audio';
  // Gemini Live models run over the Live API; the catalog uses them for speech.
  if (methods.includes('bidiGenerateContent') && !methods.includes('generateContent')) return 'audio';
  if (/gemini-[\d.]+-live\b/.test(name)) return 'audio';
  if (name.includes('tts') || name.includes('text-to-speech') || name.includes('speech')) return 'audio';
  if (name.includes('veo') || name.includes('gemini-omni') || name.includes('video')) return 'video';
  if (name.includes('imagen') || name.includes('image-generation')) return 'image';

  // Models supporting generateContent with "image" in the name might generate images.
  // Nano Banana 2.1 dropped that naming (`gemini-nano-banana-2.1`), so match the brand too.
  if (name.includes('flash-image') || name.includes('pro-image') || name.includes('nano-banana')) return 'image';

  if (methods.includes('generateContent') || methods.includes('streamGenerateContent')) return 'text';

  return 'text';
}

// ---------------------------------------------------------------------------
// Vertex AI — uses same Google models list API but different base
// ---------------------------------------------------------------------------

async function listVertexAIModels(
  apiKey: string,
  apiUrl?: string | null,
): Promise<ProviderModelsResult> {
  // Cloud project endpoints do not expose the Gemini Developer API model list.
  // Show the project-scoped profiles without sending an OAuth
  // token or service account JSON to that unrelated API.
  const projectRoot = vertexProjectRoot(apiUrl);
  if (projectRoot) {
    const supportsNanoBanana3 = projectRoot.endsWith('/locations/global') && !apiKey.trim().startsWith('AIza');
    return {
      models: PROVIDER_MODELS_MAP.VertexAI
        .filter((model) => model.category === 'video' || model.options.audioGenerationKind === 'tts'
          || (supportsNanoBanana3 && model.modelId === NANO_BANANA_3_MODEL_ID))
        .map((model) => ({ id: model.modelId, name: model.name, category: model.category, supported: true })),
    };
  }

  // Vertex AI with an API key uses the Gemini Developer API for discovery.
  const base = (apiUrl || 'https://generativelanguage.googleapis.com').replace(/\/$/, '');
  const url = `${base}/v1beta/models?key=${apiKey}&pageSize=100`;

  try {
    const res = await fetch(url, { headers: { 'Content-Type': 'application/json' } });
    if (!res.ok) {
      const text = await res.text();
      return { models: [], error: `HTTP ${res.status}: ${text}` };
    }
    const data: any = await res.json();
    const models: ProviderModel[] = (data.models || []).map((m: any) => ({
      id: (m.name || '').replace('models/', ''),
      name: m.displayName || m.name || '',
      description: m.description || '',
      category: categorizeGoogleModel(m),
    })).filter((model: ProviderModel) => model.id !== NANO_BANANA_3_MODEL_ID);
    return { models };
  } catch (e: any) {
    return { models: [], error: e.message };
  }
}

// ---------------------------------------------------------------------------
// Claude (Anthropic)
// ---------------------------------------------------------------------------

async function listClaudeModels(
  apiKey: string,
  apiUrl?: string | null,
): Promise<ProviderModelsResult> {
  const base = (apiUrl || 'https://api.anthropic.com').replace(/\/$/, '');

  try {
    const allModels: any[] = [];
    let hasMore = true;
    let afterId: string | undefined;

    while (hasMore) {
      const params = new URLSearchParams({ limit: '100' });
      if (afterId) params.set('after_id', afterId);

      const res = await fetch(`${base}/v1/models?${params}`, {
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'Content-Type': 'application/json',
        },
      });
      if (!res.ok) {
        const text = await res.text();
        return { models: [], error: `HTTP ${res.status}: ${text}` };
      }
      const data: any = await res.json();
      allModels.push(...(data.data || []));
      hasMore = data.has_more === true;
      if (hasMore && data.data?.length) {
        afterId = data.data[data.data.length - 1].id;
      } else {
        hasMore = false;
      }
    }

    const supportedIds = getSupportedModelIds('Claude');
    const models: ProviderModel[] = allModels.map((m: any) => ({
      id: m.id,
      name: m.display_name || m.id,
      description: '',
      category: 'text' as const, // Claude models are text-only currently
      supported: supportedIds.has(m.id),
    }));
    return { models };
  } catch (e: any) {
    return { models: [], error: e.message };
  }
}

// ---------------------------------------------------------------------------
// OpenAI
// ---------------------------------------------------------------------------

async function listOpenAIModels(
  apiKey: string,
  apiUrl?: string | null,
): Promise<ProviderModelsResult> {
  let base = (apiUrl || 'https://api.openai.com').replace(/\/$/, '');
  // Ensure /v1 suffix
  if (!base.includes('/v1') && !base.includes('openai.azure.com') && !base.includes('localhost') && !base.includes('127.0.0.1')) {
    base = `${base}/v1`;
  }

  try {
    const res = await fetch(`${base}/models`, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
    });
    if (!res.ok) {
      const text = await res.text();
      return { models: [], error: `HTTP ${res.status}: ${text}` };
    }
    const data: any = await res.json();
    const models: ProviderModel[] = (data.data || []).map((m: any) => ({
      id: m.id,
      name: m.id,
      description: '',
      category: categorizeOpenAIModel(m.id),
    }));
    // Sort by name
    models.sort((a, b) => a.id.localeCompare(b.id));
    return { models };
  } catch (e: any) {
    return { models: [], error: e.message };
  }
}

function categorizeOpenAIModel(id: string): 'text' | 'image' | 'video' | 'audio' {
  const lower = id.toLowerCase();
  if (lower.includes('dall-e') || lower.includes('image') || lower.includes('imagen')) return 'image';
  if (lower.includes('video')) return 'video';
  if (lower.includes('tts') || lower.includes('whisper') || lower.includes('transcribe') || lower.includes('realtime')) return 'audio';
  return 'text';
}

// ---------------------------------------------------------------------------
// Grok (xAI) — OpenAI-compatible API
// ---------------------------------------------------------------------------

async function listGrokModels(
  apiKey: string,
  apiUrl?: string | null,
): Promise<ProviderModelsResult> {
  const base = (apiUrl || 'https://api.x.ai/v1').replace(/\/$/, '');

  try {
    const res = await fetch(`${base}/models`, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
    });
    if (!res.ok) {
      const text = await res.text();
      return { models: [], error: `HTTP ${res.status}: ${text}` };
    }
    const data: any = await res.json();
    const models: ProviderModel[] = (data.data || []).map((m: any) => ({
      id: m.id,
      name: m.id,
      description: '',
      category: categorizeGrokModel(m.id),
    }));
    models.sort((a, b) => a.id.localeCompare(b.id));
    return { models };
  } catch (e: any) {
    return { models: [], error: e.message };
  }
}

function categorizeGrokModel(id: string): 'text' | 'image' | 'video' | 'audio' {
  const lower = id.toLowerCase();
  if (lower.includes('imagine-image') || lower.includes('aurora')) return 'image';
  if (lower.includes('imagine-video') || lower.includes('video')) return 'video';
  return 'text';
}

// ---------------------------------------------------------------------------
// Alibabacloud (DashScope) — OpenAI-compatible API
// ---------------------------------------------------------------------------

async function listAlibabacloudModels(
  apiKey: string,
  apiUrl?: string | null,
): Promise<ProviderModelsResult> {
  const base = (apiUrl || 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1').replace(/\/$/, '');

  try {
    const res = await fetch(`${base}/models`, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
    });
    if (!res.ok) {
      const text = await res.text();
      return { models: [], error: `HTTP ${res.status}: ${text}` };
    }
    const data: any = await res.json();
    const models: ProviderModel[] = (data.data || []).map((m: any) => ({
      id: m.id,
      name: m.id,
      description: '',
      category: categorizeAlibabacloudModel(m.id),
    }));
    models.sort((a, b) => a.id.localeCompare(b.id));
    return { models };
  } catch (e: any) {
    return { models: [], error: e.message };
  }
}

function categorizeAlibabacloudModel(id: string): 'text' | 'image' | 'video' | 'audio' {
  const lower = id.toLowerCase();
  if (lower.includes('image') || lower.includes('wanx')) return 'image';
  if (lower.includes('video') || lower.includes('wanvideo')) return 'video';
  if (lower.includes('audio') || lower.includes('tts') || lower.includes('paraformer') || lower.includes('sambert')) return 'audio';
  return 'text';
}

// ---------------------------------------------------------------------------
// Kimi (Moonshot AI) — OpenAI-compatible API
// ---------------------------------------------------------------------------

async function listKimiModels(
  apiKey: string,
  apiUrl?: string | null,
): Promise<ProviderModelsResult> {
  const base = (apiUrl || 'https://api.moonshot.ai/v1').replace(/\/$/, '');

  try {
    const res = await fetch(`${base}/models`, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
    });
    if (!res.ok) {
      const text = await res.text();
      return { models: [], error: `HTTP ${res.status}: ${text}` };
    }
    const data: any = await res.json();
    // Kimi's catalogue is chat-only today, so every listed model is text.
    const models: ProviderModel[] = (data.data || []).map((m: any) => ({
      id: m.id,
      name: m.id,
      description: '',
      category: 'text' as const,
    }));
    models.sort((a, b) => a.id.localeCompare(b.id));
    return { models };
  } catch (e: any) {
    return { models: [], error: e.message };
  }
}
