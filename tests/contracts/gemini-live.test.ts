// Gemini Live contract tests: a scripted socket stands in for the Live API.
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { GoogleAIAudioGenerator } from '../../server/generators/google-ai-audio-generator';
import { pcm16leToWav } from '../../server/utils/audio-utils';
import { buildLiveUrl, listPrebuiltVoices, runLiveSession, trimTrailingSilence, type LiveSessionOptions, type LiveSocket } from '../../server/utils/gemini-live';
import {
  PROVIDER_MODELS_MAP,
  createDefaultAudioProjectConfig,
  parseAudioProjectConfig,
  resolveAudioGenerationKind,
  type AudioProjectConfig,
} from '../../src/types';

type Listener = (...args: any[]) => void;

/** A Live API socket driven by a script: each client message may trigger replies. */
class ScriptedSocket implements LiveSocket {
  sent: any[] = [];
  closed = false;
  private listeners = new Map<string, Listener[]>();

  constructor(private readonly reply: (message: any, socket: ScriptedSocket) => void) {
    setTimeout(() => this.emit('open'), 0);
  }

  on(event: string, listener: Listener) {
    this.listeners.set(event, [...(this.listeners.get(event) || []), listener]);
    return this;
  }

  emit(event: string, ...args: any[]) {
    for (const listener of this.listeners.get(event) || []) listener(...args);
  }

  serverSends(message: unknown) {
    setTimeout(() => this.emit('message', Buffer.from(JSON.stringify(message))), 0);
  }

  send(data: string) {
    const message = JSON.parse(data);
    this.sent.push(message);
    this.reply(message, this);
  }

  close() {
    this.closed = true;
  }
}

/** `samples` 16-bit samples at a speech-like level, each holding `value`. */
const voiced = (samples: number, value = 1000) => {
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) pcm.writeInt16LE(value, i * 2);
  return pcm;
};

const pcmPart = (bytes: Buffer) => ({ inlineData: { mimeType: 'audio/pcm;rate=24000', data: bytes.toString('base64') } });

function liveOptions(socket: () => ScriptedSocket, overrides: Partial<LiveSessionOptions>): LiveSessionOptions {
  return {
    apiKey: 'test-key',
    model: 'gemini-4-live',
    setup: { generationConfig: { responseModalities: ['AUDIO'] } },
    input: { kind: 'text', text: 'Hello' },
    settleMs: 20,
    realtimePacing: false,
    createSocket: socket,
    ...overrides,
  };
}

test('Live URL uses the v1beta BidiGenerateContent endpoint with the key', () => {
  assert.equal(
    buildLiveUrl('a/b', 'https://generativelanguage.googleapis.com/v1beta'),
    'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=a%2Fb',
  );
});

test('a text session waits for setupComplete, then gathers audio until the turn completes', async () => {
  let socket!: ScriptedSocket;
  const result = await runLiveSession(liveOptions(() => (socket = new ScriptedSocket((message, s) => {
    if (message.setup) s.serverSends({ setupComplete: {} });
    if (message.clientContent) {
      s.serverSends({ serverContent: { modelTurn: { parts: [pcmPart(voiced(2, 1000))] } } });
      s.serverSends({ serverContent: { outputTranscription: { text: 'Hi ' } } });
      s.serverSends({ serverContent: { modelTurn: { parts: [pcmPart(voiced(2, 2000))] }, outputTranscription: { text: 'there' } } });
      s.serverSends({ serverContent: { generationComplete: true } });
      s.serverSends({ serverContent: { turnComplete: true, interactionStatus: 'IDLE' } });
    }
  })), {}));

  assert.deepEqual(socket.sent[0], { setup: { generationConfig: { responseModalities: ['AUDIO'] }, model: 'models/gemini-4-live' } });
  assert.deepEqual(socket.sent[1], { clientContent: { turns: [{ role: 'user', parts: [{ text: 'Hello' }] }], turnComplete: true } });
  assert.equal(socket.sent.length, 2);
  assert.deepEqual(result.pcm, Buffer.concat([voiced(2, 1000), voiced(2, 2000)]));
  assert.equal(result.outputTranscript, 'Hi there');
  assert.ok(socket.closed);
});

