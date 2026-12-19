import OpenAI from 'openai';
import { TextGenerator, TextGenerateRequest, TextGenerateResult } from './text-generator';
import { geminiSupportsSamplingParameters } from '../utils/gemini';
import { normalizeOpenRouterBaseUrl, openRouterDefaultHeaders } from './openrouter-generator';

export class OpenRouterTextGenerator extends TextGenerator {
  private client: OpenAI;

  constructor(private apiKey: string, private apiUrl?: string) {
    super();
    this.client = new OpenAI({
      apiKey,
      baseURL: normalizeOpenRouterBaseUrl(apiUrl),
      defaultHeaders: openRouterDefaultHeaders(),
    });
  }

  async generate(req: TextGenerateRequest): Promise<TextGenerateResult> {
    try {
      const { prompt, systemPrompt, modelId, temperature = 0.7, maxTokens = 2048, refImagesBase64 } = req;
      const model = modelId || 'openai/gpt-6.2-sol';
      const client = req.apiUrl
        ? new OpenAI({
            apiKey: this.apiKey,
            baseURL: normalizeOpenRouterBaseUrl(req.apiUrl),
            defaultHeaders: openRouterDefaultHeaders(),
          })
        : this.client;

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

      const supportsSampling = geminiSupportsSamplingParameters(model.replace(/^google\//i, ''));
      const response = await client.chat.completions.create({
        model,
        messages,
        ...(supportsSampling ? { temperature } : {}),
        max_tokens: maxTokens,
      });

      const choice = response.choices[0];
      if (!choice) return { ok: false, error: 'No choices in response' };
      const text = choice.message?.content;
      if (!text) return { ok: false, error: 'Empty text response from model' };
      return { ok: true, text };
    } catch (e: any) {
      console.error('[OpenRouterTextGenerator] Error:', e);
      return { ok: false, error: e?.message || 'OpenRouter text generation failed' };
    }
  }
}
