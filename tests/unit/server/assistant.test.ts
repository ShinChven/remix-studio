import { describe, expect, test } from 'vitest';
import { buildAskUserResult } from '../../../server/assistant/ask-user-tool';
import { AssistantTurnHub, TurnAlreadyRunningError, type TurnFrame } from '../../../server/assistant/assistant-turn-hub';
import { estimateMessages, estimateTokens, IMAGE_TOKEN_ESTIMATE, sumCategories } from '../../../server/assistant/context-estimate';
import { extractAssistantResourceTarget } from '../../../server/assistant/resource-target';
import { wrapToolResult } from '../../../server/assistant/system-prompt';

/** A promise the test resolves by hand, to hold a turn open. */
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

describe('AssistantTurnHub', () => {
  test('runs a turn, streams its status, and ends with the result', async () => {
    const hub = new AssistantTurnHub();
    const gate = deferred();
    hub.start({
      userId: 'u1',
      conversationId: 'c1',
      kind: 'message',
      execute: async (emit) => {
        emit({ type: 'provider_thinking' } as any);
        await gate.promise;
        return { type: 'result', kind: 'final' };
      },
    });
    expect(hub.isActive('c1')).toBe(true);
    expect(hub.getActive('c1')).toMatchObject({ kind: 'message', lastSeq: 1, stopping: false });

    const frames: TurnFrame[] = [];
    const attached = hub.attach('c1', 0, (f) => frames.push(f))!;
    expect(attached.live).toBe(true);
    gate.resolve();
    await attached.waitForFinish();

    expect(frames.map((f) => f.type)).toEqual(['status', 'result']);
    expect(frames.map((f) => f.seq)).toEqual([1, 2]);
    expect(hub.isActive('c1')).toBe(false);
  });

  test('refuses a second turn in the same conversation, but not in another', () => {
    const hub = new AssistantTurnHub();
    const gate = deferred();
    const execute = async () => { await gate.promise; return { type: 'result' }; };
    hub.start({ userId: 'u1', conversationId: 'c1', kind: 'message', execute });
    expect(() => hub.start({ userId: 'u1', conversationId: 'c1', kind: 'message', execute })).toThrow(TurnAlreadyRunningError);
    expect(() => hub.start({ userId: 'u1', conversationId: 'c2', kind: 'message', execute })).not.toThrow();
    gate.resolve();
  });

  test('a reconnecting client gets only the frames after the last one it saw', async () => {
    const hub = new AssistantTurnHub();
    const gate = deferred();
    hub.start({
      userId: 'u1', conversationId: 'c1', kind: 'message',
      execute: async (emit) => {
        emit({ type: 'tool_started', name: 'a' } as any);
        emit({ type: 'tool_started', name: 'b' } as any);
        emit({ type: 'tool_started', name: 'c' } as any);
        await gate.promise;
        return { type: 'result' };
      },
    });
    await Promise.resolve();
    const seen: number[] = [];
    const attached = hub.attach('c1', 2, (f) => seen.push(f.seq))!;
    gate.resolve();
    await attached.waitForFinish();
    expect(seen).toEqual([3, 4]);
  });

  test('a finished turn can still be replayed by a late client', async () => {
    const hub = new AssistantTurnHub();
    hub.start({ userId: 'u1', conversationId: 'c1', kind: 'message', execute: async () => ({ type: 'result', kind: 'final' }) });
    await hub.waitForIdle('c1');
    const frames: TurnFrame[] = [];
    const attached = hub.attach('c1', 0, (f) => frames.push(f))!;
    expect(attached.live).toBe(false);
    expect(frames).toEqual([{ seq: 1, type: 'result', kind: 'final' }]);
  });

  test('a turn that throws ends with an error frame instead of hanging', async () => {
    const hub = new AssistantTurnHub();
    hub.start({ userId: 'u1', conversationId: 'c1', kind: 'message', execute: async () => { throw new Error('boom'); } });
    await hub.waitForIdle('c1');
    const frames: TurnFrame[] = [];
    hub.attach('c1', 0, (f) => frames.push(f));
    expect(frames).toEqual([{ seq: 1, type: 'error', error: 'boom' }]);
  });

  test('stop aborts the turn signal and tells attached clients first', async () => {
    const hub = new AssistantTurnHub();
    let signal!: AbortSignal;
    hub.start({
      userId: 'u1', conversationId: 'c1', kind: 'message',
      execute: (_emit, s) => {
        signal = s;
        return new Promise((resolve) => s.addEventListener('abort', () => resolve({ type: 'result', kind: 'stopped' })));
      },
    });
    const frames: TurnFrame[] = [];
    const attached = hub.attach('c1', 0, (f) => frames.push(f))!;
    expect(hub.cancel('c1')).toBe(true);
    expect(signal.aborted).toBe(true);
    await attached.waitForFinish();
    expect(frames.map((f) => (f.type === 'status' ? f.event.type : f.type))).toEqual(['stop_requested', 'result']);
    expect(hub.cancel('c1')).toBe(false);
  });

  test('consecutive thinking updates from one agent are coalesced', async () => {
    const hub = new AssistantTurnHub();
    const gate = deferred();
    hub.start({
      userId: 'u1', conversationId: 'c1', kind: 'message',
      execute: async (emit) => {
        emit({ type: 'provider_thinking', agentId: 'a' } as any);
        emit({ type: 'provider_thinking', agentId: 'a' } as any);
        emit({ type: 'provider_thinking', agentId: 'b' } as any);
        await gate.promise;
        return { type: 'result' };
      },
    });
    await Promise.resolve();
    const seqs: number[] = [];
    hub.attach('c1', 0, (f) => seqs.push(f.seq));
    expect(seqs).toEqual([2, 3]);
    gate.resolve();
  });

  test('a subscriber that throws does not break the turn', async () => {
    const hub = new AssistantTurnHub();
    const gate = deferred();
    hub.start({ userId: 'u1', conversationId: 'c1', kind: 'message', execute: async (emit) => { await gate.promise; emit({ type: 'x' } as any); return { type: 'result' }; } });
    hub.attach('c1', 0, () => { throw new Error('dead socket'); });
    const frames: TurnFrame[] = [];
    const healthy = hub.attach('c1', 0, (f) => frames.push(f))!;
    gate.resolve();
    await healthy.waitForFinish();
    expect(frames).toHaveLength(2);
  });

  test('discarding a conversation aborts its running turn', () => {
    const hub = new AssistantTurnHub();
    let signal!: AbortSignal;
    hub.start({ userId: 'u1', conversationId: 'c1', kind: 'message', execute: (_e, s) => { signal = s; return new Promise(() => {}); } });
    hub.discard('c1');
    expect(signal.aborted).toBe(true);
    expect(hub.attach('c1', 0, () => {})).toBeNull();
  });
});