test('a turn still IN_PROGRESS keeps the session open for the rest of the output', async () => {
  const result = await runLiveSession(liveOptions(() => new ScriptedSocket((message, s) => {
    if (message.setup) s.serverSends({ setupComplete: {} });
    if (message.clientContent) {
      s.serverSends({ serverContent: { modelTurn: { parts: [pcmPart(voiced(1, 1000))] } } });
      s.serverSends({ serverContent: { turnComplete: true, interactionStatus: 'IN_PROGRESS' } });
      setTimeout(() => {
        s.serverSends({ serverContent: { modelTurn: { parts: [pcmPart(voiced(1, 2000))] } } });
        s.serverSends({ serverContent: { turnComplete: true, interactionStatus: 'IDLE' } });
      }, 60);
    }
  }), {}));
  assert.deepEqual(result.pcm, Buffer.concat([voiced(1, 1000), voiced(1, 2000)]));
});

test('audio input is sent in 100 ms chunks and closed with audioStreamEnd', async () => {
  let socket!: ScriptedSocket;
  const pcm16k = Buffer.alloc(3200 * 2 + 100, 7);
  const result = await runLiveSession(liveOptions(() => (socket = new ScriptedSocket((message, s) => {
    if (message.setup) s.serverSends({ setupComplete: {} });
    if (message.realtimeInput?.audioStreamEnd) {
      s.serverSends({ serverContent: { inputTranscription: { text: 'Hola', languageCode: 'es' } } });
      s.serverSends({ serverContent: { modelTurn: { parts: [pcmPart(voiced(4))] }, outputTranscription: { text: 'Hello', languageCode: 'en' } } });
      s.serverSends({ serverContent: { turnComplete: true } });
    }
  })), { model: 'gemini-4-live-translate', input: { kind: 'audio', pcm16k } }));

  const chunks = socket.sent.filter((message) => message.realtimeInput?.audio);
  const sizes = chunks.map((message) => Buffer.from(message.realtimeInput.audio.data, 'base64'));
  // The speech, then 3 s of silence so the model translates the last phrase.
  assert.deepEqual(sizes.slice(0, 3).map((chunk) => chunk.length), [3200, 3200, 3200]);
  assert.equal(sizes.length, 3 + 30);
  assert.equal(Buffer.concat(sizes).length, pcm16k.length + 96_000);
  assert.ok(sizes.slice(3).every((chunk) => chunk.every((byte) => byte === 0)));
  assert.equal(chunks[0].realtimeInput.audio.mimeType, 'audio/pcm;rate=16000');
  assert.deepEqual(socket.sent.at(-1), { realtimeInput: { audioStreamEnd: true } });
  assert.equal(result.inputTranscript, 'Hola');
  assert.equal(result.outputTranscript, 'Hello');
});

test('translation streams silence with no turn ends; the session closes once the speech stops', async () => {
  let silentChunks = 0;
  let stream: ReturnType<typeof setInterval> | undefined;
  const result = await runLiveSession(liveOptions(() => new ScriptedSocket((message, s) => {
    if (message.setup) s.serverSends({ setupComplete: {} });
    if (message.realtimeInput?.audio) {
      s.serverSends({ serverContent: { modelTurn: { parts: [pcmPart(voiced(4))] }, outputTranscription: { text: 'Hi' } } });
    }
    if (message.realtimeInput?.audioStreamEnd) {
      s.serverSends({ sessionResumptionUpdate: { newHandle: 'h', resumable: true } });
      // Like the real model: digital silence for as long as the session lasts.
      stream = setInterval(() => {
        silentChunks += 1;
        s.serverSends({ serverContent: { modelTurn: { parts: [pcmPart(Buffer.alloc(2400))] } } });
      }, 5);
    }
  }), { model: 'gemini-4-live-translate', input: { kind: 'audio', pcm16k: Buffer.alloc(3200) }, trailingSilenceMs: 0, settleMs: 60 }));
  clearInterval(stream);

  assert.ok(silentChunks > 3, 'silence kept arriving while the session waited');
  // The voiced chunk plus 300 ms of the silence after it.
  assert.equal(result.pcm.length, 8 + 14_400);
  assert.equal(result.outputTranscript, 'Hi');
});

test('trailing silence is trimmed to a short tail', () => {
  assert.equal(trimTrailingSilence(Buffer.alloc(48_000)).length, 0);
  assert.equal(trimTrailingSilence(Buffer.concat([voiced(10), Buffer.alloc(48_000)])).length, 20 + 14_400);
  assert.equal(trimTrailingSilence(Buffer.concat([voiced(10), Buffer.alloc(100)])).length, 120);
});

test('a server error ends the session with its message', async () => {
  await assert.rejects(
    runLiveSession(liveOptions(() => new ScriptedSocket((message, s) => {
      if (message.setup) s.serverSends({ error: { message: 'voice not found' } });
    }), {})),
    /voice not found/,
  );
});

