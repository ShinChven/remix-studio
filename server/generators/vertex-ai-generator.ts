import { NANO_BANANA_3_MODEL_ID } from '../../src/types';
import { nanoBanana3Background } from '../utils/gemini';
import { detectImageMimeType } from '../utils/image-utils';
import { VertexProjectClient, vertexProjectRoot } from '../utils/vertex-project';
import { ImageGenerator, GenerateRequest, GenerateResult } from './image-generator';

const DEFAULT_ENDPOINT = 'aiplatform.googleapis.com';
const DEFAULT_MODEL = 'gemini-nano-banana-2.1';

export class VertexAIGenerator extends ImageGenerator {
  private apiKey: string;
  private apiUrl: string;

  constructor(apiKey: string, apiUrl?: string) {
    super();
    this.apiKey = apiKey;
    this.apiUrl =
      apiUrl || `https://${DEFAULT_ENDPOINT}/v1/publishers/google/models/${DEFAULT_MODEL}:generateContent`;
  }

  async generate(req: GenerateRequest): Promise<GenerateResult> {
    const { prompt, aspectRatio = '2:3', imageSize = '1K', refImagesBase64, modelId, apiUrl: reqApiUrl } = req;
    const model = modelId || DEFAULT_MODEL;
    const isNanoBanana3 = model === NANO_BANANA_3_MODEL_ID;
    let actualApiUrl = reqApiUrl;

    if (!actualApiUrl) {
      if (this.apiUrl && !this.apiUrl.includes(DEFAULT_ENDPOINT)) {
        if (this.apiUrl.includes('/models/')) {
          // Replace hardcoded model in the URL if present
          actualApiUrl = this.apiUrl.replace(/\/models\/[^:/]+/, `/models/${model}`);
        } else {
          // Treat as base URL and append standard path
          const base = this.apiUrl.endsWith('/') ? this.apiUrl.slice(0, -1) : this.apiUrl;
          actualApiUrl = `${base}/v1/publishers/google/models/${model}:generateContent`;
        }
      } else {
        actualApiUrl = `https://${DEFAULT_ENDPOINT}/v1/publishers/google/models/${model}:generateContent`;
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
      const payload = {
        contents: [{ role: 'user', parts }],
        generationConfig: {
          responseModalities: ['IMAGE'],
          imageConfig: {
            aspectRatio,
            imageSize,
            background,
            imageOutputOptions: { mimeType: 'image/png' },
            ...(!isNanoBanana3 && { personGeneration: 'ALLOW_ALL' }),
          },
        },
      };

      let res: Response;
      if (isNanoBanana3) {
        const root = vertexProjectRoot(reqApiUrl || this.apiUrl);
        if (!root?.endsWith('/locations/global') || this.apiKey.trim().startsWith('AIza')) {
          return { ok: false, error: 'Nano Banana 3 requires a Vertex AI project URL with /locations/global and a service account or OAuth access token' };
        }
        const project = new VertexProjectClient(this.apiKey, root);
        res = await project.post(project.modelUrl(model, 'generateContent'), payload, 300_000);
      } else {
        res = await fetch(`${actualApiUrl}${actualApiUrl.includes('?') ? '&' : '?'}key=${this.apiKey}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...payload,
            safetySettings: [
              { category: 'HARM_CATEGORY_HATE_SPEECH',       threshold: 'OFF' },
              { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'OFF' },
              { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'OFF' },
              { category: 'HARM_CATEGORY_HARASSMENT',        threshold: 'OFF' },
            ],
          }),
        });
      }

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
