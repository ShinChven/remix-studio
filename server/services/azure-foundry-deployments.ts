import { PROVIDER_MODELS_MAP, type ModelConfig } from '../../src/types';
import { azureFoundryAuthHeaders, normalizeAzureFoundryOrigin } from '../utils/azure-foundry';

export interface DiscoveredAzureDeployment {
  deploymentId: string;
  baseModel?: string;
}

export interface MatchedAzureDeployment {
  modelConfigId: string;
  modelName: string;
  deploymentId: string;
  baseModel?: string;
}

export interface AzureDeploymentMatchResult {
  totalDiscovered: number;
  matched: MatchedAzureDeployment[];
  unmatched: DiscoveredAzureDeployment[];
}

const DEPLOYMENTS_API_VERSION = '2024-10-21';

function normalizeModelKey(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/** Strip trailing date version suffixes such as `-2025-12-15` or `-20260101`. */
function stripVersionSuffix(value: string): string {
  return value
    .trim()
    .replace(/[-_](?:20\d{2}[-_]?\d{2}[-_]?\d{2}|v?\d{6,8}|preview|latest)$/i, '');
}

/**
 * Fetch deployed models from an Azure Foundry resource using data-plane APIs.
 *
 * Probes `/openai/deployments?api-version=2024-10-21` first (which includes both
 * the user-chosen deployment name and the underlying base model name) and merges
 * any additional entries from `/openai/v1/models`.
 */
export async function fetchAzureFoundryDeployments(
  apiKey: string,
  apiUrl: string,
): Promise<DiscoveredAzureDeployment[]> {
  const origin = normalizeAzureFoundryOrigin(apiUrl);
  const headers = azureFoundryAuthHeaders(apiKey);
  const byId = new Map<string, DiscoveredAzureDeployment>();
  const errors: string[] = [];
  let anySucceeded = false;

  // 1. Data-plane deployments endpoint (returns deployment ID + base model name)
  try {
    const res = await fetch(`${origin}/openai/deployments?api-version=${DEPLOYMENTS_API_VERSION}`, { headers });
    if (res.ok) {
      anySucceeded = true;
      const json: any = await res.json();
      const items: any[] = Array.isArray(json?.data)
        ? json.data
        : Array.isArray(json?.value)
          ? json.value
          : [];
      for (const item of items) {
        const status = String(item?.status || item?.properties?.provisioningState || '').toLowerCase();
        if (status === 'failed' || status === 'deleted' || status === 'canceled' || status === 'cancelled') {
          continue;
        }
        const deploymentId = String(item?.id || item?.name || '').trim();
        if (!deploymentId) continue;
        const baseModelRaw =
          item?.model ||
          item?.modelName ||
          item?.properties?.model?.name ||
          undefined;
        const baseModel = typeof baseModelRaw === 'string' && baseModelRaw.trim() ? baseModelRaw.trim() : undefined;
        byId.set(deploymentId, { deploymentId, baseModel });
      }
    } else {
      errors.push(`/openai/deployments HTTP ${res.status}`);
    }
  } catch (e: any) {
    errors.push(`/openai/deployments: ${e?.message || 'network error'}`);
  }

  // 2. OpenAI-compatible v1 models endpoint (fallback & supplement)
  try {
    const res = await fetch(`${origin}/openai/v1/models`, { headers });
    if (res.ok) {
      anySucceeded = true;
      const json: any = await res.json();
      const items: any[] = Array.isArray(json?.data) ? json.data : [];
      for (const item of items) {
        const deploymentId = String(item?.id || '').trim();
        if (!deploymentId) continue;
        if (!byId.has(deploymentId)) {
          const baseModelRaw = item?.model || item?.base_model || undefined;
          const baseModel = typeof baseModelRaw === 'string' && baseModelRaw.trim() ? baseModelRaw.trim() : undefined;
          byId.set(deploymentId, { deploymentId, baseModel });
        }
      }
    } else {
      errors.push(`/openai/v1/models HTTP ${res.status}`);
    }
  } catch (e: any) {
    errors.push(`/openai/v1/models: ${e?.message || 'network error'}`);
  }

  if (!anySucceeded) {
    throw new Error(`Failed to fetch Azure Foundry deployments (${errors.join('; ')})`);
  }

  return Array.from(byId.values());
}

/**
 * Match discovered Azure Foundry deployments against the built-in AzureFoundry catalog.
 * Prefers matching by underlying `baseModel` first, then falls back to `deploymentId`.
 * Longer catalog `modelId`s are checked first so variants like `MAI-Image-2.7-Flash`
 * match before shorter prefixes like `MAI-Image-2.7`.
 */
export function matchAzureFoundryDeployments(
  deployments: DiscoveredAzureDeployment[],
  catalog: ModelConfig[] = PROVIDER_MODELS_MAP.AzureFoundry,
): AzureDeploymentMatchResult {
  // Sort catalog longest modelId first so specific variants beat prefixes.
  const sortedCatalog = [...catalog].sort((a, b) => b.modelId.length - a.modelId.length);
  const catalogEntries = sortedCatalog.map((model) => ({
    model,
    lower: model.modelId.toLowerCase(),
    norm: normalizeModelKey(model.modelId),
  }));

  const findMatch = (candidate: string | undefined): ModelConfig | undefined => {
    if (!candidate) return undefined;
    const trimmed = candidate.trim();
    if (!trimmed) return undefined;
    const lower = trimmed.toLowerCase();
    const strippedLower = stripVersionSuffix(trimmed).toLowerCase();
    const norm = normalizeModelKey(trimmed);
    const strippedNorm = normalizeModelKey(stripVersionSuffix(trimmed));

    // 1. Exact case-insensitive match
    for (const entry of catalogEntries) {
      if (entry.lower === lower || entry.lower === strippedLower) return entry.model;
    }
    // 2. Normalized exact match (ignores punctuation/casing differences)
    for (const entry of catalogEntries) {
      if (entry.norm === norm || entry.norm === strippedNorm) return entry.model;
    }
    // 3. Substring match (e.g. "prod-sora-2" or "my-mai-image-2-7-flash")
    for (const entry of catalogEntries) {
      if (entry.norm.length >= 4 && norm.includes(entry.norm)) return entry.model;
    }
    return undefined;
  };

  const matchedByConfigId = new Map<string, MatchedAzureDeployment>();
  const unmatched: DiscoveredAzureDeployment[] = [];

  for (const dep of deployments) {
    const model = findMatch(dep.baseModel) ?? findMatch(dep.deploymentId);
    if (!model) {
      unmatched.push(dep);
      continue;
    }
    // If multiple deployments map to the same catalog model, keep the first exact match
    // (or overwrite if the new one is an exact deploymentId match).
    const existing = matchedByConfigId.get(model.id);
    if (!existing || dep.deploymentId.toLowerCase() === model.modelId.toLowerCase()) {
      matchedByConfigId.set(model.id, {
        modelConfigId: model.id,
        modelName: model.name,
        deploymentId: dep.deploymentId,
        baseModel: dep.baseModel,
      });
    }
  }

  return {
    totalDiscovered: deployments.length,
    matched: Array.from(matchedByConfigId.values()),
    unmatched,
  };
}
