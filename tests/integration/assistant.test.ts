// The in-app assistant, with the local mock as its model: plain replies, read
// tools that run at once, and write tools that wait for the user's approval.
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { startMockProvider, type MockProvider } from '../support/mock-provider.mjs';
import { createTestApp, type TestApp, type TestClient, type TestUser } from '../support/test-app';

let ctx: TestApp;
let mock: MockProvider;
let user: TestUser;
let api: TestClient;
let providerId: string;

const MODEL = 'openai-gpt-6.1-terra-text';

beforeAll(async () => {
  mock = await startMockProvider();
  ctx = await createTestApp();
  user = await ctx.createUser();
  api = ctx.client(user);
  providerId = (await api.post('/api/providers', { name: 'Mock', type: 'OpenAI', apiKey: 'test-key', apiUrl: mock.url })).body.id;
});

afterAll(async () => {
  await ctx?.close();
  await mock?.close();
});

/** The turn streams NDJSON frames; the last one is the result. */
function frames(text: string): any[] {
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

async function newConversation(extra: Record<string, unknown> = {}) {
  const res = await api.post('/api/assistant/conversations', { providerId, modelConfigId: MODEL, ...extra });
  expect(res.status).toBe(201);
  return res.body.conversation.id as string;
}

describe('assistant turns', () => {
  test('a message gets the model reply, and both are saved', async () => {
    const id = await newConversation();
    const res = await api.post(`/api/assistant/conversations/${id}/messages`, { content: 'hello there' });
    expect(res.status).toBe(200);
    const result = frames(res.text).at(-1);
    expect(result).toMatchObject({ type: 'result', kind: 'final' });
    expect(JSON.stringify(result.message)).toContain('Mock reply: hello there');

    const saved = await api.get(`/api/assistant/conversations/${id}`);
    expect(saved.text).toContain('hello there');
    expect(saved.text).toContain('Mock reply: hello there');
  });

  test('a read-only tool runs without asking', async () => {
    const id = await newConversation();
    const res = await api.post(`/api/assistant/conversations/${id}/messages`, { content: 'what do I have? [[tool:list_libraries {}]]' });
    const all = frames(res.text);
    expect(all.at(-1)).toMatchObject({ type: 'result', kind: 'final' });
    expect(JSON.stringify(all.at(-1).message)).toContain('Done: list_libraries');
    expect(all.some((f) => f.event?.type === 'confirmation_required')).toBe(false);
  });

  test('a write tool waits for approval, then runs once approved', async () => {
    const id = await newConversation();
    const ask = await api.post(`/api/assistant/conversations/${id}/messages`, {
      content: 'make one [[tool:create_library {"name":"Made by chat","type":"text"}]]',
    });
    const pending = frames(ask.text).at(-1);
    expect(pending).toMatchObject({ type: 'result', kind: 'awaiting_confirmation' });
    expect(await ctx.prisma.library.count({ where: { userId: user.id, name: 'Made by chat' } })).toBe(0);

    const confirm = await api.post(`/api/assistant/conversations/${id}/confirm`, { confirmationId: pending.confirmation.id, decision: 'confirm' });
    expect(frames(confirm.text).at(-1)).toMatchObject({ type: 'result', kind: 'final' });
    expect(await ctx.prisma.library.count({ where: { userId: user.id, name: 'Made by chat' } })).toBe(1);
  });

  test('a cancelled write tool does nothing', async () => {
    const id = await newConversation();
    const ask = await api.post(`/api/assistant/conversations/${id}/messages`, {
      content: 'make one [[tool:create_library {"name":"Never made","type":"text"}]]',
    });
    const pending = frames(ask.text).at(-1);
    expect(pending.kind).toBe('awaiting_confirmation');
    await api.post(`/api/assistant/conversations/${id}/confirm`, { confirmationId: pending.confirmation.id, decision: 'cancel' });
    expect(await ctx.prisma.library.count({ where: { userId: user.id, name: 'Never made' } })).toBe(0);
  });

  test("another user cannot approve someone else's pending action", async () => {
    const id = await newConversation();
    const ask = await api.post(`/api/assistant/conversations/${id}/messages`, {
      content: 'make one [[tool:create_library {"name":"Approved by stranger","type":"text"}]]',
    });
    const pending = frames(ask.text).at(-1);
    const stranger = ctx.client(await ctx.createUser());
    const res = await stranger.post(`/api/assistant/conversations/${id}/confirm`, { confirmationId: pending.confirmation.id, decision: 'confirm' });
    expect(res.status).toBeGreaterThanOrEqual(200);
    expect(await ctx.prisma.library.count({ where: { name: 'Approved by stranger' } })).toBe(0);
  });

  test('the model only ever saw the test key', () => {
    const chats = mock.requests.filter((r) => r.path === '/v1/chat/completions');
    expect(chats.length).toBeGreaterThan(0);
    expect(new Set(chats.map((r) => r.authorization))).toEqual(new Set(['Bearer test-key']));
  });
});

describe('instructions and memory', () => {
  /** The system prompt of the latest model call. */
  const lastSystemPrompt = () => {
    const call: any = mock.requests.filter((r) => r.path === '/v1/chat/completions').at(-1);
    return JSON.stringify(call.body.messages[0]);
  };
  const lastToolNames = () => {
    const call: any = mock.requests.filter((r) => r.path === '/v1/chat/completions').at(-1);
    return (call.body.tools ?? []).map((tool: any) => tool.function?.name ?? tool.name) as string[];
  };
  const send = async (content: string, id?: string) => {
    const conversationId = id ?? await newConversation();
    const res = await api.post(`/api/assistant/conversations/${conversationId}/messages`, { content });
    return { conversationId, result: frames(res.text).at(-1) };
  };

  test('both reach the model in every chat, and memory can be turned off', async () => {
    expect((await api.get('/api/assistant/settings')).body).toMatchObject({ customInstructions: '', memoryEnabled: true });
    await api.put('/api/assistant/settings', { customInstructions: '  Always answer in haiku.  ' });
    const memory = await api.post('/api/assistant/memories', { content: 'Prefers\n\n## square images' });
    expect(memory.status).toBe(201);
    expect(memory.body.content).toBe('Prefers ## square images');

    await send('hi');
    expect(lastSystemPrompt()).toContain('Always answer in haiku.');
    expect(lastSystemPrompt()).toContain('Prefers ## square images');
    expect(lastToolNames()).toContain('save_memory');

    await api.put('/api/assistant/settings', { memoryEnabled: false });
    await send('hi again');
    expect(lastSystemPrompt()).toContain('Always answer in haiku.');
    expect(lastSystemPrompt()).not.toContain('Prefers ## square images');
    expect(lastToolNames()).not.toContain('save_memory');
    expect(lastToolNames()).not.toContain('delete_memory');

    await api.put('/api/assistant/settings', { memoryEnabled: true, customInstructions: '' });
    await send('hi once more');
    expect(lastSystemPrompt()).not.toContain('<user_instructions>');
  });

  test('the assistant saves a memory only once the user approves', async () => {
    const { conversationId, result } = await send('remember [[tool:save_memory {"content":"Shoots on film"}]]');
    expect(result.kind).toBe('awaiting_confirmation');
    expect(result.confirmation.summary).toContain('Shoots on film');
    expect(await ctx.prisma.assistantMemory.count({ where: { userId: user.id, content: 'Shoots on film' } })).toBe(0);
    await api.post(`/api/assistant/conversations/${conversationId}/confirm`, { confirmationId: result.confirmation.id, decision: 'confirm' });
    expect(await ctx.prisma.assistantMemory.count({ where: { userId: user.id, content: 'Shoots on film' } })).toBe(1);
  });

  test('memories are private to their user and validated', async () => {
    const { body } = await api.post('/api/assistant/memories', { content: 'Mine' });
    const stranger = ctx.client(await ctx.createUser());
    expect((await stranger.get('/api/assistant/memories')).body.items).toEqual([]);
    expect((await stranger.patch(`/api/assistant/memories/${body.id}`, { content: 'Theirs' })).status).toBe(404);
    expect((await stranger.delete(`/api/assistant/memories/${body.id}`)).status).toBe(404);
    expect((await api.patch(`/api/assistant/memories/${body.id}`, { content: 'Still mine' })).body.content).toBe('Still mine');
    expect((await api.post('/api/assistant/memories', { content: '   ' })).status).toBe(400);
    expect((await api.post('/api/assistant/memories', { content: 'x'.repeat(501) })).status).toBe(400);
    expect((await api.delete(`/api/assistant/memories/${body.id}`)).status).toBe(200);
  });

  test('the number of memories is limited', async () => {
    const other = await ctx.createUser();
    await ctx.prisma.assistantMemory.createMany({
      data: Array.from({ length: 100 }, (_, i) => ({ userId: other.id, content: `Fact ${i}` })),
    });
    expect((await ctx.client(other).post('/api/assistant/memories', { content: 'One more' })).status).toBe(409);
  });
});
