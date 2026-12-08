import { ChatProvider, ChatRequest, ChatResponse } from './types';
import { OpenAIChatProvider } from './openai';
import { ClaudeChatProvider } from './anthropic';
import { azureFoundryAnthropicBaseUrl, azureFoundryOpenAIBaseUrl } from '../../utils/azure-foundry';

/**
 * Microsoft Foundry (Azure AI Foundry) assistant chat adapter.
 * Routes Anthropic Claude deployments to `/anthropic` and OpenAI-compatible
 * deployments (GPT, DeepSeek, Grok, Kimi, Model Router) to `/openai/v1`.
 */
export class AzureFoundryChatProvider implements ChatProvider {
  private openaiProvider: OpenAIChatProvider;
  private claudeProvider: ClaudeChatProvider;

  constructor(apiKey: string, apiUrl?: string) {
    const defaultHeaders = { 'api-key': apiKey };
    this.openaiProvider = new OpenAIChatProvider(apiKey, azureFoundryOpenAIBaseUrl(apiUrl), defaultHeaders);
    this.claudeProvider = new ClaudeChatProvider(apiKey, azureFoundryAnthropicBaseUrl(apiUrl), defaultHeaders);
  }

  async chat(req: ChatRequest): Promise<ChatResponse> {
    if (req.modelVariant === 'anthropic') {
      return this.claudeProvider.chat(req);
    }
    return this.openaiProvider.chat(req);
  }
}
