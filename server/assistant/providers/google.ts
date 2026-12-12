import crypto from 'crypto';
import { GoogleGenAI } from '@google/genai';
import {
  ChatProvider,
  ChatRequest,
  ChatResponse,
  ChatStopReason,
  ToolCall,
  toolParametersJsonSchema,
} from './types';
import type { ChatMessage } from './types';
import { geminiSupportsSamplingParameters } from '../../utils/gemini';

/**
 * The SDK defaults to `v1`, which lacks preview models and some chat
 * features; the REST generators in this codebase also call `v1beta`.
 */
const GEMINI_API_VERSION = 'v1beta';

/**
 * Maps local/synthetic model config IDs and retired preview aliases to the
 * model IDs accepted by the current Google API.
 */
export function resolveRealGeminiModelId(modelId: string): string {
  if (modelId.includes('gemini-4-neon')) return 'gemini-4-neon';
  if (modelId.includes('gemini-4-carbon')) return 'gemini-4-carbon';
  if (modelId.includes('gemini-4-argon')) return 'gemini-4-argon';
  if (modelId.includes('gemini-4-hydrogen')) return 'gemini-4-hydrogen';
  if (modelId.includes('3.8-flash')) return 'gemini-3.8-flash';
  if (modelId.includes('3.7-flash')) return 'gemini-3.7-flash';
  if (modelId.includes('3.6-flash')) return 'gemini-3.6-flash';
  if (modelId.includes('3.5-flash-lite')) return 'gemini-3.5-flash-lite';
  if (modelId.includes('3.5-flash')) return 'gemini-3.5-flash';
  // Models before Gemini 3.5 are no longer supported, so their IDs land on a
  // current model of the same tier instead.
  if (modelId.includes('flash-lite')) return 'gemini-3.5-flash-lite';
  if (modelId.includes('pro')) return 'gemini-3.8-flash';
  if (modelId.includes('3.1-flash')) return 'gemini-3.5-flash';
  if (modelId.includes('3-flash')) return 'gemini-3.5-flash';
  if (modelId.includes('flash') && !modelId.includes('3.')) return 'gemini-3.5-flash';
  return modelId;
}

/** Gemini's low-latency tier — `gemini-3.5-flash-lite`, `…-flash-lite-preview`, etc. */
function isFlashLite(modelId: string): boolean {
  return /flash-lite/.test(modelId);
}

/**
 * Google AI (Gemini) chat adapter. Uses the official @google/genai SDK.
 */
export class GoogleAIChatProvider implements ChatProvider {
  private ai: GoogleGenAI;

  constructor(apiKey: string, apiUrl?: string) {
    this.ai = new GoogleGenAI({
      apiKey,
      apiVersion: GEMINI_API_VERSION,
      // The new SDK handles baseUrl internally if provided, but typically defaults correctly.
      ...(apiUrl ? { baseUrl: apiUrl.endsWith('/') ? apiUrl.slice(0, -1) : apiUrl } : {}),
    });
  }

