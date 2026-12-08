import {
  VideoGenerator,
  VideoGenerateRequest,
  VideoGenerateResult,
  VideoCheckStatusResult,
} from './video-generator';
import { azureFoundryAuthHeaders, azureFoundryOpenAIBaseUrl } from '../utils/azure-foundry';

const VIDEO_API_VERSION = 'preview';

function resolveVideoDimensions(aspectRatio?: string, resolution?: string): { width: number; height: number } {
  const is1080 = resolution === '1080p';
  switch (aspectRatio) {
    case '9:16':
      return is1080 ? { width: 1080, height: 1920 } : { width: 720, height: 1280 };
    case '1:1':
      return is1080 ? { width: 1080, height: 1080 } : { width: 720, height: 720 };
    case '16:9':
    default:
      return is1080 ? { width: 1920, height: 1080 } : { width: 1280, height: 720 };
  }
}

export class AzureFoundryVideoGenerator extends VideoGenerator {
  constructor(private apiKey: string, private apiUrl?: string) {
    super();
  }

  async generate(req: VideoGenerateRequest): Promise<VideoGenerateResult> {
    const endpoint = req.apiUrl || this.apiUrl;
    const deploymentId = req.modelId;
    if (!deploymentId) {
      return { ok: false, error: 'No deployment ID configured for this Azure Foundry video model' };
    }

    try {
      const baseUrl = azureFoundryOpenAIBaseUrl(endpoint);
      const url = `${baseUrl}/video/generations/jobs?api-version=${VIDEO_API_VERSION}`;
      const { width, height } = resolveVideoDimensions(req.aspectRatio, req.resolution);
      const duration = req.duration ?? 5;

      let res: Response;
      if (req.refImagesBase64 && req.refImagesBase64.length > 0) {
        const form = new FormData();
        form.append('model', deploymentId);
        form.append('prompt', req.prompt);
        form.append('width', String(width));
        form.append('height', String(height));
        form.append('n_seconds', String(duration));
        form.append('n_variants', '1');
        const blob = new Blob([Buffer.from(req.refImagesBase64[0], 'base64')], { type: 'image/png' });
        form.append('files', blob, 'reference.png');
        form.append(
          'inpaint_items',
          JSON.stringify([
            {
              frame_index: 0,
              type: 'image',
              file_name: 'reference.png',
              crop_bounds: { left_fraction: 0, top_fraction: 0, right_fraction: 1, bottom_fraction: 1 },
            },
          ]),
        );

        res = await fetch(url, {
          method: 'POST',
          headers: azureFoundryAuthHeaders(this.apiKey),
          body: form,
        });
      } else {
        res = await fetch(url, {
          method: 'POST',
          headers: {
            ...azureFoundryAuthHeaders(this.apiKey),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: deploymentId,
            prompt: req.prompt,
            width,
            height,
            n_seconds: String(duration),
            n_variants: '1',
          }),
        });
      }

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        return { ok: false, error: `Azure Foundry video generation failed (${res.status}): ${errText}` };
      }

      const json: any = await res.json();
      const jobId = json?.id;
      if (!jobId) {
        return { ok: false, error: 'Azure Foundry video API did not return a job ID' };
      }
      return { ok: true, status: 'processing', taskId: jobId };
    } catch (e: any) {
      console.error('[AzureFoundryVideoGenerator] generate error:', e);
      return { ok: false, error: e?.message || 'Azure Foundry video generation failed' };
    }
  }

  async checkStatus(taskId: string): Promise<VideoCheckStatusResult> {
    try {
      const baseUrl = azureFoundryOpenAIBaseUrl(this.apiUrl);
      const statusUrl = `${baseUrl}/video/generations/jobs/${encodeURIComponent(taskId)}?api-version=${VIDEO_API_VERSION}`;
      const res = await fetch(statusUrl, {
        headers: azureFoundryAuthHeaders(this.apiKey),
      });

      if (!res.ok) {
        // 5xx and rate limits are transient; keep polling
        if (res.status >= 500 || res.status === 429) {
          return { status: 'processing' };
        }
        const errText = await res.text().catch(() => '');
        return { status: 'failed', error: `Azure Foundry video status error (${res.status}): ${errText}` };
      }

      const json: any = await res.json();
      const state = String(json?.status || '').toLowerCase();

      if (state === 'failed' || state === 'cancelled') {
        const reason = json?.failure_reason || json?.error?.message || `Video job ${state}`;
        return { status: 'failed', error: String(reason) };
      }

      if (state === 'succeeded' || state === 'completed') {
        const generationId = json?.generations?.[0]?.id;
        if (!generationId) {
          return { status: 'failed', error: 'Azure Foundry video job succeeded without a generation ID' };
        }
        const contentUrl = `${baseUrl}/video/generations/${encodeURIComponent(generationId)}/content/video?api-version=${VIDEO_API_VERSION}`;
        const videoRes = await fetch(contentUrl, {
          headers: azureFoundryAuthHeaders(this.apiKey),
        });
        if (!videoRes.ok) {
          if (videoRes.status >= 500 || videoRes.status === 429) {
            return { status: 'processing' };
          }
          return { status: 'failed', error: `Failed to download Azure Foundry video (${videoRes.status})` };
        }
        const videoBytes = Buffer.from(await videoRes.arrayBuffer());
        return { status: 'completed', videoBytes, mimeType: 'video/mp4' };
      }

      return { status: 'processing' };
    } catch (e: any) {
      // Transient network / parse errors must return 'processing' rather than throw.
      console.warn('[AzureFoundryVideoGenerator] checkStatus transient error:', e?.message || e);
      return { status: 'processing' };
    }
  }
}
