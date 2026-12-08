import { PROVIDER_MODELS_MAP, type ModelConfig } from '../../src/types';
import { normalizeOpenRouterBaseUrl, openRouterDefaultHeaders } from '../generators/openrouter-generator';

export interface OpenRouterLiveModel {
  id: string;
  name?: string;
  contextLength?: number;
  supportsTools?: boolean;
  supportsVision?: boolean;
  supportsImageOutput?: boolean;
  isFree?: boolean;
}

export interface OpenRouterAdaptedCatalogItem {
  modelConfigId: string;
  name: string;
  category: ModelConfig['category'];
  /** The auto-matched live OpenRouter model ID (or catalog default if live fetch fell back). */
  modelId: string;
  liveMatched: boolean;
  contextLength?: number;
  supportsTools?: boolean;
  supportsVision?: boolean;
  isFree?: boolean;
}

const CACHE_TTL_MS = 15 * 60_000;
const liveModelsCache = new Map<string, { at: number; models: OpenRouterLiveModel[] }>();

function normalizeKey(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function slugPart(id: string): string {
  const idx = id.indexOf('/');
  return idx >= 0 ? id.slice(idx + 1) : id;
}

function stripVariantTag(id: string): string {
  return id.replace(/:[^/]+$/, '');
}

function stripDateSuffix(value: string): string {
  return value.replace(/[-_](?:20\d{2}[-_]?\d{2}[-_]?\d{2}|v?\d{6,8}|preview|latest)$/i, '');
}

export async function fetchOpenRouterLiveModels(
  apiUrl?: string | null,
  apiKey?: string | null,
  options?: { forceRefresh?: boolean },
): Promise<{ models: OpenRouterLiveModel[]; live: boolean; error?: string }> {
  const baseUrl = normalizeOpenRouterBaseUrl(apiUrl);
  const cached = liveModelsCache.get(baseUrl);
  if (!options?.forceRefresh && cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return { models: cached.models, live: true };
  }

  try {
    const headers: Record<string, string> = {
      ...openRouterDefaultHeaders(),
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    };
    const res = await fetch(`${baseUrl}/models`, { headers });
    if (!res.ok) {
      return { models: [], live: false, error: `OpenRouter /models HTTP ${res.status}` };
    }
    const json: any = await res.json();
    const raw: any[] = Array.isArray(json?.data) ? json.data : [];
    const models: OpenRouterLiveModel[] = raw
      .filter((m) => typeof m?.id === 'string' && m.id.trim())
      .map((m) => {
        const inputMods: string[] = Array.isArray(m?.architecture?.input_modalities) ? m.architecture.input_modalities : [];
        const outputMods: string[] = Array.isArray(m?.architecture?.output_modalities) ? m.architecture.output_modalities : [];
        const params: string[] = Array.isArray(m?.supported_parameters) ? m.supported_parameters : [];
        const promptPrice = Number(m?.pricing?.prompt);
        const completionPrice = Number(m?.pricing?.completion);
        const isFree =
          m.id.endsWith(':free') ||
          (Number.isFinite(promptPrice) && Number.isFinite(completionPrice) && promptPrice === 0 && completionPrice === 0);
        return {
          id: m.id.trim(),
          name: typeof m.name === 'string' ? m.name.trim() : undefined,
          contextLength: typeof m.context_length === 'number' ? m.context_length : undefined,
          supportsTools: params.includes('tools'),
          supportsVision: inputMods.includes('image'),
          supportsImageOutput: outputMods.includes('image'),
          isFree,
        };
      });

    liveModelsCache.set(baseUrl, { at: Date.now(), models });
    return { models, live: true };
  } catch (e: any) {
    return { models: [], live: false, error: e?.message || 'Failed to fetch OpenRouter models' };
  }
}

/**
 * Cross-match Remix Studio's adapted OpenRouter models against OpenRouter's live
 * `/api/v1/models` list so each adapted model resolves to OpenRouter's exact live ID.
 */
export function matchAdaptedOpenRouterModels(
  liveModels: OpenRouterLiveModel[],
  adaptedCatalog: ModelConfig[] = PROVIDER_MODELS_MAP.OpenRouter,
): OpenRouterAdaptedCatalogItem[] {
  // Prefer canonical IDs without `:free` / `:extended` / `:nitro` suffixes when matching.
  const sortedLive = [...liveModels].sort((a, b) => {
    const aHasTag = a.id.includes(':') ? 1 : 0;
    const bHasTag = b.id.includes(':') ? 1 : 0;
    if (aHasTag !== bHasTag) return aHasTag - bHasTag;
    return a.id.length - b.id.length;
  });

  const indexed = sortedLive.map((m) => {
    const base = stripVariantTag(m.id);
    const slug = slugPart(base);
    return {
      m,
      lower: m.id.toLowerCase(),
      baseLower: base.toLowerCase(),
      normFull: normalizeKey(base),
      normSlug: normalizeKey(slug),
      normSlugNoDate: normalizeKey(stripDateSuffix(slug)),
    };
  });

  return adaptedCatalog.map((adapted) => {
    const targetLower = adapted.modelId.toLowerCase();
    const targetNormFull = normalizeKey(adapted.modelId);
    const targetSlug = slugPart(adapted.modelId);
    const targetNormSlug = normalizeKey(targetSlug);

    // Filter live candidates by compatible modality when image output is required.
    const candidates =
      adapted.category === 'image'
        ? indexed.filter((x) => x.m.supportsImageOutput !== false)
        : indexed;

    const hit =
      candidates.find((x) => x.lower === targetLower || x.baseLower === targetLower) ??
      candidates.find((x) => x.normFull === targetNormFull) ??
      candidates.find((x) => x.normSlug === targetNormSlug || x.normSlugNoDate === targetNormSlug);

    if (hit) {
      return {
        modelConfigId: adapted.id,
        name: adapted.name,
        category: adapted.category,
        modelId: hit.m.id,
        liveMatched: true,
        contextLength: hit.m.contextLength,
        supportsTools: hit.m.supportsTools,
        supportsVision: hit.m.supportsVision,
        isFree: hit.m.isFree,
      };
    }

    return {
      modelConfigId: adapted.id,
      name: adapted.name,
      category: adapted.category,
      modelId: adapted.modelId,
      liveMatched: false,
    };
  });
}

export function filterAdaptedOpenRouterModels(
  items: OpenRouterAdaptedCatalogItem[],
  query?: string,
): OpenRouterAdaptedCatalogItem[] {
  const tokens = (query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return items;
  return items.filter((item) => {
    const haystack = [
      item.name,
      item.modelId,
      item.modelConfigId,
      item.category,
      item.isFree ? 'free' : '',
    ]
      .join(' ')
      .toLowerCase();
    const normHaystack = normalizeKey(haystack);
    return tokens.every((tok) => haystack.includes(tok) || normHaystack.includes(normalizeKey(tok)));
  });
}