  async chat(req: ChatRequest): Promise<ChatResponse> {
    const { systemInstruction, contents, toolCallNameById } = mapMessages(req.messages);

    // Filter out unsupported keywords
    const toolEntries: any[] = [];
    if (req.tools.length > 0) {
      toolEntries.push({ functionDeclarations: req.tools.map(mapTool) });
    }
    if (req.webSearch) {
      toolEntries.push({ googleSearch: {} });
    }
    const tools = toolEntries.length > 0 ? toolEntries : undefined;

    const realModelId = resolveRealGeminiModelId(req.modelId);

    const config: any = {
      ...(geminiSupportsSamplingParameters(realModelId) && typeof req.temperature === 'number'
        ? { temperature: req.temperature }
        : {}),
      ...(typeof req.maxTokens === 'number' ? { maxOutputTokens: req.maxTokens } : {}),
      ...(systemInstruction ? { systemInstruction } : {}),
      ...(tools ? { tools } : {}),
      ...(req.webSearch && req.tools.length > 0
        ? { toolConfig: { includeServerSideToolInvocations: true } }
        : {}),
      // Closes the request when the user stops the turn.
      ...(req.abortSignal ? { abortSignal: req.abortSignal } : {}),
    };

    const includeThoughts = req.includeThoughts ?? typeof req.onThought === 'function';

    if (realModelId.includes('gemma-4')) {
      config.thinkingConfig = { thinkingLevel: 'HIGH' } as any;
    } else {
      const thinkingConfig: any = {};
      if (
        includeThoughts && (
          realModelId.includes('gemini-4') ||
          realModelId.includes('gemini-3') ||
          realModelId.includes('thinking')
        )
      ) {
        thinkingConfig.includeThoughts = true;
      }
      // Flash-Lite ships with thinking at its minimal level, which is tuned for
      // one-shot extraction and classification. Driving a tool loop on that
      // setting makes the model stop part-way through a batch instead of
      // continuing, so raise it whenever tools are on the table.
      if (tools && isFlashLite(realModelId)) {
        thinkingConfig.thinkingLevel = 'MEDIUM';
      }
      if (Object.keys(thinkingConfig).length > 0) {
        config.thinkingConfig = thinkingConfig;
      }
    }

    const shouldStreamThoughts = typeof req.onThought === 'function'
      && (
        realModelId.includes('gemma-4') ||
        realModelId.includes('gemini-4') ||
        realModelId.includes('gemini-3') ||
        realModelId.includes('thinking')
      );

    const res = shouldStreamThoughts
      ? await this.generateContentWithThoughtStreaming(realModelId, contents, config, req.onThought!)
      : await this.ai.models.generateContent({
        model: realModelId,
        contents,
        config,
      });

    const candidate = res.candidates?.[0];
    if (!candidate) {
      if (res.promptFeedback?.blockReason) {
        throw new Error(`Google AI blocked prompt: ${res.promptFeedback.blockReason}`);
      }
      throw new Error('Google AI chat: no candidates returned');
    }

    let text = '';
    const toolCalls: ToolCall[] = [];
    const parts = candidate.content?.parts ?? [];
    
    for (const part of parts) {
      if (part.text) {
        if ((part as any).thought) {
          text += `<think>\n${part.text}\n</think>\n\n`;
        } else {
          text += part.text;
        }
      } else if (part.functionCall) {
        const id = `call_${crypto.randomUUID()}`;
        toolCalls.push({
          id,
          name: part.functionCall.name,
          arguments: part.functionCall.args ?? {},
          thoughtSignature: typeof part.thoughtSignature === 'string' ? part.thoughtSignature : undefined,
          providerCallId: typeof part.functionCall.id === 'string' ? part.functionCall.id : undefined,
        });
      }
    }

    if (toolCalls.length === 0) {
      const citations = extractGeminiGroundingSources((candidate as any).groundingMetadata);
      if (citations.length > 0) {
        text = appendSourcesFooter(text, citations);
      }
    }

    void toolCallNameById;

    const cachedInputTokens = typeof res.usageMetadata?.cachedContentTokenCount === 'number'
      ? res.usageMetadata.cachedContentTokenCount
      : undefined;

    return {
      text,
      toolCalls,
      stopReason: mapStopReason(candidate.finishReason, toolCalls.length > 0),
      usage: res.usageMetadata ? {
        inputTokens: res.usageMetadata.promptTokenCount,
        outputTokens: res.usageMetadata.candidatesTokenCount,
        ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
      } : undefined,
    };
  }

