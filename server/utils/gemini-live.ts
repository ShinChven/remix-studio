import WebSocket from 'ws';

const DEFAULT_BASE = 'https://generativelanguage.googleapis.com';
const LIVE_PATH = '/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

/** Live API output audio: 16-bit little-endian mono PCM at 24 kHz. */
export const LIVE_OUTPUT_SAMPLE_RATE = 24_000;

export interface LiveSessionOptions {
  apiKey: string;
  apiUrl?: string;
  /** The `setup` body, without the `model` field. */
  setup: Record<string, unknown>;
  model: string;
  /** The user turn. */
  text: string;
  /** Whole-session limit. */
  timeoutMs?: number;
  /** Injected for tests. */
  createSocket?: (url: string) => LiveSocket;
}

export interface LiveSocket {
  on(event: 'open', listener: () => void): unknown;
  on(event: 'message', listener: (data: WebSocket.RawData) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  on(event: 'close', listener: (code: number, reason: Buffer) => void): unknown;
  send(data: string): void;
  close(): void;
}

export interface LiveSessionResult {
  /** 24 kHz mono 16-bit PCM. */
  pcm: Buffer;
  outputTranscript?: string;
}

export function buildLiveUrl(apiKey: string, apiUrl?: string): string {
  const url = new URL(apiUrl || DEFAULT_BASE);
  const protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';
  return `${protocol}//${url.host}${LIVE_PATH}?key=${encodeURIComponent(apiKey)}`;
}

/**
 * Runs one Live API session: sends the setup, waits for `setupComplete`,
 * sends the text as one user turn, and gathers the spoken reply and its
 * transcript until the turn completes. A `turnComplete` whose
 * `interactionStatus` is `IN_PROGRESS` means more output may follow, so the
 * session waits for the next one.
 */
export function runLiveSession(options: LiveSessionOptions): Promise<LiveSessionResult> {
  const {
    apiKey,
    apiUrl,
    setup,
    model,
    text,
    timeoutMs = 5 * 60_000,
    createSocket = (url) => new WebSocket(url) as unknown as LiveSocket,
  } = options;

  return new Promise((resolve, reject) => {
    const audio: Buffer[] = [];
    const transcript: string[] = [];
    let finished = false;

    const socket = createSocket(buildLiveUrl(apiKey, apiUrl));

    const finish = (error?: Error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      try { socket.close(); } catch { /* already closed */ }
      if (error) {
        reject(error);
        return;
      }
      const outputTranscript = transcript.join('').replace(/\s+/g, ' ').trim();
      resolve({ pcm: Buffer.concat(audio), outputTranscript: outputTranscript || undefined });
    };

    const timeout = setTimeout(() => {
      finish(new Error(`Live session timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    const send = (message: unknown) => {
      try {
        socket.send(JSON.stringify(message));
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    };

    socket.on('open', () => {
      send({ setup: { ...setup, model: model.startsWith('models/') ? model : `models/${model}` } });
    });

    socket.on('message', (data) => {
      let message: any;
      try {
        message = JSON.parse(data.toString());
      } catch {
        return;
      }

      if (message.error) {
        finish(new Error(message.error.message || JSON.stringify(message.error)));
        return;
      }

      if (message.setupComplete) {
        send({ clientContent: { turns: [{ role: 'user', parts: [{ text }] }], turnComplete: true } });
        return;
      }

      const content = message.serverContent;
      if (!content) return;

      for (const part of content.modelTurn?.parts || []) {
        const inline = part?.inlineData || part?.inline_data;
        if (typeof inline?.data === 'string' && inline.data) audio.push(Buffer.from(inline.data, 'base64'));
      }
      if (typeof content.outputTranscription?.text === 'string') transcript.push(content.outputTranscription.text);

      if (content.turnComplete && content.interactionStatus !== 'IN_PROGRESS') finish();
    });

    socket.on('error', (err) => finish(err));

    socket.on('close', (code, reason) => {
      if (finished) return;
      if (audio.length) {
        finish();
        return;
      }
      const why = reason?.toString() || 'connection closed';
      finish(new Error(`Live API closed the session (${code}): ${why}`));
    });
  });
}

/** Lists the Gemini API's prebuilt voices, following pagination. */
export async function listPrebuiltVoices(
  apiKey: string,
  apiUrl?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<LivePrebuiltVoice[]> {
  const origin = new URL(apiUrl || DEFAULT_BASE).origin;
  const voices: LivePrebuiltVoice[] = [];
  let pageToken: string | undefined;

  for (let page = 0; page < 20; page += 1) {
    const url = new URL(`${origin}/v1beta/voices`);
    url.searchParams.set('type', 'prebuilt');
    url.searchParams.set('page_size', '1000');
    if (pageToken) url.searchParams.set('page_token', pageToken);

    const res = await fetchImpl(url, {
      headers: { 'x-goog-api-key': apiKey },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    const body: any = await res.json();

    for (const voice of body.voices || []) {
      if (typeof voice?.id !== 'string' || !voice.id) continue;
      voices.push({
        id: voice.id,
        displayName: typeof voice.display_name === 'string' ? voice.display_name : voice.displayName,
        languageCode: voice.language_code ?? voice.languageCode,
        regionCode: voice.region_code ?? voice.regionCode,
        accent: voice.accent,
        gender: voice.gender,
        pitch: voice.pitch,
        persona: voice.persona,
        description: voice.description,
      });
    }

    pageToken = body.next_page_token || body.nextPageToken;
    if (!pageToken) break;
  }

  return voices;
}

export interface LivePrebuiltVoice {
  id: string;
  displayName?: string;
  languageCode?: string;
  regionCode?: string;
  accent?: string;
  gender?: string;
  pitch?: string;
  persona?: string;
  description?: string;
}
