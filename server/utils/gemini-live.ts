import WebSocket from 'ws';

const DEFAULT_BASE = 'https://generativelanguage.googleapis.com';
const LIVE_PATH = '/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

/** Live API input audio: 16-bit little-endian mono PCM at 16 kHz. */
export const LIVE_INPUT_SAMPLE_RATE = 16_000;
/** Live API output audio: 16-bit little-endian mono PCM at 24 kHz. */
export const LIVE_OUTPUT_SAMPLE_RATE = 24_000;
/** 100 ms of 16 kHz 16-bit mono PCM, the chunk size the translate guide recommends. */
const INPUT_CHUNK_BYTES = (LIVE_INPUT_SAMPLE_RATE * 2) / 10;
const INPUT_CHUNK_MS = 100;
/**
 * Translation keeps streaming digital silence for as long as the session is
 * open; audio this quiet is not new output.
 */
const SILENCE_PEAK = 64;
/** Silence kept after the last voiced sample of the result. */
const TAIL_KEEP_BYTES = (LIVE_OUTPUT_SAMPLE_RATE * 2 * 300) / 1000;

export type LiveInput =
  | { kind: 'text'; text: string }
  | { kind: 'audio'; pcm16k: Buffer };

export interface LiveSessionOptions {
  apiKey: string;
  apiUrl?: string;
  /** The `setup` body, without the `model` field. */
  setup: Record<string, unknown>;
  model: string;
  input: LiveInput;
  /** Whole-session limit. */
  timeoutMs?: number;
  /**
   * How long to wait, once all input has been sent, for more output after a
   * completed turn (or for any output at all) before closing the session.
   */
  settleMs?: number;
  /** Paces audio at real time; tests turn it off. */
  realtimePacing?: boolean;
  /**
   * Silence sent after the audio, before `audioStreamEnd`. The translate
   * model holds back the last phrase until it hears a pause.
   */
  trailingSilenceMs?: number;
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
  inputTranscript?: string;
  outputTranscript?: string;
}

export function buildLiveUrl(apiKey: string, apiUrl?: string): string {
  const url = new URL(apiUrl || DEFAULT_BASE);
  const protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';
  return `${protocol}//${url.host}${LIVE_PATH}?key=${encodeURIComponent(apiKey)}`;
}

/** Highest absolute sample in 16-bit little-endian PCM. */
export function pcmPeak(pcm: Buffer): number {
  let peak = 0;
  for (let i = 0; i + 1 < pcm.length; i += 2) {
    const sample = Math.abs(pcm.readInt16LE(i));
    if (sample > peak) peak = sample;
  }
  return peak;
}

/** Cuts trailing silence from 16-bit PCM, keeping a short tail. */
export function trimTrailingSilence(pcm: Buffer): Buffer {
  let end = pcm.length - (pcm.length % 2);
  while (end >= 2 && Math.abs(pcm.readInt16LE(end - 2)) <= SILENCE_PEAK) end -= 2;
  if (end === 0) return pcm.subarray(0, 0);
  return pcm.subarray(0, Math.min(pcm.length - (pcm.length % 2), end + TAIL_KEEP_BYTES));
}

