// Gemini Live contract tests: a scripted socket stands in for the Live API.
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { GoogleAIAudioGenerator } from '../../server/generators/google-ai-audio-generator';
import { buildLiveUrl, listPrebuiltVoices, runLiveSession, type LiveSessionOptions, type LiveSocket } from '../../server/utils/gemini-live';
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

const pcmPart = (bytes: Buffer) => ({ inlineData: { mimeType: 'audio/pcm;rate=24000', data: bytes.toString('base64') } });

function liveOptions(socket: () => ScriptedSocket): LiveSessionOptions {
  return {
    apiKey: 'test-key',
    model: 'gemini-4-live',
    setup: { generationConfig: { responseModalities: ['AUDIO'] } },
    text: 'Hello',
    createSocket: socket,
  };
}

test('Live URL uses the v1beta BidiGenerateContent endpoint with the key', () => {
  assert.equal(
    buildLiveUrl('a/b', 'https://generativelanguage.googleapis.com/v1beta'),
    'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=a%2Fb',
  );
});

test('a session waits for setupComplete, then gathers audio until the turn completes', async () => {
  let socket!: ScriptedSocket;
  const result = await runLiveSession(liveOptions(() => (socket = new ScriptedSocket((message, s) => {
    if (message.setup) s.serverSends({ setupComplete: {} });
    if (message.clientContent) {
      s.serverSends({ serverContent: { modelTurn: { parts: [pcmPart(Buffer.from([1, 2]))] } } });
      s.serverSends({ serverContent: { outputTranscription: { text: 'Hi ' } } });
      s.serverSends({ serverContent: { modelTurn: { parts: [pcmPart(Buffer.from([3, 4]))] }, outputTranscription: { text: 'there' } } });
      s.serverSends({ serverContent: { generationComplete: true } });
      s.serverSends({ serverContent: { turnComplete: true, interactionStatus: 'IDLE' } });
    }
  }))));

  assert.deepEqual(socket.sent[0], { setup: { generationConfig: { responseModalities: ['AUDIO'] }, model: 'models/gemini-4-live' } });
  assert.deepEqual(socket.sent[1], { clientContent: { turns: [{ role: 'user', parts: [{ text: 'Hello' }] }], turnComplete: true } });
  assert.equal(socket.sent.length, 2);
  assert.deepEqual([...result.pcm], [1, 2, 3, 4]);
  assert.equal(result.outputTranscript, 'Hi there');
  assert.ok(socket.closed);
});

test('a turn still IN_PROGRESS keeps the session open for the rest of the output', async () => {
  const result = await runLiveSession(liveOptions(() => new ScriptedSocket((message, s) => {
    if (message.setup) s.serverSends({ setupComplete: {} });
    if (message.clientContent) {
      s.serverSends({ serverContent: { modelTurn: { parts: [pcmPart(Buffer.from([1]))] } } });
      s.serverSends({ serverContent: { turnComplete: true, interactionStatus: 'IN_PROGRESS' } });
      setTimeout(() => {
        s.serverSends({ serverContent: { modelTurn: { parts: [pcmPart(Buffer.from([2]))] } } });
        s.serverSends({ serverContent: { turnComplete: true, interactionStatus: 'IDLE' } });
      }, 20);
    }
  })));
  assert.deepEqual([...result.pcm], [1, 2]);
});

test('a server error ends the session with its message', async () => {
  await assert.rejects(
    runLiveSession(liveOptions(() => new ScriptedSocket((message, s) => {
      if (message.setup) s.serverSends({ error: { message: 'voice not found' } });
    }))),
    /voice not found/,
  );
});

test('an abnormal close without audio is an error', async () => {
  await assert.rejects(
    runLiveSession(liveOptions(() => new ScriptedSocket((message, s) => {
      if (message.setup) setTimeout(() => s.emit('close', 1007, Buffer.from('Request contains an invalid argument.')), 0);
    }))),
    /\(1007\): Request contains an invalid argument/,
  );
});

test('the prebuilt voice list follows pages', async () => {
  const urls: URL[] = [];
  const fakeFetch = (async (input: URL) => {
    urls.push(new URL(input));
    const page = new URL(input).searchParams.get('page_token');
    return new Response(JSON.stringify(page
      ? { voices: [{ type: 'prebuilt', id: 'puck', gender: 'male' }] }
      : { voices: [{ type: 'prebuilt', id: 'kore', display_name: 'Kore', language_code: 'en-US', gender: 'female' }], next_page_token: 'p2' }));
  }) as unknown as typeof fetch;

  const voices = await listPrebuiltVoices('key', 'https://generativelanguage.googleapis.com', fakeFetch);
  assert.deepEqual(voices.map((voice) => voice.id), ['kore', 'puck']);
  assert.equal(voices[0].displayName, 'Kore');
  assert.equal(voices[0].languageCode, 'en-US');
  assert.equal(urls[0].pathname, '/v1beta/voices');
  assert.equal(urls[0].searchParams.get('type'), 'prebuilt');
  assert.equal(urls[1].searchParams.get('page_token'), 'p2');
});