describe('context estimates', () => {
  test('counts CJK characters as one token each and other text at four characters per token', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens(null)).toBe(0);
    expect(estimateTokens('abcd')).toBe(1);
    expect(estimateTokens('abcde')).toBe(2);
    expect(estimateTokens('图片项目')).toBe(4);
  });

  test('splits messages into categories and counts images', () => {
    const result = estimateMessages([
      { role: 'system', content: 'abcd' },
      { role: 'user', content: 'abcd', images: [{}, {}] },
      { role: 'assistant', content: 'abcd', toolCalls: [{ id: '1', name: 'x', arguments: {} }] },
      { role: 'tool', content: 'abcd' },
    ] as any);
    expect(result.imageCount).toBe(2);
    expect(result.images).toBe(2 * IMAGE_TOKEN_ESTIMATE);
    expect(result.systemPrompt).toBe(5);
    expect(result.toolResults).toBe(5);
    expect(result.assistantMessages).toBeGreaterThan(5);
    expect(sumCategories({ systemPrompt: 1, tools: 2, userMessages: 3, assistantMessages: 4, toolResults: 5, images: 6 })).toBe(21);
  });
});

describe('resources a conversation changed', () => {
  test('a created library links to the library', () => {
    expect(extractAssistantResourceTarget('create_library', { name: 'Faces' }, { id: 'lib1' })).toMatchObject({
      entityType: 'library', entityId: 'lib1', name: 'Faces', href: '/library/lib1', summary: 'Library "Faces" is ready.',
    });
  });

  test('a job tool that carries both ids is about the project, not the library', () => {
    expect(extractAssistantResourceTarget('start_jobs', { projectId: 'p1', libraryId: 'lib1' }, { projectName: 'Shoot' })).toMatchObject({
      entityType: 'project', entityId: 'p1', href: '/project/p1', summary: 'Project "Shoot" was updated.',
    });
  });

  test('a post needs its campaign to build a link', () => {
    expect(extractAssistantResourceTarget('create_post', {}, { id: 'post1234abcd', campaignId: 'camp1' })).toMatchObject({
      entityType: 'post', href: '/campaigns/camp1/posts/edit/post1234abcd', name: 'Post post1234',
    });
  });

  test('a tool that names no entity gives nothing', () => {
    expect(extractAssistantResourceTarget('create_library', {}, {})).toBeNull();
    expect(extractAssistantResourceTarget('something_else', {}, { ok: true })).toBeNull();
  });
});

