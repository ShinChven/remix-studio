// Provider contract tests use mock responses only.
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { z } from 'zod';
import { buildChatProvider } from '../../server/assistant/chat-provider-factory';
import { buildAudioGenerator } from '../../server/generators/build-audio-generator';
import { buildGenerator } from '../../server/generators/build-generator';
import { buildVideoGenerator } from '../../server/generators/build-video-generator';
import { buildTextGenerator } from '../../server/generators/build-text-generator';
import { listProviderModels } from '../../server/services/provider-model-lister';
import { PROVIDER_MODELS_MAP, createDefaultAudioProjectConfig } from '../../src/types';

type Call = { url: string; method: string; body: any; headers: Headers };
const bytes = Buffer.from('mock media');
const data = bytes.toString('base64');

async function mockFetch(
  respond: (call: Call) => Response,
  run: (calls: Call[]) => Promise<void>,
) {
  const original = globalThis.fetch;
  const calls: Call[] = [];
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const raw = await request.text();
    const call = { url: request.url, method: request.method, headers: request.headers, body: raw ? JSON.parse(raw) : undefined };
    calls.push(call);
    return respond(call);
  };
  try {
    await run(calls);
  } finally {
    globalThis.fetch = original;
  }
}

test('saved model IDs resolve to supported replacements', () => {
  for (const id of ['google-veo-3.1-video', 'google-veo-3.1-lite-video']) {
    assert.equal(PROVIDER_MODELS_MAP.GoogleAI.find((model) => model.id === id)?.modelId, 'gemini-omni-1.2-flash');
  }
  assert.equal(PROVIDER_MODELS_MAP.GoogleAI.find((model) => model.id === 'google-gemini-3.1-flash-tts-audio')?.modelId, 'gemini-3.8-flash-lite-tts');
  assert.equal(PROVIDER_MODELS_MAP.BytePlus.find((model) => model.id === 'byteplus-seedance-1-5-pro-video')?.modelId, 'dreamina-seedance-2-0-mini-260615');
});

