import { APIMART_TEXT_MODELS } from '../../../src/lib/apimart-models';
import { apimartBaseUrl } from '../../utils/apimart';
import { sanitizeSchemaForGemini } from './google';
import { OpenAIChatProvider } from './openai';
import { toolParametersJsonSchema } from './types';
import type { ChatRequest, ChatResponse } from './types';

const GEMINI_MODEL_PATTERN = /(?:^|\/)(?:gemini|gemma)/i;

/** APIMart's unified Chat Completions endpoint also handles assistant tools. */
export class APIMartChatProvider extends OpenAIChatProvider {
  constructor(apiKey: string, apiUrl?: string) {
    super(apiKey, apimartBaseUrl(apiUrl));
  }

  protected formatToolParameters(
    tool: Parameters<typeof toolParametersJsonSchema>[0],
    modelId: string,
  ): Record<string, unknown> {
    const schema = toolParametersJsonSchema(tool);
    return GEMINI_MODEL_PATTERN.test(modelId) ? sanitizeSchemaForGemini(schema) : schema;
  }

  async chat(req: ChatRequest): Promise<ChatResponse> {
    const model = APIMART_TEXT_MODELS.find((m) => m.modelId === req.modelId);
    if (model?.options.supportsReferenceImages === false && req.messages.some((m) => m.role === 'user' && m.images?.length)) {
      throw new Error(`APIMart ${req.modelId} does not support reference images`);
    }
    return super.chat({ ...req, temperature: model?.options.temperatures?.length ? req.temperature : undefined });
  }
}