describe('ask_user answers', () => {
  const questions = [
    { question: 'Style?', header: 'Style', multiSelect: false, options: [{ label: 'Photo' }, { label: 'Anime' }] },
    { question: 'Sizes?', header: 'Sizes', multiSelect: true, options: [{ label: 'S' }, { label: 'L' }] },
  ] as any;

  test('pairs answers with questions and drops labels that were not offered', () => {
    const result = buildAskUserResult(questions, [
      { selected: ['Anime', 'Photo', 'Injected'] },
      { selected: ['S', 'L'], other: '  XL  ' },
    ]);
    expect(result).toEqual({
      answered: true,
      answers: [
        { question: 'Style?', selected: ['Photo'] },
        { question: 'Sizes?', selected: ['S', 'L'], other: 'XL' },
      ],
    });
  });

  test('an unanswered question is marked skipped', () => {
    const result = buildAskUserResult(questions, [{ selected: [] }]) as any;
    expect(result.answers[0]).toMatchObject({ skipped: true });
    expect(result.answers[1]).toMatchObject({ skipped: true });
  });
});

test('tool results are wrapped in a delimited, marked block', () => {
  expect(wrapToolResult('list_projects', '[]')).toBe('<tool_result name="list_projects">\n[]\n</tool_result>');
  expect(wrapToolResult('x', 'bad', { error: true })).toContain('error="true"');
});

describe('assistant tool groups', () => {
  test('every tool the in-app assistant is offered has an explicit picker group', async () => {
    const { createAssistantToolDefinitions } = await import('../../../server/mcp/tool-definitions');
    const { GROUP_BY_TOOL } = await import('../../../server/assistant/tool-groups');
    const names = createAssistantToolDefinitions({} as any).filter((tool) => !tool.mcpOnly).map((tool) => tool.name);
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter((name) => !(name in GROUP_BY_TOOL))).toEqual([]);
  });

  test('conversation tools are locked in the core group; unknown tools are placed by name', async () => {
    const { assistantToolGroup, LOCKED_ASSISTANT_TOOLS } = await import('../../../server/assistant/tool-groups');
    expect([...LOCKED_ASSISTANT_TOOLS].sort()).toEqual(['ask_user', 'update_steps']);
    expect(assistantToolGroup('ask_user')).toBe('core');
    expect(assistantToolGroup('delete_post')).toBe('campaigns');
    expect(assistantToolGroup('retry_jobs')).toBe('generation');
  });
});