test('Google AI and Vertex use Nano Banana 3 native image settings and return the final image', async () => {
  const projectUrl = 'https://aiplatform.googleapis.com/v1/projects/project/locations/global';
  const jpeg = Buffer.from('ffd8ffe000104a4649460001010000010001', 'hex').toString('base64');
  await mockFetch(() => Response.json({ candidates: [{ content: { parts: [
    { thought: true, inlineData: { data: 'cHJldmlldw==' } },
    { inlineData: { mimeType: 'image/png', data } },
  ] }, finishReason: 'STOP' }] }), async (calls) => {
    for (const [type, credential, apiUrl] of [
      ['GoogleAI', 'key', undefined],
      ['VertexAI', 'token', projectUrl],
    ] as const) {
      const model = PROVIDER_MODELS_MAP[type].find((profile) => profile.name === 'Nano Banana 3')!;
      assert.ok(model.options.qualities?.includes('8K'));
      const generator = buildGenerator(type, credential, apiUrl);
      assert.deepEqual(await generator.generate({
        modelId: model.modelId, prompt: 'Isolate the flower', refImagesBase64: [jpeg],
        aspectRatio: '4:5', imageSize: '8K', background: 'transparent', format: 'png',
      }), { ok: true, imageBytes: bytes });
    }
    assert.equal(calls[0].url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-nano-banana-3:generateContent?key=key');
    assert.equal(calls[1].url, `${projectUrl}/publishers/google/models/gemini-nano-banana-3:generateContent`);
    assert.equal(calls[1].headers.get('authorization'), 'Bearer token');
    for (const call of calls) {
      const config = call.body.generationConfig.imageConfig;
      assert.equal(config.aspectRatio, '4:5');
      assert.equal(config.imageSize, '8K');
      assert.equal(config.background, 'TRANSPARENT');
      assert.equal(call.body.contents[0].parts[1].inline_data.mime_type, 'image/jpeg');
    }
  });
});

test('Vertex lists Nano Banana 3 for global projects and rejects incompatible credentials or locations', async () => {
  const modelId = 'gemini-nano-banana-3';
  const globalUrl = 'https://aiplatform.googleapis.com/v1/projects/project/locations/global';
  const regionUrl = 'https://us-central1-aiplatform.googleapis.com/v1/projects/project/locations/us-central1';
  await mockFetch(() => Response.json({ models: [{ name: `models/${modelId}` }] }), async (calls) => {
    const configured = await listProviderModels('VertexAI', 'token', globalUrl);
    assert.ok(configured.models.some((model) => model.id === modelId && model.category === 'image'));
    for (const [credential, apiUrl] of [['token', regionUrl], ['AIzakey', globalUrl], ['AIzakey', undefined]] as const) {
      assert.equal((await buildGenerator('VertexAI', credential, apiUrl).generate({ modelId, prompt: 'A flower' })).ok, false);
      assert.ok(!(await listProviderModels('VertexAI', credential, apiUrl)).models.some((model) => model.id === modelId));
    }
    assert.equal(calls.length, 1);
    assert.equal((await listProviderModels('GoogleAI', 'key')).models[0]?.category, 'image');
  });
});

test('OpenRouter uses the bundled Nano Banana 3 model ID and its supported image tiers', async () => {
  const model = PROVIDER_MODELS_MAP.OpenRouter.find((profile) => profile.id === 'openrouter-nano-banana-3-image')!;
  assert.deepEqual(model.options.qualities, ['1K', '2K', '4K']);
  await mockFetch(() => Response.json({ choices: [{ message: { images: [
    { type: 'image_url', image_url: { url: `data:image/png;base64,${data}` } },
  ] } }] }), async (calls) => {
    const generator = buildGenerator('OpenRouter', 'key');
    assert.deepEqual(await generator.generate({
      modelId: model.modelId, prompt: 'A flower', aspectRatio: '4:5', imageSize: '4K', refImagesBase64: [data],
    }), { ok: true, imageBytes: bytes });
    assert.equal(calls[0].url, 'https://openrouter.ai/api/v1/chat/completions');
    assert.equal(calls[0].body.model, 'google/gemini-nano-banana-3');
    assert.deepEqual(calls[0].body.image_config, { aspect_ratio: '4:5', image_size: '4K' });
    assert.equal(calls[0].body.messages[0].content[0].image_url.url, `data:image/png;base64,${data}`);
  });
});

test('Google Omni can resume a background task after a generator is recreated', async () => {
  await mockFetch((call) => {
    if (call.method === 'POST') return Response.json({ id: 'omni-1', status: 'in_progress' });
    return Response.json({ status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'video', data, mime_type: 'video/mp4' }] }] });
  }, async (calls) => {
    const result = await buildVideoGenerator('GoogleAI', 'key').generate({
      modelId: 'veo-3.1-generate-preview',
      prompt: 'A city at dusk',
      refVideoUrls: ['https://media.example/source.mp4'],
      refImagesBase64: [data],
      duration: 15,
      aspectRatio: '9:16',
    });
    assert.deepEqual(result, { ok: true, status: 'processing', taskId: 'omni:omni-1' });
    assert.equal(calls[0].url, 'https://generativelanguage.googleapis.com/v1beta/interactions');
    assert.deepEqual(calls[0].body.response_format, { type: 'video', aspect_ratio: '9:16', resolution: '720p', duration: '10s' });
    assert.equal(calls[0].body.background, true);
    assert.equal(calls[0].body.input[1].uri, 'https://media.example/source.mp4');
    assert.deepEqual(await buildVideoGenerator('GoogleAI', 'key').checkStatus('omni:omni-1'), {
      status: 'completed', videoBytes: bytes, mimeType: 'video/mp4',
    });
    assert.match(calls[1].url, /\/interactions\/omni-1$/);
  });
});

test('Vertex Veo submits and polls the configured project endpoint', async () => {
  const taskId = 'projects/project/locations/us-central1/publishers/google/models/veo-3.1-fast-generate-001/operations/task';
  await mockFetch((call) => call.url.endsWith(':predictLongRunning')
    ? Response.json({ name: taskId })
    : Response.json({ done: true, response: { videos: [{ bytesBase64Encoded: data, mimeType: 'video/mp4' }] } }), async (calls) => {
    const generator = buildVideoGenerator('VertexAI', 'token', 'https://us-central1-aiplatform.googleapis.com/v1/projects/project/locations/us-central1');
    assert.deepEqual(await generator.generate({ modelId: 'veo-3.1-fast-generate-001', prompt: 'A city', refImagesBase64: [data, data], duration: 6, sound: 'off' }),
      { ok: true, status: 'processing', taskId });
    assert.equal(calls[0].headers.get('authorization'), 'Bearer token');
    assert.equal(calls[0].body.parameters.generateAudio, false);
    assert.equal(calls[0].body.instances[0].lastFrame.bytesBase64Encoded, data);
    assert.deepEqual(await generator.checkStatus(taskId), { status: 'completed', videoBytes: bytes, mimeType: 'video/mp4' });
    assert.match(calls[1].url, /:fetchPredictOperation$/);
    assert.deepEqual(calls[1].body, { operationName: taskId });
  });
});

