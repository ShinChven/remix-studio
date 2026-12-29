import { APIMartTextGenerator } from './apimart-text-generator';
import { AzureFoundryTextGenerator } from './azure-foundry-text-generator';
import { OpenRouterTextGenerator } from './openrouter-text-generator';
import type { ProviderType } from '../../src/types';
import { TextGenerator } from './text-generator';
import { GoogleAITextGenerator } from './google-ai-text-generator';
import { VertexAITextGenerator } from './vertex-ai-text-generator';
import { OpenAITextGenerator } from './openai-text-generator';
import { ClaudeTextGenerator } from './claude-text-generator';
import { GrokTextGenerator } from './grok-text-generator';
import { AlibabacloudTextGenerator } from './alibabacloud-text-generator';
import { KimiTextGenerator } from './kimi-text-generator';
import { MiniMaxTextGenerator } from './minimax-text-generator';
import { assertSafeProviderApiUrl } from '../utils/url-safety';

/**
 * Instantiate the correct text generator for a given provider type and credentials.
 * Throws if the provider type does not support text generation.
 */
export function buildTextGenerator(
  type: ProviderType,
  apiKey: string,
  apiUrl?: string | null
): TextGenerator {
  const safeApiUrl = assertSafeProviderApiUrl(type, apiUrl);

  switch (type) {
    case 'APIMart':
      return new APIMartTextGenerator(apiKey, safeApiUrl);
    case 'AzureFoundry':
      return new AzureFoundryTextGenerator(apiKey, safeApiUrl);
    case 'OpenRouter':
      return new OpenRouterTextGenerator(apiKey, safeApiUrl);
    case 'GoogleAI':
      return new GoogleAITextGenerator(apiKey, safeApiUrl);
    case 'VertexAI':
      return new VertexAITextGenerator(apiKey, safeApiUrl);
    case 'OpenAI':
      return new OpenAITextGenerator(apiKey, safeApiUrl);
    case 'Claude':
      return new ClaudeTextGenerator(apiKey, safeApiUrl);
    case 'Grok':
      return new GrokTextGenerator(apiKey, safeApiUrl);
    case 'Alibabacloud':
      return new AlibabacloudTextGenerator(apiKey, safeApiUrl);
    case 'Kimi':
      return new KimiTextGenerator(apiKey, safeApiUrl);
    case 'MiniMax':
      return new MiniMaxTextGenerator(apiKey, safeApiUrl);
    case 'RunningHub':
    case 'KlingAI':
    case 'BytePlus':
    case 'Replicate':
    case 'BlackForestLabs':
    case 'RemixRunner':
      throw new Error(`Provider type '${type}' does not support text generation`);
    default:
      throw new Error(`Provider type '${type}' does not support text generation`);
  }
}