  private async generateContentWithThoughtStreaming(
    model: string,
    contents: any[],
    config: any,
    onThought: NonNullable<ChatRequest['onThought']>,
  ) {
    const stream = await this.ai.models.generateContentStream({
      model,
      contents,
      config,
    });

    let visibleText = '';
    let thoughtText = '';
    const toolCallsByKey = new Map<string, ToolCall>();
    let lastChunk: any = null;
    let lastGroundingMetadata: any = null;
    let lastThoughtTitle = '';

    for await (const chunk of stream) {
      lastChunk = chunk;
      const chunkGrounding = (chunk.candidates?.[0] as any)?.groundingMetadata;
      if (chunkGrounding?.groundingChunks?.length) {
        lastGroundingMetadata = chunkGrounding;
      }
      const parts = chunk.candidates?.[0]?.content?.parts ?? [];
      for (const part of parts) {
        if (part.text) {
          if ((part as any).thought) {
            thoughtText = appendIncrementalText(thoughtText, part.text);
            const title = deriveThinkingTitle(thoughtText);
            if (title && title !== lastThoughtTitle) {
              lastThoughtTitle = title;
              onThought({ title, content: thoughtText });
            }
          } else {
            visibleText = appendIncrementalText(visibleText, part.text);
          }
          continue;
        }
        if (part.functionCall) {
          // Prefer the provider's id as the dedupe key: two genuinely distinct
          // calls in a batch can carry identical name+args (creating the same
          // post twice, say), and collapsing them would drop work *and* leave
          // Gemini 3.5+ with fewer responses than calls on the next turn.
          const key = typeof part.functionCall.id === 'string' && part.functionCall.id
            ? `id:${part.functionCall.id}`
            : JSON.stringify([
              part.functionCall.name ?? '',
              part.functionCall.args ?? {},
              part.thoughtSignature ?? '',
            ]);
          if (!toolCallsByKey.has(key)) {
            toolCallsByKey.set(key, {
              id: `call_${crypto.randomUUID()}`,
              name: part.functionCall.name,
              arguments: part.functionCall.args ?? {},
              thoughtSignature: typeof part.thoughtSignature === 'string' ? part.thoughtSignature : undefined,
              providerCallId: typeof part.functionCall.id === 'string' ? part.functionCall.id : undefined,
            });
          }
        }
      }
    }

    if (!lastChunk) {
      throw new Error('Google AI chat: no chunks returned');
    }

    const candidate = lastChunk.candidates?.[0];
    if (!candidate) {
      if (lastChunk.promptFeedback?.blockReason) {
        throw new Error(`Google AI blocked prompt: ${lastChunk.promptFeedback.blockReason}`);
      }
      throw new Error('Google AI chat: no candidates returned');
    }

    if (lastGroundingMetadata && !(candidate as any).groundingMetadata?.groundingChunks?.length) {
      (candidate as any).groundingMetadata = lastGroundingMetadata;
    }

    candidate.content = {
      ...(candidate.content ?? {}),
      parts: [
        ...(thoughtText ? [{ text: thoughtText, thought: true }] : []),
        ...(visibleText ? [{ text: visibleText }] : []),
        ...Array.from(toolCallsByKey.values()).map((call) => ({
          functionCall: {
            ...(call.providerCallId ? { id: call.providerCallId } : {}),
            name: call.name,
            args: call.arguments ?? {},
          },
          ...(call.thoughtSignature ? { thoughtSignature: call.thoughtSignature } : {}),
        })),
      ],
    };

    return lastChunk;
  }
}

/**
 * One-shot audio → text transcription/summarization using a Gemini model.
 * Used by the chat composer's microphone button: the recorded audio is sent
 * as inlineData and the model returns a rewritten prompt in the user's voice.
 */
export async function transcribeAudioWithGemini(
  apiKey: string,
  apiUrl: string | undefined | null,
  audioBase64: string,
  mimeType: string,
  modelId = 'gemini-3.5-flash-lite',
): Promise<string> {
  const ai = new GoogleGenAI({
    apiKey,
    apiVersion: GEMINI_API_VERSION,
    ...(apiUrl ? { baseUrl: apiUrl.endsWith('/') ? apiUrl.slice(0, -1) : apiUrl } : {}),
  });
  const realModel = resolveRealGeminiModelId(modelId);
  const res = await ai.models.generateContent({
    model: realModel,
    contents: [
      {
        role: 'user',
        parts: [
          { inlineData: { mimeType, data: audioBase64 } },
          {
            text:
              "You are transcribing a voice memo the user just recorded for a chat box. "
              + "Listen and output a single clear, concise written message that captures the user's request, as if they had typed it themselves. "
              + "Keep it in the same language the user spoke. Preserve any specific names, identifiers, or code they mention. "
              + "Do not add preamble, quotes, or commentary — output only the rewritten message text.",
          },
        ],
      },
    ],
  });

  const parts = res.candidates?.[0]?.content?.parts ?? [];
  let text = '';
  for (const part of parts) {
    if (part.text && !(part as any).thought) text += part.text;
  }
  return text.trim();
}