test('Lyria 3.5 polls music and retains associated lyrics', async () => {
  await mockFetch((call) => call.method === 'POST'
    ? Response.json({ id: 'music-1' })
    : Response.json({ status: 'completed', steps: [{ type: 'model_output', content: [
      { type: 'text', text: 'Lyrics' }, { type: 'audio', data, mime_type: 'audio/wav' },
    ] }] }), async (calls) => {
    const generator = buildAudioGenerator('GoogleAI', 'key');
    assert.deepEqual(await generator.generate({
      modelId: 'lyria-3.5',
      prompt: 'A folk song',
      audioConfig: createDefaultAudioProjectConfig('music'),
      outputFormat: 'wav',
    }), { ok: true, status: 'processing', taskId: 'music-1' });
    assert.deepEqual(calls[0].body.response_format, { type: 'audio', mime_type: 'audio/wav' });
    assert.deepEqual(await generator.checkStatus!('music-1'), {
      status: 'completed', audioBytes: bytes, mimeType: 'audio/wav', text: 'Lyrics',
    });
  });
});

test('Lyria 4 sends text only and polls through Interactions', async () => {
  await mockFetch((call) => call.method === 'POST'
    ? Response.json({ id: 'music-4' })
    : Response.json({ status: 'completed', steps: [{ type: 'model_output', content: [
      { type: 'text', text: 'Song plan' }, { type: 'text', text: 'Lyrics' }, { type: 'audio', data, mime_type: 'audio/mpeg' },
    ] }] }), async (calls) => {
    const generator = buildAudioGenerator('GoogleAI', 'key');
    assert.deepEqual(await generator.generate({
      modelId: 'lyria-4',
      prompt: 'A synthwave anthem',
      audioConfig: createDefaultAudioProjectConfig('music'),
      outputFormat: 'mp3',
      refImages: [{ data, mimeType: 'image/png' }],
    }), { ok: true, status: 'processing', taskId: 'music-4' });
    assert.match(calls[0].url, /\/v1beta\/interactions$/);
    assert.equal(calls[0].body.model, 'lyria-4');
    assert.deepEqual(calls[0].body.input, [{ type: 'text', text: 'A synthwave anthem' }]);
    assert.deepEqual(calls[0].body.response_format, { type: 'audio' });
    assert.deepEqual(await generator.checkStatus!('music-4'), {
      status: 'completed', audioBytes: bytes, mimeType: 'audio/mpeg', text: 'Song plan\n\nLyrics',
    });
  });
});

test('GPT-6.2 assistant tool calls round-trip their Responses IDs and reasoning', async () => {
  await mockFetch(() => Response.json({
    id: 'resp_test',
    status: 'completed',
    output: [
      { type: 'reasoning', id: 'rs_test', encrypted_content: 'opaque', summary: [] },
      { type: 'function_call', call_id: 'call_test', name: 'lookup', arguments: '{"value":"hi"}' },
      { type: 'message', content: [{ type: 'output_text', text: 'Found it' }] },
    ],
  }), async (calls) => {
    const provider = buildChatProvider('OpenAI', 'key');
    const tools: Parameters<typeof provider.chat>[0]['tools'] = [{
      name: 'lookup',
      title: 'Lookup',
      description: 'Look up a value',
      inputSchema: { value: z.string() },
      category: 'read',
      annotations: { readOnlyHint: true, destructiveHint: false },
      handler: async () => ({ text: 'Found it' }),
    }];
    const user = { role: 'user', content: 'find it' } as const;
    const first = await provider.chat({ modelId: 'gpt-6.2-sol', messages: [user], tools, temperature: 0.5 });
    assert.equal(first.stopReason, 'tool_use');
    assert.equal(first.toolCalls[0].id, 'call_test');
    assert.match(calls[0].url, /\/v1\/responses$/);
    assert.equal(calls[0].body.temperature, undefined);
    await provider.chat({ modelId: 'gpt-6.2-sol', tools, messages: [
      user,
      { role: 'assistant', content: first.text, toolCalls: first.toolCalls },
      { role: 'tool', toolCallId: 'call_test', name: 'lookup', content: '{"ok":true}' },
    ] });
    assert.deepEqual(calls[1].body.input.filter((item: any) => item.type === 'reasoning' || item.type === 'function_call_output'), [
      { type: 'reasoning', id: 'rs_test', encrypted_content: 'opaque', summary: [] },
      { type: 'function_call_output', call_id: 'call_test', output: '{"ok":true}' },
    ]);
  });
});

