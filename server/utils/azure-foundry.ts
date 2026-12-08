/**
 * Shared URL normalization and authentication helpers for Microsoft Foundry
 * (Azure AI Foundry) resources.
 *
 * Users configure a single resource endpoint, e.g.:
 *   https://<resource>.services.ai.azure.com
 *   https://<resource>.openai.azure.com
 *
 * Different model families on Foundry live under distinct path prefixes on the
 * same resource host:
 *   - /openai/v1/*                     -> GPT, DeepSeek, Grok, Kimi, Model Router, GPT-Image, TTS, Sora
 *   - /mai/v1/images/*                 -> Microsoft MAI-Image models
 *   - /anthropic                       -> Azure-hosted Anthropic Claude models
 *   - /providers/blackforestlabs/v1/*  -> Black Forest Labs FLUX.2 models
 */

export function normalizeAzureFoundryOrigin(apiUrl?: string | null): string {
  const raw = (apiUrl || '').trim();
  if (!raw) {
    throw new Error('Azure Foundry resource endpoint (API URL) is required');
  }
  const parsed = new URL(raw);
  let pathname = parsed.pathname.replace(/\/+$/, '');
  // Strip accidental API sub-paths if the user pasted a full endpoint URL.
  pathname = pathname.replace(
    /\/(openai\/v1|openai|mai\/v1|mai|anthropic\/v1\/messages|anthropic\/v1|anthropic|models|providers\/blackforestlabs\/v1.*)$/i,
    '',
  );
  return `${parsed.origin}${pathname}`.replace(/\/+$/, '');
}

export function azureFoundryOpenAIBaseUrl(apiUrl?: string | null): string {
  return `${normalizeAzureFoundryOrigin(apiUrl)}/openai/v1`;
}

export function azureFoundryMaiBaseUrl(apiUrl?: string | null): string {
  return `${normalizeAzureFoundryOrigin(apiUrl)}/mai/v1`;
}

export function azureFoundryAnthropicBaseUrl(apiUrl?: string | null): string {
  return `${normalizeAzureFoundryOrigin(apiUrl)}/anthropic`;
}

export function azureFoundryBflUrl(apiUrl: string | null | undefined, modelPath: string): string {
  const origin = normalizeAzureFoundryOrigin(apiUrl);
  return `${origin}/providers/blackforestlabs/v1/${modelPath}?api-version=preview`;
}

export function azureFoundryAuthHeaders(apiKey: string): Record<string, string> {
  return {
    'api-key': apiKey,
    Authorization: `Bearer ${apiKey}`,
  };
}
