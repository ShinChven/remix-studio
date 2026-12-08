import { OpenAIChatProvider } from './openai';
import { normalizeOpenRouterBaseUrl, openRouterDefaultHeaders } from '../../generators/openrouter-generator';

/**
 * OpenRouter assistant chat adapter.
 * Uses OpenRouter's OpenAI-compatible Chat Completions endpoint with
 * Remix Studio's attribution headers.
 */
export class OpenRouterChatProvider extends OpenAIChatProvider {
  constructor(apiKey: string, apiUrl?: string) {
    super(apiKey, normalizeOpenRouterBaseUrl(apiUrl), openRouterDefaultHeaders());
  }
}
