import { OpenAIChatProvider } from './openai';
import { sanitizeSchemaForGemini } from './google';
import { toolParametersJsonSchema } from './types';
import { normalizeOpenRouterBaseUrl, openRouterDefaultHeaders } from '../../generators/openrouter-generator';

const GEMINI_MODEL_PATTERN = /(?:^|\/)(?:gemini|gemma)/i;

/**
 * OpenRouter assistant chat adapter.
 * Uses OpenRouter's OpenAI-compatible Chat Completions endpoint with
 * Remix Studio's attribution headers.
 */
export class OpenRouterChatProvider extends OpenAIChatProvider {
  constructor(apiKey: string, apiUrl?: string) {
    super(apiKey, normalizeOpenRouterBaseUrl(apiUrl), openRouterDefaultHeaders());
  }

  protected formatToolParameters(
    tool: Parameters<typeof toolParametersJsonSchema>[0],
    modelId: string,
  ): Record<string, unknown> {
    const schema = toolParametersJsonSchema(tool);
    return GEMINI_MODEL_PATTERN.test(modelId) ? sanitizeSchemaForGemini(schema) : schema;
  }
}