const liveModel = PROVIDER_MODELS_MAP.GoogleAI.find((model) => model.modelId === 'gemini-4-live')!;

test('Gemini 4 Live is in the catalog as a speech model with catalog voices', () => {
  assert.equal(liveModel.category, 'audio');
  assert.equal(liveModel.options.voiceCatalog, 'gemini-prebuilt');
  assert.equal(resolveAudioGenerationKind(liveModel), 'tts');
});

test('catalog voices are kept when parsing, fixed-list voices are still checked', () => {
  const saved = JSON.stringify({ kind: 'remix-audio-tts', mode: 'single', speakers: [{ name: 'Narrator', voice: 'ja-jp-tutor-1' }], delivery: 'respond' });
  assert.deepEqual(parseAudioProjectConfig(saved, liveModel), {
    kind: 'remix-audio-tts', mode: 'single', speakers: [{ name: 'Narrator', voice: 'ja-jp-tutor-1' }], delivery: 'respond',
  });
  const fixed = PROVIDER_MODELS_MAP.GoogleAI.find((model) => model.modelId === 'gemini-3.8-flash-tts')!;
  const parsed = parseAudioProjectConfig(saved, fixed);
  assert.equal(parsed.kind === 'remix-audio-tts' && parsed.speakers[0].voice, 'Kore');

  // The generic speech default `Kore` becomes the catalog ID `kore`.
  const generic = parseAudioProjectConfig(JSON.stringify(createDefaultAudioProjectConfig('tts')), liveModel);
  assert.equal(generic.kind === 'remix-audio-tts' && generic.speakers[0].voice, 'kore');

  const noDelivery = parseAudioProjectConfig(JSON.stringify({ kind: 'remix-audio-tts', mode: 'multi', speakers: [{ name: 'A', voice: 'kore' }, { name: 'B', voice: 'puck' }] }), liveModel);
  assert.equal(noDelivery.kind === 'remix-audio-tts' && noDelivery.mode, 'single');
  assert.equal(noDelivery.kind === 'remix-audio-tts' && noDelivery.delivery, 'read');
});

function generatorWith(capture: LiveSessionOptions[]) {
  const generator = new GoogleAIAudioGenerator('key');
  generator.runLive = async (options) => {
    capture.push(options);
    return { pcm: Buffer.from([0, 0, 1, 0]), outputTranscript: 'Hello' };
  };
  return generator;
}

test('Gemini 4 Live reads the prompt aloud in the chosen catalog voice', async () => {
  const calls: LiveSessionOptions[] = [];
  const audioConfig: AudioProjectConfig = { kind: 'remix-audio-tts', mode: 'single', speakers: [{ name: 'Narrator', voice: 'achernar' }], delivery: 'read' };
  const result = await generatorWith(calls).generate({ prompt: 'Welcome aboard.', modelId: 'gemini-4-live', audioConfig });

  assert.equal(result.ok, true);
  assert.ok(result.ok && 'audioBytes' in result && result.audioBytes.subarray(0, 4).toString() === 'RIFF');
  assert.equal(calls[0].model, 'gemini-4-live');
  assert.equal(calls[0].text, 'Welcome aboard.');
  assert.deepEqual((calls[0].setup.generationConfig as any).speechConfig, { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'achernar' } } });
  assert.match((calls[0].setup.systemInstruction as any).parts[0].text, /word for word/);
});

test('Gemini 4 Live in respond mode has no read-aloud instruction and keeps the reply text', async () => {
  const calls: LiveSessionOptions[] = [];
  const audioConfig: AudioProjectConfig = { kind: 'remix-audio-tts', mode: 'single', speakers: [{ name: 'Narrator', voice: 'kore' }], delivery: 'respond' };
  const result = await generatorWith(calls).generate({ prompt: 'Tell me a joke.', modelId: 'gemini-4-live', audioConfig });
  assert.equal(calls[0].setup.systemInstruction, undefined);
  assert.equal(result.ok && 'text' in result && result.text, 'Hello');
});