test('GPT Image 2.6 sends high quality and transparent background through the configured endpoint', async () => {
  await mockFetch(() => Response.json({ data: [{ b64_json: data }] }), async (calls) => {
    const generator = buildGenerator('OpenAI', 'key', 'https://provider.example/v1');
    const result = await generator.generate({ modelId: 'gpt-image-2.6-flare', prompt: 'A coat', imageSize: 'max', background: 'transparent', format: 'png' });
    assert.deepEqual(result, { ok: true, imageBytes: bytes });
    assert.equal(calls[0].url, 'https://provider.example/v1/images/generations');
    assert.equal(calls[0].body.quality, 'max');
    assert.equal(calls[0].body.background, 'transparent');
  });
});

test('Gemini 4 Neon omits unsupported sampling', async () => {
  await mockFetch(() => Response.json({ candidates: [{ content: { parts: [{ text: 'response' }] }, finishReason: 'STOP' }] }), async (calls) => {
    for (const type of ['GoogleAI', 'VertexAI'] as const) {
      assert.equal((await buildTextGenerator(type, 'key').generate({ modelId: 'gemini-4-neon', prompt: 'hello', temperature: 0.7 })).ok, true);
    }
    for (const call of calls) {
      assert.match(call.url, /\/models\/gemini-4-neon:generateContent/);
      assert.equal(call.body.generationConfig.temperature, undefined);
    }
  });
});

test('Gemini Helium omits unsupported sampling, nests thinkingConfig for Gemma 4, and skips thought parts', async () => {
  assert.ok(PROVIDER_MODELS_MAP.GoogleAI.some((m) => m.id === 'google-gemini-helium-text' && m.modelId === 'gemini-helium' && m.category === 'text'));
  assert.ok(PROVIDER_MODELS_MAP.VertexAI.some((m) => m.id === 'vertex-gemini-helium-text' && m.modelId === 'gemini-helium' && m.category === 'text'));
  assert.ok(PROVIDER_MODELS_MAP.OpenRouter.some((m) => m.id === 'openrouter-gemini-helium-text' && m.modelId === 'google/gemini-helium' && m.category === 'text'));

  await mockFetch((call) => {
    if (call.url.includes('openrouter.ai')) {
      return Response.json({ choices: [{ message: { content: 'openrouter reply' }, finish_reason: 'stop' }] });
    }
    return Response.json({
      candidates: [{
        content: { parts: [{ text: 'internal reasoning', thought: true }, { text: 'final reply' }] },
        finishReason: 'STOP',
      }],
    });
  }, async (calls) => {
    for (const type of ['GoogleAI', 'VertexAI'] as const) {
      const res = await buildTextGenerator(type, 'key').generate({ modelId: 'gemini-helium', prompt: 'hello', temperature: 0.7 });
      assert.deepEqual(res, { ok: true, text: 'final reply' });
    }
    assert.match(calls[0].url, /\/models\/gemini-helium:generateContent/);
    assert.equal(calls[0].body.generationConfig.temperature, undefined);
    assert.equal(calls[0].body.thinkingConfig, undefined);
    assert.equal(calls[0].body.generationConfig.thinkingConfig, undefined);

    assert.match(calls[1].url, /\/models\/gemini-helium:generateContent/);
    assert.equal(calls[1].body.generationConfig.temperature, undefined);

    const orRes = await buildTextGenerator('OpenRouter', 'key').generate({ modelId: 'google/gemini-helium', prompt: 'hello', temperature: 0.7 });
    assert.deepEqual(orRes, { ok: true, text: 'openrouter reply' });
    assert.equal(calls[2].url, 'https://openrouter.ai/api/v1/chat/completions');
    assert.equal(calls[2].body.model, 'google/gemini-helium');
    assert.equal('temperature' in calls[2].body, false);

    assert.equal((await buildTextGenerator('GoogleAI', 'key').generate({ modelId: 'gemma-4-31b-it', prompt: 'hello' })).ok, true);
    assert.equal(calls[3].body.thinkingConfig, undefined);
    assert.deepEqual(calls[3].body.generationConfig.thinkingConfig, { thinkingLevel: 'HIGH' });
  });
});

