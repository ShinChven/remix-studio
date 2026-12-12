import { z } from 'zod';
import type { AssistantToolDefinition } from '../../mcp/tool-definitions';

/**
 * Provider-agnostic chat interface for the assistant runtime.
 *
 * Distinct from `server/generators/text-generator.ts` on purpose: that path
 * is one-shot prompt-in/text-out for queued generation; this one models a
 * full chat turn with message history, tool calls, tool results, and a
 * stop reason.
 */

export type ChatRole = 'system' | 'user' | 'assistant' | 'tool';

export type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string; images?: string[] } // images are base64 data URIs (e.g. "data:image/jpeg;base64,...")
  | { role: 'assistant'; content: string; toolCalls?: ToolCall[] }
  | { role: 'tool'; toolCallId: string; name: string; content: string; toolResultJson?: unknown; images?: string[] };

export interface ToolCall {
  id: string;
  name: string;
  arguments: unknown;
  thoughtSignature?: string;
  openAIReasoning?: { id: string; encryptedContent: string }[];
  kimiReasoningContent?: string;
  kimiRawArguments?: string;
  /**
   * The provider's own identifier for this call, when it issues one. Gemini
   * 3.5+ hands out an id on every parallel function call and rejects the next
   * turn with 400 INVALID_ARGUMENT unless the matching functionResponse echoes
   * it back, so the adapter has to keep it alongside our internal `id`.
   */
  providerCallId?: string;
}

export interface ChatRequest {
  modelId: string;
  modelVariant?: string;
  messages: ChatMessage[];
  tools: AssistantToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  abortSignal?: AbortSignal;
  includeThoughts?: boolean;
  onThought?: (update: ThoughtUpdate) => void;
  /**
   * Stable key identifying the conversation/session (e.g. `conversationId`).
   * Used by providers that support routing/prefix cache keys (such as OpenAI's
   * `prompt_cache_key`) to maximize KV cache hit rates across turns.
   */
  cacheKey?: string;
  /**
   * Enable the provider's native Web Search / Grounding tool for this call
   * (Google Search grounding on Gemini, `web_search` on OpenAI Responses API,
   * `web_search_20250305` on Anthropic Claude).
   */
  webSearch?: boolean;
}

export type ChatStopReason = 'end_turn' | 'tool_use' | 'max_tokens' | 'error';

export interface ChatResponse {
  text: string;
  toolCalls: ToolCall[];
  stopReason: ChatStopReason;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    /** Input tokens served from the provider's prompt / KV cache. */
    cachedInputTokens?: number;
    /** Input tokens written into the provider's prompt / KV cache (Anthropic). */
    cacheCreationInputTokens?: number;
  };
}

export interface ThoughtUpdate {
  title: string;
  content?: string;
}

export interface ChatProvider {
  chat(req: ChatRequest): Promise<ChatResponse>;
}

/**
 * Recursively normalize a Draft-7 JSON Schema emitted by Zod so it is safe
 * across all chat providers:
 * - Strip `propertyNames` (emitted by Zod v4 for `z.record(z.string(), ...)`,
 *   redundant for JSON objects and rejected by Gemini, Kimi, and strict modes).
 * - Convert `exclusiveMinimum` / `exclusiveMaximum` into inclusive
 *   `minimum` / `maximum` bounds (which every provider understands).
 */
function normalizeSharedJsonSchema(node: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = { ...node };

  delete result.propertyNames;

  if (typeof result.exclusiveMinimum === 'number') {
    if (result.minimum === undefined) {
      result.minimum = result.type === 'integer'
        ? result.exclusiveMinimum + 1
        : result.exclusiveMinimum;
    }
    delete result.exclusiveMinimum;
  }
  if (typeof result.exclusiveMaximum === 'number') {
    if (result.maximum === undefined) {
      result.maximum = result.type === 'integer'
        ? result.exclusiveMaximum - 1
        : result.exclusiveMaximum;
    }
    delete result.exclusiveMaximum;
  }

  if (result.properties && typeof result.properties === 'object' && !Array.isArray(result.properties)) {
    const props: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(result.properties as Record<string, unknown>)) {
      props[key] = val && typeof val === 'object' && !Array.isArray(val)
        ? normalizeSharedJsonSchema(val as Record<string, unknown>)
        : val;
    }
    result.properties = props;
  }

  if (result.items && typeof result.items === 'object' && !Array.isArray(result.items)) {
    result.items = normalizeSharedJsonSchema(result.items as Record<string, unknown>);
  }

  if (result.additionalProperties && typeof result.additionalProperties === 'object' && !Array.isArray(result.additionalProperties)) {
    result.additionalProperties = normalizeSharedJsonSchema(result.additionalProperties as Record<string, unknown>);
  }

  for (const unionKey of ['anyOf', 'oneOf', 'allOf'] as const) {
    if (Array.isArray(result[unionKey])) {
      result[unionKey] = (result[unionKey] as unknown[]).map((branch) => (
        branch && typeof branch === 'object' && !Array.isArray(branch)
          ? normalizeSharedJsonSchema(branch as Record<string, unknown>)
          : branch
      ));
    }
  }

  return result;
}

/**
 * Convert a tool's Zod shape into a JSON Schema object suitable for each
 * provider's tool declarations. We strip `$schema` and other wrapper fields
 * so the payload is a direct JSONSchema object.
 */
export function toolParametersJsonSchema(tool: AssistantToolDefinition): Record<string, unknown> {
  const schema = z.toJSONSchema(z.object(tool.inputSchema) as any, { target: 'draft-7' } as any) as any;
  const { $schema, definitions, ...rest } = schema ?? {};
  if (!rest.type) rest.type = 'object';
  if (!rest.properties) rest.properties = {};
  return normalizeSharedJsonSchema(rest);
}

/**
 * Parse a JSON string safely into an object; returns `{}` on failure so the
 * runner can still reason about the call even if the model emitted malformed
 * args. Adapters use this when a provider returns stringified arguments.
 */
export function safeParseJsonArgs(raw: string | null | undefined): unknown {
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}
