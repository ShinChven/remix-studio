import { detectImageMimeType } from '../utils/image-utils';
import { ImageGenerator, GenerateRequest, GenerateResult } from './image-generator';

export const OPENROUTER_DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1';

export function normalizeOpenRouterBaseUrl(apiUrl?: string | null): string {
  const raw = (apiUrl || '').trim();
  if (!raw) return OPENROUTER_DEFAULT_BASE_URL;
  const trimmed = raw.replace(/\/+$/, '');
  if (/\/api\/v1$/i.test(trimmed) || /\/v1$/i.test(trimmed)) return trimmed;
  return `${trimmed}/api/v1`;
}

export function openRouterDefaultHeaders(): Record<string, string> {
  return {
    'HTTP-Referer': process.env.APP_URL || 'http://localhost:3000',
    'X-Title': 'Remix Studio',
  };
}

function decodeDataUrl(dataUrl: string): Buffer | null {
  const match = dataUrl.match(/^data:image\/[^;]+;base64,(.+)$/i);
  if (!match) return null;
  return Buffer.from(match[1], 'base64');
}

export class OpenRouterGenerator extends ImageGenerator {
  constructor(private apiKey: string, private apiUrl?: string) {
    super();
  }

  async generate(req: GenerateRequest): Promise<GenerateResult> {
    const model = req.modelId;
    if (!model) {
      return { ok: false, error: 'No OpenRouter model ID configured' };
    }

    try {
      const baseUrl = normalizeOpenRouterBaseUrl(req.apiUrl || this.apiUrl);
      const content: any[] = [];
      if (req.refImagesBase64 && req.refImagesBase64.length > 0) {
        for (const b64 of req.refImagesBase64) {
          content.push({
            type: 'image_url',
            image_url: { url: `data:${detectImageMimeType(b64)};base64,${b64}` },
          });
        }
      }
      content.push({ type: 'text', text: req.prompt });

      const imageConfig: Record<string, string> = {};
      if (req.aspectRatio && req.aspectRatio !== 'auto') imageConfig.aspect_ratio = req.aspectRatio;
      if (req.imageSize && req.imageSize !== 'auto') imageConfig.image_size = req.imageSize;

      const payload: Record<string, unknown> = {
        model,
        messages: [{ role: 'user', content }],
        modalities: ['image', 'text'],
        ...(Object.keys(imageConfig).length > 0 ? { image_config: imageConfig } : {}),
      };

      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
          ...openRouterDefaultHeaders(),
        },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        return { ok: false, error: `OpenRouter image generation failed (${res.status}): ${errText}` };
      }

      const json: any = await res.json();
      const message = json?.choices?.[0]?.message;
      const imageEntry = message?.images?.[0];
      const imageUrl: string | undefined =
        imageEntry?.image_url?.url ||
        imageEntry?.url ||
        (typeof imageEntry === 'string' ? imageEntry : undefined);

      if (!imageUrl) {
        return { ok: false, error: 'OpenRouter response did not contain a generated image' };
      }

      const decoded = decodeDataUrl(imageUrl);
      if (decoded) {
        return { ok: true, imageBytes: decoded };
      }

      const imgRes = await fetch(imageUrl);
      if (!imgRes.ok) {
        return { ok: false, error: `Failed to download OpenRouter image (${imgRes.status})` };
      }
      return { ok: true, imageBytes: Buffer.from(await imgRes.arrayBuffer()) };
    } catch (e: any) {
      console.error('[OpenRouterGenerator] Error:', e);
      return { ok: false, error: e?.message || 'OpenRouter image generation failed' };
    }
  }
}
