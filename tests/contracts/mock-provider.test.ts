// Proves the app's own OpenAI-compatible clients work against the local mock
// provider, so the integration and end-to-end tests can rely on it.
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { buildChatProvider } from '../../server/assistant/chat-provider-factory';
import { createUpdateStepsTool } from '../../server/assistant/update-steps-tool';
import { buildGenerator } from '../../server/generators/build-generator';
import { buildTextGenerator } from '../../server/generators/build-text-generator';
import { MOCK_PNG_BASE64, startMockProvider, type MockProvider } from '../support/mock-provider.mjs';

let mock: MockProvider;
beforeAll(async () => { mock = await startMockProvider(); });
afterAll(async () => { await mock.close(); });

describe('mock provider', () => {
  test('image generation returns the fixed PNG', async () => {
    const generator = buildGenerator('OpenAI', 'test-key', mock.url);
    const result = await generator.generate({ prompt: 'a cat', modelId: 'gpt-image-1' } as any);
    expect(result.ok).toBe(true);
    expect((result as any).imageBytes.equals(Buffer.from(MOCK_PNG_BASE64, 'base64'))).toBe(true);
    const request = mock.requests.at(-1)!;
    expect(request.path).toBe('/v1/images/generations');
    expect(request.authorization).toBe('Bearer test-key');
    expect(request.body.prompt).toBe('a cat');
  });

  test('text generation echoes the prompt', async () => {
    const generator = buildTextGenerator('OpenAI', 'test-key', mock.url);
    const result = await generator.generate({ prompt: 'write a caption', modelId: 'mock-chat' } as any);
    expect(result).toEqual({ ok: true, text: 'Mock reply: write a caption' });
  });

  test('chat answers with a tool call when asked, then with a final reply', async () => {
    const chat = buildChatProvider('OpenAI', 'test-key', mock.url);
    const tools = [createUpdateStepsTool()];
    const first = await chat.chat({
      modelId: 'mock-chat',
      tools: tools as any,
      messages: [{ role: 'user', content: 'plan it [[tool:update_steps {"steps":[]}]]' }] as any,
    });
    expect(first.toolCalls).toEqual([expect.objectContaining({ name: 'update_steps', arguments: { steps: [] } })]);

    const second = await chat.chat({
      modelId: 'mock-chat',
      tools: tools as any,
      messages: [
        { role: 'user', content: 'plan it' },
        { role: 'assistant', content: '', toolCalls: first.toolCalls },
        { role: 'tool', content: '{"ok":true}', toolCallId: first.toolCalls[0].id, toolName: 'update_steps' },
      ] as any,
    });
    expect(second.text).toBe('Done: update_steps');
    expect(second.toolCalls).toEqual([]);
  });

  test('models on the Responses API get the same replies', async () => {
    const chat = buildChatProvider('OpenAI', 'test-key', mock.url);
    const tools = [createUpdateStepsTool()];
    const first = await chat.chat({
      modelId: 'gpt-6.2-astra',
      tools: tools as any,
      messages: [{ role: 'user', content: 'plan [[tool:update_steps {"steps":[]}]]' }] as any,
    });
    expect(mock.requests.at(-1)!.path).toBe('/v1/responses');
    expect(first.toolCalls).toEqual([expect.objectContaining({ name: 'update_steps' })]);
    const second = await chat.chat({
      modelId: 'gpt-6.2-astra',
      tools: tools as any,
      messages: [
        { role: 'user', content: 'plan' },
        { role: 'assistant', content: '', toolCalls: first.toolCalls },
        { role: 'tool', content: '{}', toolCallId: first.toolCalls[0].id, toolName: 'update_steps' },
      ] as any,
    });
    expect(second.text).toBe('Done: update_steps');
    const plain = await chat.chat({ modelId: 'gpt-6.2-astra', tools: [], messages: [{ role: 'user', content: 'hi' }] as any });
    expect(plain.text).toBe('Mock reply: hi');
  });
});