test('replicate new official models use model-specific prediction endpoints', async () => {
  await mockFetch(() => Response.json({ id: 'prediction', status: 'starting' }), async (calls) => {
    await buildGenerator('Replicate', 'key').generate({ modelId: 'black-forest-labs/flux-3-image', prompt: 'A tree', imageSize: '2k', refImagesBase64: [data] });
    assert.match(calls[0].url, /\/models\/black-forest-labs\/flux-3-image\/predictions$/);
    assert.equal(calls[0].body.version, undefined);
    assert.deepEqual(calls[0].body.input.images, [`data:image/png;base64,${data}`]);
    await buildVideoGenerator('Replicate', 'key').generate({ modelId: 'bytedance/seedance-2.5', prompt: 'Animate', refImagesBase64: [data, data] });
    assert.match(calls[1].url, /\/models\/bytedance\/seedance-2.5\/predictions$/);
    assert.equal(calls[1].body.input.aspect_ratio, 'adaptive');
    assert.ok(calls[1].body.input.last_frame_image);
  });
});

test('MiniMax routes H3 image edits and Speech 2.8 to their own endpoints', async () => {
  await mockFetch((call) => call.method === 'GET' ? new Response(bytes)
    : call.url.endsWith('/t2a_v2') ? Response.json({ data: { audio: bytes.toString('hex') } })
    : Response.json({ data: [{ url: 'https://media.example/result' }] }), async (calls) => {
    assert.equal((await buildGenerator('MiniMax', 'key').generate({
      modelId: 'MiniMax-H3-Image', prompt: 'recolor', refImageUrls: ['https://media.example/source.png'], aspectRatio: '16:9', imageSize: '2K',
    })).ok, true);
    assert.match(calls[0].url, /\/v1\/images\/edits$/);
    assert.deepEqual(calls[0].body.images, [{ image_url: 'https://media.example/source.png' }]);
    assert.equal(calls[0].body.area, '2K');
    assert.equal((await buildAudioGenerator('MiniMax', 'key').generate({
      modelId: 'speech-2.8-hd', prompt: 'Hello', audioConfig: createDefaultAudioProjectConfig('tts'),
    })).ok, true);
    assert.match(calls[2].url, /\/v1\/t2a_v2$/);
    assert.equal(calls[2].body.voice_setting.voice_id, 'English_expressive_narrator');
  });
});

test('APIMart distinguishes Kling long-image variants and Seedance Flash fields', async () => {
  await mockFetch(() => Response.json({ code: 202, data: { id: 'task', status: 'pending' } }), async (calls) => {
    const image = buildGenerator('APIMart', 'key');
    const url = 'https://media.example/product.png';
    assert.equal((await image.generate({ modelId: 'kling-v4-long-image', modelVariant: 'webpage', prompt: 'Coffee', imageSize: '2K', refImageUrls: [url] })).ok, true);
    assert.deepEqual(calls[0].body, {
      model: 'kling-v4-long-image', prompt: 'Coffee', resolution: '2K', skill: 'webpage',
      image_with_roles: [{ url, role: 'style' }],
    });
    assert.equal((await image.generate({ modelId: 'kling-v4-long-image', modelVariant: 'ecommerce', prompt: 'Coffee', refImageUrls: [url] })).ok, true);
    assert.deepEqual(calls[1].body.image_urls, [url]);
    assert.equal(calls[1].body.skill, 'ecommerce');
    const video = buildVideoGenerator('APIMart', 'key');
    assert.equal((await video.generate({ modelId: 'seedance-2-5-flash', prompt: 'A city', aspectRatio: '9:16', resolution: '1080p', sound: 'off' })).ok, true);
    assert.equal(calls[2].body.size, '9:16');
    assert.equal(calls[2].body.resolution, '720p');
    assert.equal(calls[2].body.generate_audio, false);
  });
});