function appendIncrementalText(current: string, incoming: string): string {
  if (!incoming) return current;
  if (!current) return incoming;
  if (incoming.startsWith(current)) return incoming;
  if (current.endsWith(incoming)) return current;
  return current + incoming;
}

function deriveThinkingTitle(thoughtText: string): string {
  const markdownTitle = extractLastMarkdownTitle(thoughtText);
  if (markdownTitle) return markdownTitle;

  const normalized = thoughtText
    .split(/\r?\n/)
    .map((line) => line.replace(/^[-*#>\s]+/, '').trim())
    .filter(Boolean);
  const latestLine = normalized.at(-1);
  if (latestLine) return truncateTitle(latestLine);

  const sentenceParts = thoughtText
    .split(/(?<=[.!?])\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
  const latestSentence = sentenceParts.at(-1);
  if (latestSentence) return truncateTitle(latestSentence);

  return '';
}

function truncateTitle(title: string): string {
  return title.length > 96 ? `${title.slice(0, 93).trimEnd()}...` : title;
}

function extractLastMarkdownTitle(thoughtText: string): string {
  const titleMatches = Array.from(
    thoughtText.matchAll(/(?:^|\n)\s*\*\*([^*\n][^*\n]{0,200}?)\*\*\s*(?=\n|$)/g),
  );
  const lastBoldTitle = titleMatches.at(-1)?.[1]?.trim();
  if (lastBoldTitle) return truncateTitle(lastBoldTitle);

  const headingMatches = Array.from(
    thoughtText.matchAll(/(?:^|\n)\s*#{1,6}\s+([^\n#][^\n]{0,200}?)(?=\n|$)/g),
  );
  const lastHeadingTitle = headingMatches.at(-1)?.[1]?.trim();
  if (lastHeadingTitle) return truncateTitle(lastHeadingTitle);

  return '';
}

function mapTool(tool: Parameters<typeof toolParametersJsonSchema>[0]) {
  return {
    name: tool.name,
    description: tool.description,
    parameters: sanitizeSchemaForGemini(toolParametersJsonSchema(tool)) as any,
  };
}

/**
 * Fields accepted by Gemini's OpenAPI 3.03 `Schema` proto (`FunctionDeclaration.parameters`).
 * Any other JSON Schema keyword (e.g. `additionalProperties`, `propertyNames`,
 * `exclusiveMinimum`, `const`, `$schema`) causes Gemini to reject the entire
 * request with 400 INVALID_ARGUMENT ("Unknown name ... Cannot find field").
 */
const GEMINI_SCHEMA_ALLOWED_KEYS = new Set([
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

function isNullSchema(node: unknown): boolean {
  return Boolean(
    node
    && typeof node === 'object'
    && !Array.isArray(node)
    && (node as Record<string, unknown>).type === 'null',
  );
}

/**
 * Recursively convert a JSON Schema Draft-7 object into a Gemini-compatible
 * OpenAPI 3.03 `Schema` object, preserving semantics where possible and
 * stripping any unsupported keywords via an allowlist.
 */
export function sanitizeSchemaForGemini(schema: Record<string, unknown>): Record<string, unknown> {
  const working: Record<string, unknown> = { ...schema };

  // Convert Draft-7 `exclusiveMinimum` / `exclusiveMaximum` into inclusive bounds when possible.
  if (typeof working.exclusiveMinimum === 'number' && working.minimum === undefined) {
    working.minimum = working.type === 'integer'
      ? working.exclusiveMinimum + 1
      : working.exclusiveMinimum;
  }
  if (typeof working.exclusiveMaximum === 'number' && working.maximum === undefined) {
    working.maximum = working.type === 'integer'
      ? working.exclusiveMaximum - 1
      : working.exclusiveMaximum;
  }

  // Convert `const` string literals to single-element `enum`.
  if (typeof working.const === 'string' && working.enum === undefined) {
    working.enum = [working.const];
  }

  // Convert Draft-7 nullable type arrays like `["string", "null"]` into `type` + `nullable`.
  if (Array.isArray(working.type)) {
    const hasNull = working.type.includes('null');
    const nonNull = working.type.filter((t) => t !== 'null');
    if (hasNull) working.nullable = true;
    if (nonNull.length === 1) {
      working.type = nonNull[0];
    } else if (nonNull.length > 1) {
      delete working.type;
      if (working.anyOf === undefined) {
        working.anyOf = nonNull.map((t) => ({ type: t }));
      }
    } else {
      delete working.type;
    }
  }

  // Normalize `oneOf` to `anyOf` since Gemini's Schema proto only supports `anyOf`.
  const unionBranches = Array.isArray(working.anyOf)
    ? working.anyOf
    : Array.isArray(working.oneOf)
      ? working.oneOf
      : null;

  if (unionBranches) {
    const hasNullBranch = unionBranches.some(isNullSchema);
    const nonNullBranches = unionBranches.filter(
      (branch): branch is Record<string, unknown> =>
        Boolean(branch && typeof branch === 'object' && !Array.isArray(branch) && !isNullSchema(branch)),
    );

    if (hasNullBranch && nonNullBranches.length === 1) {
      // Collapse `anyOf: [T, { type: "null" }]` into `{ ...T, nullable: true }`,
      // keeping outer metadata like `description` / `default` / `title`.
      const sanitizedBranch = sanitizeSchemaForGemini(nonNullBranches[0]);
      delete working.anyOf;
      delete working.oneOf;
      Object.assign(working, {
        ...sanitizedBranch,
        ...(working.description !== undefined ? { description: working.description } : {}),
        ...(working.default !== undefined ? { default: working.default } : {}),
        ...(working.title !== undefined ? { title: working.title } : {}),
        nullable: true,
      });
    } else {
      if (hasNullBranch) working.nullable = true;
      working.anyOf = nonNullBranches.map((branch) => sanitizeSchemaForGemini(branch));
      delete working.oneOf;
    }
  }

  const result: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(working)) {
    if (!GEMINI_SCHEMA_ALLOWED_KEYS.has(key) || val === undefined) continue;

    if (key === 'properties' && val && typeof val === 'object' && !Array.isArray(val)) {
      const props: Record<string, unknown> = {};
      for (const [propKey, propVal] of Object.entries(val as Record<string, unknown>)) {
        props[propKey] = propVal && typeof propVal === 'object' && !Array.isArray(propVal)
          ? sanitizeSchemaForGemini(propVal as Record<string, unknown>)
          : propVal;
      }
      result.properties = props;
    } else if (key === 'items' && val && typeof val === 'object' && !Array.isArray(val)) {
      result.items = sanitizeSchemaForGemini(val as Record<string, unknown>);
    } else if (key === 'anyOf' && Array.isArray(val)) {
      result.anyOf = val.map((branch) => (
        branch && typeof branch === 'object' && !Array.isArray(branch)
          ? sanitizeSchemaForGemini(branch as Record<string, unknown>)
          : branch
      ));
    } else {
      result[key] = val;
    }
  }

  return result;
}

function mapMessages(messages: ChatMessage[]): {
  systemInstruction: string | undefined;
  contents: any[];
  toolCallNameById: Map<string, string>;
} {
  const systemParts: string[] = [];
  const contents: any[] = [];
  const toolCallNameById = new Map<string, string>();
  // Internal tool-call id → the id Gemini issued for that call, so the matching
  // functionResponse can carry it back (required from Gemini 3.5 onwards).
  const providerCallIdByToolCallId = new Map<string, string>();
  let pendingToolResponses: any[] = [];
  let pendingToolImages: any[] = [];

  const flushPendingToolResponses = () => {
    if (pendingToolResponses.length > 0) {
      contents.push({ role: 'user', parts: pendingToolResponses });
      pendingToolResponses = [];
    }
    if (pendingToolImages.length > 0) {
      contents.push({ role: 'user', parts: pendingToolImages });
      pendingToolImages = [];
    }
  };

  for (const m of messages) {
    if (m.role === 'system') {
      flushPendingToolResponses();
      if (m.content) systemParts.push(m.content);
      continue;
    }
    if (m.role === 'user') {
      flushPendingToolResponses();
      const userParts: any[] = [];
      // Prepend inline images as Gemini inlineData parts
      if (m.images && m.images.length > 0) {
        for (const dataUri of m.images) {
          const match = dataUri.match(/^data:(image\/\w+);base64,(.+)$/);
          if (match) {
            userParts.push({ inlineData: { mimeType: match[1], data: match[2] } });
          }
        }
      }
      if (m.content) {
        userParts.push({ text: m.content });
      }
      contents.push({ role: 'user', parts: userParts.length > 0 ? userParts : [{ text: '' }] });
      continue;
    }
    if (m.role === 'assistant') {
      flushPendingToolResponses();
      const parts: any[] = [];
      if (m.content) parts.push({ text: m.content });
      if (m.toolCalls) {
        for (const tc of m.toolCalls) {
          toolCallNameById.set(tc.id, tc.name);
          const call: any = { name: tc.name, args: tc.arguments ?? {} };
          if (typeof tc.providerCallId === 'string' && tc.providerCallId.length > 0) {
            call.id = tc.providerCallId;
            providerCallIdByToolCallId.set(tc.id, tc.providerCallId);
          }
          const part: any = { functionCall: call };
          if (typeof tc.thoughtSignature === 'string' && tc.thoughtSignature.length > 0) {
            part.thoughtSignature = tc.thoughtSignature;
          }
          parts.push(part);
        }
      }
      if (parts.length === 0) parts.push({ text: '' });
      contents.push({ role: 'model', parts });
      continue;
    }
    if (m.role === 'tool') {
      let parsed: unknown;
      if (m.toolResultJson != null) {
        parsed = m.toolResultJson;
      } else {
        try { parsed = JSON.parse(m.content); } catch { parsed = { result: m.content }; }
      }
      const providerCallId = providerCallIdByToolCallId.get(m.toolCallId);
      pendingToolResponses.push({
        functionResponse: {
          ...(providerCallId ? { id: providerCallId } : {}),
          name: m.name,
          response: parsed,
        },
      });
      if (m.images && m.images.length > 0) {
        // Held until the function responses are flushed: every response to
        // one model turn has to stay in a single content.
        const imgParts: any[] = [];
        for (const dataUri of m.images) {
          const match = dataUri.match(/^data:([^;]+);base64,(.+)$/);
          if (match) {
            imgParts.push({ inlineData: { mimeType: match[1], data: match[2] } });
          }
        }
        if (imgParts.length > 0) {
          imgParts.push({ text: `[Images loaded by tool ${m.name} for visual inspection]` });
          pendingToolImages.push(...imgParts);
        }
      }
    }
  }

  flushPendingToolResponses();

  return {
    systemInstruction: systemParts.length > 0 ? systemParts.join('\n\n') : undefined,
    contents,
    toolCallNameById,
  };
}

function mapStopReason(reason: string | null | undefined, hasToolCalls: boolean): ChatStopReason {
  if (hasToolCalls) return 'tool_use';
  switch (reason) {
    case 'STOP':
      return 'end_turn';
    case 'MAX_TOKENS':
      return 'max_tokens';
    default:
      return 'error';
  }
}

function extractGeminiGroundingSources(groundingMetadata: any): Array<{ title: string; url: string }> {
  const chunks = Array.isArray(groundingMetadata?.groundingChunks) ? groundingMetadata.groundingChunks : [];
  const out: Array<{ title: string; url: string }> = [];
  const seen = new Set<string>();
  for (const chunk of chunks) {
    const uri = chunk?.web?.uri;
    if (typeof uri !== 'string' || !uri || seen.has(uri)) continue;
    seen.add(uri);
    const title = typeof chunk?.web?.title === 'string' && chunk.web.title.trim() ? chunk.web.title.trim() : uri;
    out.push({ title, url: uri });
  }
  return out;
}

function appendSourcesFooter(text: string, sources: Array<{ title: string; url: string }>): string {
  if (sources.length === 0) return text;
  const links = sources
    .slice(0, 8)
    .map((s) => `[${s.title.replace(/[\[\]]/g, '')}](${s.url})`)
    .join(' · ');
  return `${text.trimEnd()}\n\n---\n**Sources:** ${links}`;
}