test('an abnormal close without audio is an error', async () => {
  await assert.rejects(
    runLiveSession(liveOptions(() => new ScriptedSocket((message, s) => {
      if (message.setup) setTimeout(() => s.emit('close', 1007, Buffer.from('Request contains an invalid argument.')), 0);
    }), {})),
    /\(1007\): Request contains an invalid argument/,
  );
});

test('the prebuilt voice list follows pages and keeps prebuilt voices only', async () => {
  const urls: URL[] = [];
  const fakeFetch = (async (input: URL) => {
    urls.push(new URL(input));
    const page = new URL(input).searchParams.get('page_token');
    return new Response(JSON.stringify(page
      ? { voices: [{ type: 'prebuilt', id: 'Puck', gender: 'male' }] }
      : { voices: [{ type: 'prebuilt', id: 'Kore', display_name: 'Kore', language_code: 'en', gender: 'female' }], next_page_token: 'p2' }));
  }) as unknown as typeof fetch;

  const voices = await listPrebuiltVoices('key', 'https://generativelanguage.googleapis.com', fakeFetch);
  assert.deepEqual(voices.map((voice) => voice.id), ['Kore', 'Puck']);
  assert.equal(voices[0].languageCode, 'en');
  assert.equal(urls[0].pathname, '/v1beta/voices');
  assert.equal(urls[0].searchParams.get('type'), 'prebuilt');
  assert.equal(urls[1].searchParams.get('page_token'), 'p2');
});

const liveModel = PROVIDER_MODELS_MAP.GoogleAI.find((model) => model.modelId === 'gemini-4-live')!;
const translateModel = PROVIDER_MODELS_MAP.GoogleAI.find((model) => model.modelId === 'gemini-4-live-translate')!;

test('Gemini 4 Live models are in the catalog with catalog voices', () => {
  assert.equal(liveModel.category, 'audio');
  assert.equal(liveModel.options.voiceCatalog, 'gemini-prebuilt');
  assert.equal(resolveAudioGenerationKind(liveModel), 'tts');
  assert.equal(resolveAudioGenerationKind(translateModel), 'translate');
  assert.equal(translateModel.options.supportsReferenceAudio, true);
  assert.ok(translateModel.options.translateLanguages?.includes('zh-Hans'));
});

test('catalog voices are kept when parsing, fixed-list voices are still checked', () => {
  const saved = JSON.stringify({ kind: 'remix-audio-tts', mode: 'single', speakers: [{ name: 'Narrator', voice: 'ja-jp-tutor-1' }], delivery: 'respond' });
  assert.deepEqual(parseAudioProjectConfig(saved, liveModel), {
    kind: 'remix-audio-tts', mode: 'single', speakers: [{ name: 'Narrator', voice: 'ja-jp-tutor-1' }], delivery: 'respond',
  });
  const fixed = PROVIDER_MODELS_MAP.GoogleAI.find((model) => model.modelId === 'gemini-3.8-flash-tts')!;
  const parsed = parseAudioProjectConfig(saved, fixed);
  assert.equal(parsed.kind === 'remix-audio-tts' && parsed.speakers[0].voice, 'Kore');
  assert.equal(parsed.kind === 'remix-audio-tts' && parsed.delivery, 'respond');

  // The generic speech default `Kore` becomes the catalog ID `kore`.
  const generic = parseAudioProjectConfig(JSON.stringify(createDefaultAudioProjectConfig('tts')), liveModel);
  assert.equal(generic.kind === 'remix-audio-tts' && generic.speakers[0].voice, 'kore');

  const noDelivery = parseAudioProjectConfig(JSON.stringify({ kind: 'remix-audio-tts', mode: 'multi', speakers: [{ name: 'A', voice: 'Kore' }, { name: 'B', voice: 'Puck' }] }), liveModel);
  assert.equal(noDelivery.kind === 'remix-audio-tts' && noDelivery.mode, 'single');
  assert.equal(noDelivery.kind === 'remix-audio-tts' && noDelivery.delivery, 'read');
});

test('translation configs keep known languages and valid voices only', () => {
  assert.deepEqual(parseAudioProjectConfig(JSON.stringify({ kind: 'remix-audio-translate', targetLanguage: 'ja', voice: 'Kore', echoTargetLanguage: true }), translateModel), {
    kind: 'remix-audio-translate', targetLanguage: 'ja', voice: 'kore', echoTargetLanguage: true,
  });
  assert.deepEqual(parseAudioProjectConfig(JSON.stringify({ kind: 'remix-audio-translate', targetLanguage: 'xx', voice: '<script>' }), translateModel), {
    kind: 'remix-audio-translate', targetLanguage: 'en', voice: null, echoTargetLanguage: false,
  });
  assert.equal(parseAudioProjectConfig(undefined, translateModel).kind, 'remix-audio-translate');
});