describe('Gemini tool schema sanitization', () => {
  const GEMINI_ALLOWED_KEYS = new Set([
    'anyOf',
    'default',
    'description',
    'enum',
    'example',
    'format',
    'items',
    'maxItems',
    'maxLength',
    'maxProperties',
    'maximum',
    'minItems',
    'minLength',
    'minProperties',
    'minimum',
    'nullable',
    'pattern',
    'properties',
    'propertyOrdering',
    'required',
    'title',
    'type',
  ]);

  function collectDisallowedKeys(node: unknown, path = '$', found: string[] = []): string[] {
    if (!node || typeof node !== 'object') return found;
    if (Array.isArray(node)) {
      node.forEach((item, idx) => collectDisallowedKeys(item, `${path}[${idx}]`, found));
      return found;
    }
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (!GEMINI_ALLOWED_KEYS.has(k)) {
        found.push(`${path}.${k}`);
      }
      if (k === 'properties' && v && typeof v === 'object' && !Array.isArray(v)) {
        for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) {
          collectDisallowedKeys(pv, `${path}.properties.${pk}`, found);
        }
      } else if (k === 'items' || k === 'anyOf') {
        collectDisallowedKeys(v, `${path}.${k}`, found);
      }
    }
    return found;
  }

  test('strips propertyNames, additionalProperties, and exclusiveMinimum while preserving semantics', async () => {
    const { sanitizeSchemaForGemini } = await import('../../../server/assistant/providers/google');
    const cleaned = sanitizeSchemaForGemini({
      type: 'object',
      additionalProperties: false,
      properties: {
        modelSettings: {
          type: 'object',
          description: 'Per-model overrides',
          propertyNames: { type: 'string' },
          additionalProperties: {
            type: 'object',
            properties: { enabled: { type: 'boolean' } },
          },
        },
        size: {
          type: 'integer',
          exclusiveMinimum: 0,
        },
        apiUrl: {
          description: 'Base URL',
          anyOf: [{ type: 'string', format: 'uri' }, { type: 'null' }],
        },
      },
    });

    expect(cleaned).toEqual({
      type: 'object',
      properties: {
        modelSettings: {
          type: 'object',
          description: 'Per-model overrides',
        },
        size: {
          type: 'integer',
          minimum: 1,
        },
        apiUrl: {
          type: 'string',
          format: 'uri',
          description: 'Base URL',
          nullable: true,
        },
      },
    });
  });

  test('every assistant tool produces a Gemini-compatible schema with no unsupported fields', async () => {
    const { createAssistantToolDefinitions } = await import('../../../server/mcp/tool-definitions');
    const { toolParametersJsonSchema } = await import('../../../server/assistant/providers/types');
    const { sanitizeSchemaForGemini } = await import('../../../server/assistant/providers/google');

    const tools = createAssistantToolDefinitions({} as any);
    expect(tools.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const tool of tools) {
      const sanitized = sanitizeSchemaForGemini(toolParametersJsonSchema(tool));
      const bad = collectDisallowedKeys(sanitized, tool.name);
      violations.push(...bad);
    }
    expect(violations).toEqual([]);
  });

  test('shared toolParametersJsonSchema strips propertyNames and exclusive bounds across all tools', async () => {
    const { createAssistantToolDefinitions } = await import('../../../server/mcp/tool-definitions');
    const { toolParametersJsonSchema } = await import('../../../server/assistant/providers/types');

    const forbidden = new Set(['propertyNames', 'exclusiveMinimum', 'exclusiveMaximum']);
    const hits: string[] = [];
    const scan = (node: unknown, path: string) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        node.forEach((item, i) => scan(item, `${path}[${i}]`));
        return;
      }
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (forbidden.has(k)) hits.push(`${path}.${k}`);
        scan(v, `${path}.${k}`);
      }
    };

    for (const tool of createAssistantToolDefinitions({} as any)) {
      scan(toolParametersJsonSchema(tool), tool.name);
    }
    expect(hits).toEqual([]);
  });

  test('OpenRouter and APIMart apply Gemini sanitization when targeting Gemini models', async () => {
    const { createAssistantToolDefinitions } = await import('../../../server/mcp/tool-definitions');
    const { OpenRouterChatProvider } = await import('../../../server/assistant/providers/openrouter');
    const { APIMartChatProvider } = await import('../../../server/assistant/providers/apimart');

    const createProviderTool = createAssistantToolDefinitions({} as any).find((t) => t.name === 'create_provider')!;
    const openRouter = new OpenRouterChatProvider('test-key') as any;
    const apiMart = new APIMartChatProvider('test-key') as any;

    const orGemini = openRouter.formatToolParameters(createProviderTool, 'google/gemini-3.5-flash');
    expect(collectDisallowedKeys(orGemini, 'openrouter:gemini')).toEqual([]);
    expect(orGemini.additionalProperties).toBeUndefined();

    const orOpenAI = openRouter.formatToolParameters(createProviderTool, 'openai/gpt-5');
    expect(orOpenAI.additionalProperties).toBe(false);

    const amGemini = apiMart.formatToolParameters(createProviderTool, 'gemini-3.5-flash');
    expect(collectDisallowedKeys(amGemini, 'apimart:gemini')).toEqual([]);
    expect(amGemini.additionalProperties).toBeUndefined();
  });

  test('Kimi sanitization ensures every property across all tools has an explicit type', async () => {
    const { createAssistantToolDefinitions } = await import('../../../server/mcp/tool-definitions');
    const { toolParametersJsonSchema } = await import('../../../server/assistant/providers/types');
    const { sanitizeSchemaForKimi } = await import('../../../server/assistant/providers/kimi');

    const missingType: string[] = [];
    const checkProps = (node: Record<string, unknown>, path: string) => {
      const props = node.properties;
      if (!props || typeof props !== 'object' || Array.isArray(props)) return;
      for (const [key, val] of Object.entries(props as Record<string, unknown>)) {
        if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
        const prop = val as Record<string, unknown>;
        if (typeof prop.type !== 'string') {
          missingType.push(`${path}.${key}`);
        }
        checkProps(prop, `${path}.${key}`);
        if (prop.items && typeof prop.items === 'object' && !Array.isArray(prop.items)) {
          checkProps(prop.items as Record<string, unknown>, `${path}.${key}[]`);
        }
      }
    };

    for (const tool of createAssistantToolDefinitions({} as any)) {
      const sanitized = sanitizeSchemaForKimi(toolParametersJsonSchema(tool));
      checkProps(sanitized, tool.name);
    }
    expect(missingType).toEqual([]);
  });
});