function joinTranscript(parts: string[]): string | undefined {
  const text = parts.join('').replace(/\s+/g, ' ').trim();
  return text || undefined;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs one Live API session to completion: sends the setup, waits for
 * `setupComplete`, sends the whole input, then gathers audio and transcripts
 * until the model has finished and gone quiet.
 *
 * For text input the turn ends with `turnComplete`, together with
 * `interactionStatus` (`IN_PROGRESS` means more output may follow).
 * Translation streams output as the audio plays and sends no turn ends, and
 * stays silent for speech already in the target language, so for audio input
 * the session closes once `settleMs` pass with no new server content.
 */
export function runLiveSession(options: LiveSessionOptions): Promise<LiveSessionResult> {
  const {
    apiKey,
    apiUrl,
    setup,
    model,
    input,
    timeoutMs = 20 * 60_000,
    settleMs = 4_000,
    realtimePacing = true,
    trailingSilenceMs = 3_000,
    createSocket = (url) => new WebSocket(url) as unknown as LiveSocket,
  } = options;

  return new Promise((resolve, reject) => {
    const audio: Buffer[] = [];
    const inputText: string[] = [];
    const outputText: string[] = [];
    let inputSent = false;
    let busy = false;
    let finished = false;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;

    const socket = createSocket(buildLiveUrl(apiKey, apiUrl));

    const finish = (error?: Error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      clearTimeout(settleTimer);
      try { socket.close(); } catch { /* already closed */ }
      if (error) {
        reject(error);
        return;
      }
      resolve({
        pcm: trimTrailingSilence(Buffer.concat(audio)),
        inputTranscript: joinTranscript(inputText),
        outputTranscript: joinTranscript(outputText),
      });
    };

    const timeout = setTimeout(() => {
      finish(audio.length ? undefined : new Error(`Live session timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    const armSettle = () => {
      clearTimeout(settleTimer);
      settleTimer = undefined;
      if (!inputSent || busy) return;
      settleTimer = setTimeout(() => finish(), settleMs);
    };

    const send = (message: unknown) => socket.send(JSON.stringify(message));

    const sendInput = async () => {
      try {
        if (input.kind === 'text') {
          send({ clientContent: { turns: [{ role: 'user', parts: [{ text: input.text }] }], turnComplete: true } });
          busy = true;
        } else {
          const silence = Buffer.alloc(Math.round((trailingSilenceMs / INPUT_CHUNK_MS)) * INPUT_CHUNK_BYTES);
          const pcm = Buffer.concat([input.pcm16k, silence]);
          for (let offset = 0; offset < pcm.length && !finished; offset += INPUT_CHUNK_BYTES) {
            const chunk = pcm.subarray(offset, offset + INPUT_CHUNK_BYTES);
            send({ realtimeInput: { audio: { data: chunk.toString('base64'), mimeType: `audio/pcm;rate=${LIVE_INPUT_SAMPLE_RATE}` } } });
            if (realtimePacing) await sleep(INPUT_CHUNK_MS);
          }
          if (finished) return;
          send({ realtimeInput: { audioStreamEnd: true } });
        }
        inputSent = true;
        armSettle();
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    };

    socket.on('open', () => {
      try {
        send({ setup: { ...setup, model: model.startsWith('models/') ? model : `models/${model}` } });
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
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
        void sendInput();
        return;
      }

      const content = message.serverContent;
      if (!content) {
        if (message.goAway) armSettle();
        return;
      }

      let active = Boolean(content.turnComplete || content.generationComplete);
      for (const part of content.modelTurn?.parts || []) {
        const inline = part?.inlineData || part?.inline_data;
        if (typeof inline?.data === 'string' && inline.data) {
          const chunk = Buffer.from(inline.data, 'base64');
          audio.push(chunk);
          if (pcmPeak(chunk) > SILENCE_PEAK) active = true;
        }
      }
      if (typeof content.inputTranscription?.text === 'string' && content.inputTranscription.text) {
        inputText.push(content.inputTranscription.text);
        active = true;
      }
      if (typeof content.outputTranscription?.text === 'string' && content.outputTranscription.text) {
        outputText.push(content.outputTranscription.text);
        active = true;
      }

      // Text turns end with `turnComplete`; translation streams with no turn
      // ends at all, so for audio input only quiet ends the session.
      if (input.kind === 'text') {
        if (content.modelTurn || content.outputTranscription) busy = true;
        if (content.turnComplete) busy = content.interactionStatus === 'IN_PROGRESS';
      }
      // Silence keeps arriving after the speech; only new output restarts the wait.
      if (active || !settleTimer) armSettle();
    });

    socket.on('error', (err) => finish(err));

    socket.on('close', (code, reason) => {
      if (finished) return;
      if (code === 1000 || audio.length) {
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
