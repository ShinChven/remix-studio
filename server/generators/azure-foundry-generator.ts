import OpenAI, { toFile } from 'openai';
import { ImageGenerator, GenerateRequest, GenerateResult } from './image-generator';
import {
  azureFoundryAuthHeaders,
  azureFoundryBflUrl,
  azureFoundryMaiBaseUrl,
  azureFoundryOpenAIBaseUrl,
} from '../utils/azure-foundry';

const ASPECT_RATIO_DIMENSIONS: Record<string, { width: number; height: number }> = {
  '1:1': { width: 1024, height: 1024 },
  '16:9': { width: 1344, height: 768 },
  '9:16': { width: 768, height: 1344 },
  '3:2': { width: 1216, height: 832 },
  '2:3': { width: 832, height: 1216 },
  '4:3': { width: 1152, height: 896 },
  '3:4': { width: 896, height: 1152 },
};

function parseDimensions(aspectRatio?: string): { width: number; height: number } {
  if (!aspectRatio || aspectRatio === 'auto') return { width: 1024, height: 1024 };
  if (ASPECT_RATIO_DIMENSIONS[aspectRatio]) return ASPECT_RATIO_DIMENSIONS[aspectRatio];
  const match = aspectRatio.match(/^(\d+)\s*[x×]\s*(\d+)$/i);
  if (match) {
    return { width: Number(match[1]), height: Number(match[2]) };
  }
  return { width: 1024, height: 1024 };
}

function resolveOutputFormat(format?: string): 'png' | 'jpeg' | 'webp' | undefined {
  if (!format) return undefined;
  const f = format.toLowerCase();
  if (f === 'jpg' || f === 'jpeg') return 'jpeg';
  if (f === 'png' || f === 'webp') return f;
  return undefined;
}

async function extractImageBytes(item: { b64_json?: string; url?: string } | undefined): Promise<GenerateResult> {
  if (!item) return { ok: false, error: 'No image data returned from Azure Foundry' };
  if (item.b64_json) {
    return { ok: true, imageBytes: Buffer.from(item.b64_json, 'base64') };
  }
  if (item.url) {
    const res = await fetch(item.url);
    if (!res.ok) return { ok: false, error: `Failed to download generated image: HTTP ${res.status}` };
    const buf = Buffer.from(await res.arrayBuffer());
    return { ok: true, imageBytes: buf };
  }
  return { ok: false, error: 'Azure Foundry response contained neither b64_json nor url' };
}

export class AzureFoundryGenerator extends ImageGenerator {
  constructor(private apiKey: string, private apiUrl?: string) {
    super();
  }

  async generate(req: GenerateRequest): Promise<GenerateResult> {
    const endpoint = req.apiUrl || this.apiUrl;
    const deploymentId = req.modelId;
    if (!deploymentId) {
      return { ok: false, error: 'No deployment ID configured for this Azure Foundry image model' };
    }

    try {
      const variant = req.modelVariant || 'openai';
      if (variant === 'mai') {
        return await this.generateMaiImage(endpoint, deploymentId, req);
      }
      if (variant === 'bfl-flux-2-pro' || variant === 'bfl-flux-2-flex') {
        const modelPath = variant === 'bfl-flux-2-flex' ? 'flux-2-flex' : 'flux-2-pro';
        return await this.generateBflImage(endpoint, deploymentId, modelPath, req);
      }
      return await this.generateOpenAIImage(endpoint, deploymentId, req);
    } catch (e: any) {
      console.error('[AzureFoundryGenerator] Error:', e);
      return { ok: false, error: e?.message || 'Azure Foundry image generation failed' };
    }
  }