function generatorWith(capture: LiveSessionOptions[], pcm = Buffer.from([0, 0, 1, 0])) {
  const generator = new GoogleAIAudioGenerator('key');
  generator.runLive = async (options) => {
    capture.push(options);
    return { pcm, inputTranscript: 'Bonjour', outputTranscript: 'Hello' };
  };
  return generator;
}

test('Gemini 4 Live reads the prompt aloud in the chosen catalog voice', async () => {
  const calls: LiveSessionOptions[] = [];
  const audioConfig: AudioProjectConfig = { kind: 'remix-audio-tts', mode: 'single', speakers: [{ name: 'Narrator', voice: 'Achernar' }], delivery: 'read' };
  const result = await generatorWith(calls).generate({ prompt: 'Welcome aboard.', modelId: 'gemini-4-live', audioConfig });

  assert.equal(result.ok, true);
  assert.ok(result.ok && 'audioBytes' in result && result.audioBytes.subarray(0, 4).toString() === 'RIFF');
  assert.equal(calls[0].model, 'gemini-4-live');
  assert.deepEqual(calls[0].input, { kind: 'text', text: 'Welcome aboard.' });
  assert.deepEqual((calls[0].setup.generationConfig as any).speechConfig, { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Achernar' } } });
  assert.match((calls[0].setup.systemInstruction as any).parts[0].text, /word for word/);
});

test('Gemini 4 Live in respond mode has no read-aloud instruction and keeps the reply text', async () => {
  const calls: LiveSessionOptions[] = [];
  const audioConfig: AudioProjectConfig = { kind: 'remix-audio-tts', mode: 'single', speakers: [{ name: 'Narrator', voice: 'Kore' }], delivery: 'respond' };
  const result = await generatorWith(calls).generate({ prompt: 'Tell me a joke.', modelId: 'gemini-4-live', audioConfig });
  assert.equal(calls[0].setup.systemInstruction, undefined);
  assert.equal(result.ok && 'text' in result && result.text, 'Hello');
});

test('Gemini 4 Live Translate sends decoded 16 kHz source audio with the translation config', async () => {
  const calls: LiveSessionOptions[] = [];
  // One second of 24 kHz silence, as a WAV upload would arrive.
  const source = pcm16leToWav(Buffer.alloc(48_000), { sampleRate: 24_000 });
  const audioConfig: AudioProjectConfig = { kind: 'remix-audio-translate', targetLanguage: 'en', voice: 'Kore', echoTargetLanguage: false };
  const result = await generatorWith(calls).generate({
    prompt: '',
    modelId: 'gemini-4-live-translate',
    audioConfig,
    refAudios: [{ data: source, mimeType: 'audio/wav' }],
  });

  assert.equal(result.ok, true, JSON.stringify(result));
  const input = calls[0].input;
  assert.equal(input.kind, 'audio');
  assert.ok(input.kind === 'audio' && Math.abs(input.pcm16k.length - 32_000) <= 64, 'one second at 16 kHz');
  assert.deepEqual(calls[0].setup.generationConfig, {
    responseModalities: ['AUDIO'],
    translationConfig: { targetLanguageCode: 'en', echoTargetLanguage: false },
    speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } } },
  });
  assert.deepEqual(calls[0].setup.inputAudioTranscription, {});
  assert.equal(result.ok && 'text' in result && result.text, 'Source: Bonjour\n\nTranslation (en): Hello');
});

test("matching the speaker's voice leaves speechConfig out so the model replicates it", async () => {
  const calls: LiveSessionOptions[] = [];
  const source = pcm16leToWav(Buffer.alloc(3_200), { sampleRate: 16_000 });
  await generatorWith(calls).generate({
    prompt: '',
    modelId: 'gemini-4-live-translate',
    audioConfig: { kind: 'remix-audio-translate', targetLanguage: 'ja', voice: null, echoTargetLanguage: true },
    refAudios: [{ data: source, mimeType: 'audio/wav' }],
  });
  assert.equal((calls[0].setup.generationConfig as any).speechConfig, undefined);
  assert.equal((calls[0].setup.generationConfig as any).translationConfig.echoTargetLanguage, true);
});

test('translation without source audio fails with a clear message', async () => {
  const result = await generatorWith([]).generate({
    prompt: 'hi',
    modelId: 'gemini-4-live-translate',
    audioConfig: { kind: 'remix-audio-translate', targetLanguage: 'en', voice: null, echoTargetLanguage: false },
  });
  assert.deepEqual(result, { ok: false, error: 'Add an audio step with the speech to translate' });
});
