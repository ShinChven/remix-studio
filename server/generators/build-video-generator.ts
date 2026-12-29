import { APIMartVideoGenerator } from './apimart-video-generator';
import { AzureFoundryVideoGenerator } from './azure-foundry-video-generator';
import type { ProviderType } from '../../src/types';
import { VideoGenerator } from './video-generator';
import { GoogleAIVideoGenerator } from './google-ai-video-generator';
import { VertexAIVideoGenerator } from './vertex-ai-video-generator';
import { GrokVideoGenerator } from './grok-video-generator';
import { BytePlusVideoGenerator } from './byteplus-video-generator';
import { KlingAIVideoGenerator } from './kling-ai-video-generator';
import { RunningHubVideoGenerator } from './running-hub-video-generator';
import { ReplicateVideoGenerator } from './replicate-video-generator';
import { MiniMaxVideoGenerator } from './minimax-video-generator';
import { assertSafeProviderApiUrl } from '../utils/url-safety';

/**
 * Instantiate the correct video generator for a given provider type and credentials.
 * Sora was retired with the OpenAI video API, so OpenAI no longer generates video.
 */
export function buildVideoGenerator(
  type: ProviderType,
  apiKey: string,
  apiUrl?: string | null,
  apiSecret?: string | null
): VideoGenerator {
  const safeApiUrl = assertSafeProviderApiUrl(type, apiUrl);

  switch (type) {
    case 'APIMart':
      return new APIMartVideoGenerator(apiKey, safeApiUrl);
    case 'AzureFoundry':
      return new AzureFoundryVideoGenerator(apiKey, safeApiUrl);
    case 'GoogleAI':
      return new GoogleAIVideoGenerator(apiKey, safeApiUrl);
    case 'VertexAI':
      return new VertexAIVideoGenerator(apiKey, safeApiUrl);
    case 'OpenAI':
      throw new Error(`Provider type 'OpenAI' does not support video generation`);
    case 'Grok':
      return new GrokVideoGenerator(apiKey, safeApiUrl);
    case 'RunningHub':
      return new RunningHubVideoGenerator(apiKey, safeApiUrl);
    case 'KlingAI':
      return new KlingAIVideoGenerator(apiKey, apiSecret || '', safeApiUrl);
    case 'Claude':
      throw new Error(`Provider type 'Claude' does not support video generation`);
    case 'BytePlus':
      return new BytePlusVideoGenerator(apiKey, safeApiUrl);
    case 'Replicate':
      return new ReplicateVideoGenerator(apiKey, safeApiUrl);
    case 'MiniMax':
      return new MiniMaxVideoGenerator(apiKey, safeApiUrl);
    case 'RemixRunner':
      throw new Error('Remix Runner jobs run through the runner queue');
    case 'BlackForestLabs':
      throw new Error(`Provider type 'BlackForestLabs' does not support video generation`);
    case 'Alibabacloud':
      throw new Error(`Provider type 'Alibabacloud' does not support video generation`);
    case 'Kimi':
    case 'OpenRouter':
      throw new Error(`Provider type '${type}' does not support video generation`);
    default:
      throw new Error(`Unknown provider type: ${type}`);
  }
}
