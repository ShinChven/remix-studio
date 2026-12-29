import { APIMartAudioGenerator } from './apimart-audio-generator';
import { AzureFoundryAudioGenerator } from './azure-foundry-audio-generator';
import type { ProviderType } from '../../src/types';
import { AudioGenerator } from './audio-generator';
import { GoogleAIAudioGenerator } from './google-ai-audio-generator';
import { VertexAIAudioGenerator } from './vertex-ai-audio-generator';
import { MiniMaxAudioGenerator } from './minimax-audio-generator';
import { assertSafeProviderApiUrl } from '../utils/url-safety';

export function buildAudioGenerator(
  type: ProviderType,
  apiKey: string,
  apiUrl?: string | null
): AudioGenerator {
  const safeApiUrl = assertSafeProviderApiUrl(type, apiUrl);

  switch (type) {
    case 'APIMart':
      return new APIMartAudioGenerator(apiKey, safeApiUrl);
    case 'AzureFoundry':
      return new AzureFoundryAudioGenerator(apiKey, safeApiUrl);
    case 'GoogleAI':
      return new GoogleAIAudioGenerator(apiKey, safeApiUrl);
    case 'VertexAI':
      return new VertexAIAudioGenerator(apiKey, safeApiUrl);
    case 'MiniMax':
      return new MiniMaxAudioGenerator(apiKey, safeApiUrl);
    case 'RunningHub':
    case 'KlingAI':
    case 'OpenAI':
    case 'Grok':
    case 'Claude':
    case 'BytePlus':
    case 'Replicate':
    case 'BlackForestLabs':
    case 'RemixRunner':
    case 'Alibabacloud':
    case 'Kimi':
    case 'OpenRouter':
      throw new Error(`Provider type '${type}' does not support audio generation`);
    default:
      throw new Error(`Provider type '${type}' does not support audio generation`);
  }
}
