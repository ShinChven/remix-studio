import { NANO_BANANA_3_MODEL_ID } from '../../src/types';
import { nanoBanana3Background } from '../utils/gemini';
import { detectImageMimeType } from '../utils/image-utils';
import { ImageGenerator, GenerateRequest, GenerateResult } from './image-generator';

const DEFAULT_API_URL =
  'https://generativelanguage.googleapis.com/v1beta/models/gemini-nano-banana-2.1:generateContent';

export class GoogleAIGenerator extends ImageGenerator {
  private apiKey: string;
  private apiUrl: string;

  constructor(apiKey: string, apiUrl?: string) {
    super();
    this.apiKey = apiKey;
    this.apiUrl = apiUrl || DEFAULT_API_URL;
  }

  async generate(req: GenerateRequest): Promise<GenerateResult> {
    const { prompt, aspectRatio = '2:3', imageSize = '1K', refImagesBase64, modelId, apiUrl: reqApiUrl } = req;
    const model = modelId || 'gemini-nano-banana-2.1';
    const isNanoBanana3 = model === NANO_BANANA_3_MODEL_ID;
    let actualApiUrl = reqApiUrl;

    if (!actualApiUrl) {
      if (this.apiUrl && this.apiUrl !== DEFAULT_API_URL) {
        if (this.apiUrl.includes('/models/')) {
          // Replace hardcoded model in the URL if present
          actualApiUrl = this.apiUrl.replace(/\/models\/[^:/]+/, `/models/${model}`);
        } else {
          // Treat as base URL and append standard path
          const base = this.apiUrl.endsWith('/') ? this.apiUrl.slice(0, -1) : this.apiUrl;
          actualApiUrl = `${base}/v1beta/models/${model}:generateContent`;
        }
      } else {
        actualApiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
      }
    }

    const parts: object[] = [{ text: prompt }];
    if (refImagesBase64 && refImagesBase64.length > 0) {
      for (const base64 of refImagesBase64) {
        parts.push({ inline_data: { mime_type: detectImageMimeType(base64), data: base64 } });
      }
    }

    try {
      const background = isNanoBanana3 ? nanoBanana3Background(req.background, req.format) : undefined;
      const res = await fetch(`${actualApiUrl}${actualApiUrl.includes('?') ? '&' : '?'}key=${this.apiKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts }],
          generationConfig: {
            responseModalities: ['IMAGE'],
            imageConfig: { aspectRatio, imageSize, background },
          },
        }),
        signal: isNanoBanana3 ? AbortSignal.timeout(300_000) : undefined,
      });

      if (!res.ok) {
        const text = await res.text();
        return { ok: false, error: `HTTP ${res.status}: ${text}` };
      }

      const result: any = await res.json();

      if (result.promptFeedback?.blockReason) {
        return { ok: false, error: `Prompt blocked: ${result.promptFeedback.blockReason}` };
      }

      const candidate = result.candidates?.[0];
      if (!candidate) return { ok: false, error: 'No candidates in response' };

      const finishReason = candidate.finishReason;
      if (finishReason && finishReason !== 'STOP') {
        return { ok: false, error: `Finish reason: ${finishReason}` };
      }

      const imagePart = candidate.content?.parts?.find((p: any) => !p.thought && p.inlineData?.data);
      if (!imagePart) return { ok: false, error: 'No image data in response' };

      return { ok: true, imageBytes: Buffer.from(imagePart.inlineData.data, 'base64') };
    } catch (e: any) {
      return { ok: false, error: `${e?.name || 'Error'}: ${e?.message}` };
    }
  }
}
