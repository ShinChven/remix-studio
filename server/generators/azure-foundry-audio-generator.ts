import { AudioGenerator, AudioGenerateRequest, AudioGenerateResult } from './audio-generator';
import { azureFoundryAuthHeaders, azureFoundryOpenAIBaseUrl } from '../utils/azure-foundry';

const FORMAT_MIME: Record<string, string> = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  aac: 'audio/aac',
};

export class AzureFoundryAudioGenerator extends AudioGenerator {
  constructor(private apiKey: string, private apiUrl?: string) {
    super();
  }

  async generate(req: AudioGenerateRequest): Promise<AudioGenerateResult> {
    const endpoint = req.apiUrl || this.apiUrl;
    const deploymentId = req.modelId;
    if (!deploymentId) {
      return { ok: false, error: 'No deployment ID configured for this Azure Foundry audio model' };
    }

    try {
      const baseUrl = azureFoundryOpenAIBaseUrl(endpoint);
      const ttsConfig = req.audioConfig.kind === 'remix-audio-tts' ? req.audioConfig : undefined;
      const voice = ttsConfig?.speakers[0]?.voice || 'alloy';
      const responseFormat = req.outputFormat || 'mp3';

      const payload: Record<string, unknown> = {
        model: deploymentId,
        input: req.prompt,
        voice,
        response_format: responseFormat,
      };

      const res = await fetch(`${baseUrl}/audio/speech`, {
        method: 'POST',
        headers: {
          ...azureFoundryAuthHeaders(this.apiKey),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        return { ok: false, error: `Azure Foundry TTS failed (${res.status}): ${errText}` };
      }

      const audioBytes = Buffer.from(await res.arrayBuffer());
      const mimeType = FORMAT_MIME[responseFormat] || 'audio/mpeg';
      return { ok: true, audioBytes, mimeType };
    } catch (e: any) {
      console.error('[AzureFoundryAudioGenerator] Error:', e);
      return { ok: false, error: e?.message || 'Azure Foundry audio generation failed' };
    }
  }
}