test('APIMart sends Seedance 2.6 with its own resolutions and auto duration', async () => {
  await mockFetch(() => Response.json({ code: 200, data: [{ status: 'submitted', task_id: 'task_1' }] }), async (calls) => {
    const video = buildVideoGenerator('APIMart', 'key');
    const result = await video.generate({
      modelId: 'seedance-2-6', prompt: 'A fox', aspectRatio: '16:9', resolution: '4K', duration: -1, sound: 'on',
      refImageUrls: ['https://media.example/a.png'], refVideoUrls: ['https://media.example/v.mp4'], refAudioUrls: ['https://media.example/a.mp3'],
    });
    assert.deepEqual(result, { ok: true, status: 'processing', taskId: 'task_1' });
    assert.deepEqual(calls[0].body, {
      model: 'seedance-2-6', prompt: 'A fox', size: '16:9', resolution: '4k', duration: -1, generate_audio: true,
      image_urls: ['https://media.example/a.png'], video_urls: ['https://media.example/v.mp4'], audio_urls: ['https://media.example/a.mp3'],
    });
    assert.equal((await video.generate({ modelId: 'seedance-2-6', prompt: 'A fox', resolution: '480p', duration: 45, sound: 'off' })).ok, true);
    assert.equal(calls[1].body.resolution, '720p');
    assert.equal(calls[1].body.duration, 5);
    assert.equal(calls[1].body.generate_audio, false);
  });
});

test('APIMart sends HappyWan with 4K HDR, auto duration and reference images', async () => {
  await mockFetch(() => Response.json({ code: 200, data: [{ status: 'submitted', task_id: 'task_1' }] }), async (calls) => {
    const video = buildVideoGenerator('APIMart', 'key');
    const result = await video.generate({
      modelId: 'happywan-prime', prompt: 'A fox', aspectRatio: '16:9', resolution: '4K HDR', duration: -1, sound: 'off', seed: 7,
    });
    assert.deepEqual(result, { ok: true, status: 'processing', taskId: 'task_1' });
    assert.deepEqual(calls[0].body, {
      model: 'happywan-prime', prompt: 'A fox', aspect_ratio: '16:9', resolution: '4K', dynamic_range: 'hdr', duration: -1, audio: false,
    });
    const refs = ['https://media.example/a.png', 'https://media.example/b.png', 'https://media.example/c.png'];
    assert.equal((await video.generate({ modelId: 'happywan', prompt: 'A fox', resolution: '4K', duration: 45, refImageUrls: refs })).ok, true);
    assert.equal(calls[1].body.resolution, '720P');
    assert.equal(calls[1].body.duration, 45);
    assert.equal(calls[1].body.dynamic_range, undefined);
    assert.equal(calls[1].body.generation_type, 'reference');
    assert.equal((await video.generate({ modelId: 'happywan', prompt: 'A fox', refImageUrls: refs.slice(0, 2) })).ok, true);
    assert.equal(calls[2].body.generation_type, undefined);
  });
});

test('APIMart sends Muse Video 2 Ext with generate_audio and no seed', async () => {
  await mockFetch(() => Response.json({ code: 200, data: [{ status: 'submitted', task_id: 'task_1' }] }), async (calls) => {
    const video = buildVideoGenerator('APIMart', 'key');
    assert.equal((await video.generate({
      modelId: 'muse-video-2-ext', prompt: 'Waves', aspectRatio: '21:9', resolution: '1080p', duration: 30, sound: 'off', seed: 7,
      refVideoUrls: ['https://media.example/v.mp4'], refAudioUrls: ['https://media.example/a.mp3'],
    })).ok, true);
    assert.deepEqual(calls[0].body, {
      model: 'muse-video-2-ext', prompt: 'Waves', aspect_ratio: '21:9', resolution: '720p', duration: 30, generate_audio: false,
      video_urls: ['https://media.example/v.mp4'], audio_urls: ['https://media.example/a.mp3'],
    });
  });
});