describe('Gemini Helium chat and utility support', () => {
  test('resolves Helium IDs, disables sampling parameters, and enables thinking', async () => {
    const { resolveRealGeminiModelId } = await import('../../../server/assistant/providers/google');
    const { geminiSupportsSamplingParameters, geminiSupportsThinking } = await import('../../../server/utils/gemini');

    expect(resolveRealGeminiModelId('gemini-helium')).toBe('gemini-helium');
    expect(resolveRealGeminiModelId('google/gemini-helium')).toBe('gemini-helium');
    expect(resolveRealGeminiModelId('gemini-4-helium')).toBe('gemini-helium');
    expect(geminiSupportsSamplingParameters('gemini-helium')).toBe(false);
    expect(geminiSupportsThinking('gemini-helium')).toBe(true);
    expect(geminiSupportsThinking('gemini-4-neon')).toBe(true);
  });

  test('GoogleAIChatProvider omits temperature and enables thoughts for gemini-helium unless disabled', async () => {
    const { GoogleAIChatProvider } = await import('../../../server/assistant/providers/google');
    const provider = new GoogleAIChatProvider('test-key') as any;
    const calls: any[] = [];
    const streamCalls: any[] = [];

    provider.ai = {
      models: {
        generateContent: async (args: any) => {
          calls.push(args);
          return {
            candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
          };
        },
        generateContentStream: async function* (args: any) {
          streamCalls.push(args);
          yield {
            candidates: [{
              content: { parts: [{ text: '**Thinking**\nChecking request.', thought: true }] },
            }],
          };
          yield {
            candidates: [{
              content: { parts: [{ text: 'streamed answer' }] },
              finishReason: 'STOP',
            }],
          };
        },
      },
    };

    const thoughts: Array<{ title: string; content: string }> = [];
    const streamed = await provider.chat({
      modelId: 'gemini-helium',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      temperature: 0.7,
      onThought: (event: { title: string; content: string }) => thoughts.push(event),
    });
    expect(streamed.text).toContain('streamed answer');
    expect(streamCalls[0].model).toBe('gemini-helium');
    expect(streamCalls[0].config.temperature).toBeUndefined();
    expect(streamCalls[0].config.thinkingConfig).toEqual({ includeThoughts: true });
    expect(thoughts.length).toBeGreaterThan(0);

    const plain = await provider.chat({
      modelId: 'gemini-helium',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      temperature: 0.8,
      includeThoughts: false,
    });
    expect(plain.text).toBe('ok');
    expect(calls[0].model).toBe('gemini-helium');
    expect(calls[0].config.temperature).toBeUndefined();
    expect(calls[0].config.thinkingConfig).toBeUndefined();
  });

  test('OpenRouterChatProvider omits temperature and sanitizes tool schemas for google/gemini-helium', async () => {
    const { createAssistantToolDefinitions } = await import('../../../server/mcp/tool-definitions');
    const { OpenRouterChatProvider } = await import('../../../server/assistant/providers/openrouter');
    const createProviderTool = createAssistantToolDefinitions({} as any).find((t) => t.name === 'create_provider')!;
    const provider = new OpenRouterChatProvider('test-key') as any;

    const schema = provider.formatToolParameters(createProviderTool, 'google/gemini-helium');
    expect(schema.additionalProperties).toBeUndefined();

    let capturedBody: any;
    provider.client = {
      chat: {
        completions: {
          create: async (body: any) => {
            capturedBody = body;
            return { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] };
          },
        },
      },
    };

    const res = await provider.chat({
      modelId: 'google/gemini-helium',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      temperature: 0.7,
    });
    expect(res.text).toBe('ok');
    expect('temperature' in capturedBody).toBe(false);
  });
});