  private async generateOpenAIImage(
    endpoint: string | undefined,
    deploymentId: string,
    req: GenerateRequest,
  ): Promise<GenerateResult> {
    const baseURL = azureFoundryOpenAIBaseUrl(endpoint);
    const client = new OpenAI({
      apiKey: this.apiKey,
      baseURL,
      defaultHeaders: { 'api-key': this.apiKey },
    });

    const params: Record<string, unknown> = {};
    if (req.aspectRatio && req.aspectRatio !== 'auto') params.size = req.aspectRatio;
    if (req.imageSize && req.imageSize !== 'auto') params.quality = req.imageSize;
    if (req.background && req.background !== 'auto') params.background = req.background;
    const outputFormat = resolveOutputFormat(req.format);
    if (outputFormat) params.output_format = outputFormat;

    if (req.refImagesBase64 && req.refImagesBase64.length > 0) {
      const files = await Promise.all(
        req.refImagesBase64.map((b64, idx) =>
          toFile(Buffer.from(b64, 'base64'), `ref-${idx}.png`, { type: 'image/png' }),
        ),
      );
      const response = await client.images.edit({
        model: deploymentId,
        prompt: req.prompt,
        image: files.length === 1 ? files[0] : files,
        n: 1,
        ...params,
      } as any);
      return extractImageBytes(response.data?.[0]);
    }

    const response = await client.images.generate({
      model: deploymentId,
      prompt: req.prompt,
      n: 1,
      ...params,
    } as any);
    return extractImageBytes(response.data?.[0]);
  }

  private async generateMaiImage(
    endpoint: string | undefined,
    deploymentId: string,
    req: GenerateRequest,
  ): Promise<GenerateResult> {
    const baseUrl = azureFoundryMaiBaseUrl(endpoint);
    const headers = azureFoundryAuthHeaders(this.apiKey);

    if (req.refImagesBase64 && req.refImagesBase64.length > 0) {
      const form = new FormData();
      form.append('model', deploymentId);
      form.append('prompt', req.prompt);
      if (req.aspectRatio && req.aspectRatio !== 'auto') form.append('size', req.aspectRatio);
      if (req.imageSize && req.imageSize !== 'auto') form.append('quality', req.imageSize);
      const outputFormat = resolveOutputFormat(req.format);
      if (outputFormat) form.append('output_format', outputFormat);
      req.refImagesBase64.forEach((b64, idx) => {
        const blob = new Blob([Buffer.from(b64, 'base64')], { type: 'image/png' });
        form.append('image', blob, `ref-${idx}.png`);
      });

      const res = await fetch(`${baseUrl}/images/edits`, {
        method: 'POST',
        headers,
        body: form,
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        return { ok: false, error: `Azure Foundry MAI-Image edit failed (${res.status}): ${errText}` };
      }
      const json: any = await res.json();
      return extractImageBytes(json?.data?.[0]);
    }

    const payload: Record<string, unknown> = {
      model: deploymentId,
      prompt: req.prompt,
      n: 1,
    };
    if (req.aspectRatio && req.aspectRatio !== 'auto') payload.size = req.aspectRatio;
    if (req.imageSize && req.imageSize !== 'auto') payload.quality = req.imageSize;
    const outputFormat = resolveOutputFormat(req.format);
    if (outputFormat) payload.output_format = outputFormat;

    const res = await fetch(`${baseUrl}/images/generations`, {
      method: 'POST',
      headers: {
        ...headers,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      return { ok: false, error: `Azure Foundry MAI-Image generation failed (${res.status}): ${errText}` };
    }
    const json: any = await res.json();
    return extractImageBytes(json?.data?.[0]);
  }

  private async generateBflImage(
    endpoint: string | undefined,
    deploymentId: string,
    modelPath: string,
    req: GenerateRequest,
  ): Promise<GenerateResult> {
    const url = azureFoundryBflUrl(endpoint, modelPath);
    const { width, height } = parseDimensions(req.aspectRatio);
    const outputFormat = resolveOutputFormat(req.format) ?? 'png';

    const payload: Record<string, unknown> = {
      model: deploymentId,
      prompt: req.prompt,
      width,
      height,
      output_format: outputFormat,
    };
    if (req.seed !== undefined) payload.seed = req.seed;
    if (req.steps !== undefined) payload.steps = req.steps;
    if (req.guidance !== undefined) payload.guidance = req.guidance;
    if (req.refImagesBase64 && req.refImagesBase64.length > 0) {
      payload.input_image = req.refImagesBase64[0];
    }

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        ...azureFoundryAuthHeaders(this.apiKey),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      return { ok: false, error: `Azure Foundry FLUX generation failed (${res.status}): ${errText}` };
    }
    const json: any = await res.json();
    return extractImageBytes(json?.data?.[0] ?? (json?.b64_json || json?.url ? json : undefined));
  }
}