test('APIMart sends Veo 3.1 Ext frames or references without seed, and rejects extra images', async () => {
  await mockFetch(() => Response.json({ code: 200, data: [{ status: 'submitted', task_id: 'task_1' }] }), async (calls) => {
    const video = buildVideoGenerator('APIMart', 'key');
    const refs = ['https://media.example/a.png', 'https://media.example/b.png', 'https://media.example/c.png'];
    assert.equal((await video.generate({
      modelId: 'veo3.1-fast', prompt: 'Lake', aspectRatio: '9:16', resolution: '4k', duration: 8, seed: 7, refImageUrls: refs,
    })).ok, true);
    assert.deepEqual(calls[0].body, {
      model: 'veo3.1-fast', prompt: 'Lake', aspect_ratio: '9:16', resolution: '4k', duration: 8, image_urls: refs, generation_type: 'reference',
    });
    assert.equal((await video.generate({
      modelId: 'veo3.1-quality', prompt: 'Lake', seed: 7, refImageUrls: refs.slice(0, 2),
    })).ok, true);
    assert.deepEqual(calls[1].body, {
      model: 'veo3.1-quality', prompt: 'Lake', aspect_ratio: '16:9', resolution: '720p', duration: 8, image_urls: refs.slice(0, 2),
    });
    assert.equal((await video.generate({ modelId: 'veo3.1-quality', prompt: 'x', refImageUrls: refs })).ok, false);
    assert.equal((await video.generate({ modelId: 'veo3.1-lite', prompt: 'x', refImageUrls: refs.slice(0, 1) })).ok, false);
    assert.equal(calls.length, 2);
  });
});

test('APIMart sends Gemini Omni 1.2 Flash Ext with duration, or as an edit of a source video', async () => {
  await mockFetch(() => Response.json({ code: 200, data: [{ status: 'submitted', task_id: 'task_1' }] }), async (calls) => {
    const video = buildVideoGenerator('APIMart', 'key');
    const refs = ['https://media.example/a.png', 'https://media.example/b.png'];
    assert.equal((await video.generate({
      modelId: 'gemini-omni-1.2-flash-ext', prompt: 'Lake', aspectRatio: '1:1', resolution: '4k', duration: 15, seed: 7, refImageUrls: refs,
    })).ok, true);
    assert.deepEqual(calls[0].body, {
      model: 'gemini-omni-1.2-flash-ext', prompt: 'Lake', aspect_ratio: '16:9', resolution: '4k', duration: 15, image_urls: refs,
    });
    assert.equal((await video.generate({
      modelId: 'gemini-omni-1.2-flash-ext', prompt: 'Make it night', aspectRatio: '9:16', duration: 8, refVideoUrls: ['https://media.example/v.mp4'],
    })).ok, true);
    assert.deepEqual(calls[1].body, {
      model: 'gemini-omni-1.2-flash-ext', prompt: 'Make it night', aspect_ratio: '9:16', resolution: '720p',
      video_urls: ['https://media.example/v.mp4'], omni_reference_task_type: 'edit',
    });
    const tooMany = await video.generate({
      modelId: 'gemini-omni-1.2-flash-ext', prompt: 'x', refVideoUrls: ['https://media.example/v.mp4', 'https://media.example/w.mp4'],
    });
    assert.equal(tooMany.ok, false);
    assert.equal(calls.length, 2);
  });
});

test('BytePlus sends Seedream 5.5 dimensions and routes Seedance 2.5 Flash', async () => {
  await mockFetch((call) => call.url.includes('/images/generations')
    ? Response.json({ data: [{ b64_json: data }] })
    : Response.json({ id: 'task' }), async (calls) => {
    await buildGenerator('BytePlus', 'key').generate({ modelId: 'dola-seedream-5-5-261028', prompt: 'A sketch', aspectRatio: '1:1', imageSize: '1.5K' });
    assert.equal(calls[0].body.model, 'dola-seedream-5-5-261028');
    assert.equal(calls[0].body.size, '1536x1536');
    const result = await buildVideoGenerator('BytePlus', 'key').generate({ modelId: 'dreamina-seedance-2-5-flash-261115', prompt: 'A dog', resolution: '480p' });
    assert.deepEqual(result, { ok: true, status: 'processing', taskId: 'task' });
    assert.equal(calls[1].body.model, 'dreamina-seedance-2-5-flash-261115');
    assert.equal(calls[1].body.resolution, '480p');
  });
});

test('FLUX 3 uses its native image array instead of FLUX.2 fields', async () => {
  await mockFetch(() => Response.json({ polling_url: 'https://api.bfl.ai/v1/get_result?id=job' }), async (calls) => {
    const generator = buildGenerator('BlackForestLabs', 'key');
    assert.equal((await generator.generate({ modelId: 'flux-3-image', prompt: 'A tree', imageSize: '2k', aspectRatio: '16:9', refImagesBase64: [data] })).ok, true);
    assert.equal(calls[0].url, 'https://api.bfl.ai/v1/flux-3-image');
    assert.deepEqual(calls[0].body, { prompt: 'A tree', resolution: '2k', aspect_ratio: '16:9', images: [`data:image/png;base64,${data}`] });
  });
});

