import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { TextGenerator, TextGenerateRequest, TextGenerateResult } from './text-generator';
import { azureFoundryAnthropicBaseUrl, azureFoundryOpenAIBaseUrl } from '../utils/azure-foundry';

export class AzureFoundryTextGenerator extends TextGenerator {
  constructor(private apiKey: string, private apiUrl?: string) {
    super();
  }

  async generate(req: TextGenerateRequest): Promise<TextGenerateResult> {
    const endpoint = req.apiUrl || this.apiUrl;
    const deploymentId = req.modelId;
    if (!deploymentId) {
      return { ok: false, error: 'No deployment ID configured for this Azure Foundry text model' };
    }

    if (req.modelVariant === 'anthropic') {
      return this.generateAnthropic(endpoint, deploymentId, req);
    }
    return this.generateOpenAI(endpoint, deploymentId, req);
  }

  private async generateOpenAI(
    endpoint: string | undefined,
    deploymentId: string,
    req: TextGenerateRequest,
  ): Promise<TextGenerateResult> {
    try {
      const client = new OpenAI({
        apiKey: this.apiKey,
        baseURL: azureFoundryOpenAIBaseUrl(endpoint),
        defaultHeaders: { 'api-key': this.apiKey },
      });

      const { prompt, systemPrompt, temperature = 0.7, maxTokens = 2048, refImagesBase64 } = req;
      const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [];
      if (systemPrompt) {
        messages.push({ role: 'system', content: systemPrompt });
      }
      if (refImagesBase64 && refImagesBase64.length > 0) {
        const content: OpenAI.Chat.ChatCompletionContentPart[] = refImagesBase64.map((base64) => ({
          type: 'image_url',
          image_url: { url: `data:image/png;base64,${base64}` },
        }));
        content.push({ type: 'text', text: prompt });
        messages.push({ role: 'user', content });
      } else {
        messages.push({ role: 'user', content: prompt });
      }

      const supportsTemperature = !/^(gpt-6|kimi-k3\.1-pro|o[1-9])/i.test(deploymentId);
      const usesCompletionTokens = /^(gpt-[56]|o[1-9])/i.test(deploymentId);

      const response = await client.chat.completions.create({
        model: deploymentId,
        messages,
        ...(supportsTemperature ? { temperature } : {}),
        ...(usesCompletionTokens ? { max_completion_tokens: maxTokens } : { max_tokens: maxTokens }),
      });

      const choice = response.choices[0];
      if (!choice) return { ok: false, error: 'No choices in response' };
      const text = choice.message?.content;
      if (!text) return { ok: false, error: 'Empty text response from model' };
      return { ok: true, text };
    } catch (e: any) {
      console.error('[AzureFoundryTextGenerator:OpenAI] Error:', e);
      return { ok: false, error: e?.message || 'Azure Foundry text generation failed' };
    }
  }

  private async generateAnthropic(
    endpoint: string | undefined,
    deploymentId: string,
    req: TextGenerateRequest,
  ): Promise<TextGenerateResult> {
    try {
      const client = new Anthropic({
        apiKey: this.apiKey,
        baseURL: azureFoundryAnthropicBaseUrl(endpoint),
        defaultHeaders: { 'api-key': this.apiKey },
      });

      const { prompt, systemPrompt, maxTokens = 2048, refImagesBase64 } = req;
      const contentParts: Anthropic.ContentBlockParam[] = [];
      if (refImagesBase64 && refImagesBase64.length > 0) {
        for (const base64 of refImagesBase64) {
          contentParts.push({
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: base64 },
          });
        }
      }
      contentParts.push({ type: 'text', text: prompt });

      const response = await client.messages.create({
        model: deploymentId,
        max_tokens: maxTokens,
        ...(systemPrompt ? { system: systemPrompt } : {}),
        messages: [{ role: 'user', content: contentParts }],
      });

      const textBlock = response.content.find((b) => b.type === 'text');
      if (!textBlock || textBlock.type !== 'text') {
        return { ok: false, error: 'No text content in response' };
      }
      return { ok: true, text: textBlock.text };
    } catch (e: any) {
      console.error('[AzureFoundryTextGenerator:Anthropic] Error:', e);
      return { ok: false, error: e?.message || 'Azure Foundry Claude text generation failed' };
    }
  }
}