test('FLUX 3.1 sends its mode and megapixel resolution without unsupported fields', async () => {
  await mockFetch(() => Response.json({ polling_url: 'https://api.bfl.ai/v1/get_result?id=job' }), async (calls) => {
    const generator = buildGenerator('BlackForestLabs', 'key');
    assert.equal((await generator.generate({ modelId: 'flux-3.1-image', modelVariant: 'fast', prompt: 'A tree', imageSize: '4MP', aspectRatio: '7:5', seed: 7, refImagesBase64: [data] })).ok, true);
    assert.equal(calls[0].url, 'https://api.bfl.ai/v1/flux-3.1-image');
    assert.deepEqual(calls[0].body, { prompt: 'A tree', mode: 'fast', resolution: '4MP', aspect_ratio: '7:5', images: [`data:image/png;base64,${data}`] });

    assert.equal((await generator.generate({ modelId: 'flux-3.1-image', modelVariant: 'quality', prompt: 'A tree', imageSize: '16MP', aspectRatio: 'auto' })).ok, true);
    assert.deepEqual(calls[1].body, { prompt: 'A tree', mode: 'quality', resolution: '16MP', aspect_ratio: 'auto' });
  });
});

test('Gemini 3.8 TTS sends individual turns with the matching speaker and voice', async () => {
  await mockFetch(() => Response.json({ candidates: [{
    content: { parts: [{ inlineData: { data, mimeType: 'audio/L16;rate=24000' } }] },
    finishReason: 'STOP',
  }] }), async (calls) => {
    const generator = buildAudioGenerator('VertexAI', 'token', 'https://aiplatform.googleapis.com/v1/projects/project/locations/global');
    assert.equal((await generator.generate({
      modelId: 'gemini-3.8-flash-tts',
      prompt: 'Read in a calm tone.\nAlice: Good morning.\nBob: Good morning to you.',
      audioConfig: { kind: 'remix-audio-tts', mode: 'multi', speakers: [{ name: 'Alice', voice: 'Kore' }, { name: 'Bob', voice: 'Puck' }] },
    })).ok, true);
    assert.equal(calls[0].headers.get('authorization'), 'Bearer token');
    assert.match(calls[0].url, /\/v1\/projects\/project\/locations\/global\/publishers\/google\/models\/gemini-3\.8-flash-tts:generateContent$/);
    assert.deepEqual(calls[0].body.contents[0].parts, [
      { text: 'Good morning.', speechMetadata: { speaker: 'Alice', style: 'Read in a calm tone.' } },
      { text: 'Good morning to you.', speechMetadata: { speaker: 'Bob' } },
    ]);
    assert.deepEqual(calls[0].body.generationConfig.speechConfig.multiSpeakerVoiceConfig.speakerVoiceConfigs[1], {
      speaker: 'Bob', voiceConfig: { voice: 'Puck' },
    });
  });
});

test('Kimi K3.1 omits fixed sampling and retains reasoning with tool calls', async () => {
  await mockFetch(() => Response.json({ choices: [{ message: {
    content: null,
    reasoning_content: 'Plan the lookup.',
    tool_calls: [{ id: 'call_kimi', type: 'function', function: { name: 'lookup', arguments: '{ "value": "hi" }' } }],
  }, finish_reason: 'tool_calls' }] }), async (calls) => {
    const provider = buildChatProvider('Kimi', 'key');
    const user = { role: 'user', content: 'find it' } as const;
    const first = await provider.chat({ modelId: 'kimi-k3.1-pro', messages: [user], tools: [], temperature: 0.5 });
    assert.equal(first.stopReason, 'tool_use');
    assert.equal(calls[0].body.temperature, undefined);
    await provider.chat({ modelId: 'kimi-k3.1-pro', tools: [], messages: [
      user,
      { role: 'assistant', content: first.text, toolCalls: first.toolCalls },
      { role: 'tool', toolCallId: 'call_kimi', name: 'lookup', content: 'hi' },
    ] });
    assert.equal(calls[1].body.messages[1].reasoning_content, 'Plan the lookup.');
    assert.equal(calls[1].body.messages[1].tool_calls[0].function.arguments, '{ "value": "hi" }');
  });
});
