import { OpenAIChatProvider } from './openai';
import { toolParametersJsonSchema } from './types';

const DEFAULT_KIMI_BASE_URL = 'https://api.moonshot.ai/v1';

function isNullSchema(node: unknown): boolean {
  return Boolean(
    node
    && typeof node === 'object'
    && !Array.isArray(node)
    && (node as Record<string, unknown>).type === 'null',
  );
}

/**
 * Moonshot AI enforces MFJS (Moonshot Flavored JSON Schema) on tool definitions,
 * which requires explicit `type` on every parameter and rejects `anyOf`
 * nullable unions that omit an outer `type`. Flatten `anyOf: [T, { type: "null" }]`
 * into `T` (keeping the outer description/default) so every property carries a
 * concrete `type`.
 */
export function sanitizeSchemaForKimi(schema: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = { ...schema };

  if (Array.isArray(result.anyOf)) {
    const hasNull = result.anyOf.some(isNullSchema);
    const nonNull = result.anyOf.filter(
      (b): b is Record<string, unknown> =>
        Boolean(b && typeof b === 'object' && !Array.isArray(b) && !isNullSchema(b)),
    );
    if (hasNull && nonNull.length === 1) {
      const flattened = sanitizeSchemaForKimi(nonNull[0]);
      delete result.anyOf;
      Object.assign(result, {
        ...flattened,
        ...(result.description !== undefined ? { description: result.description } : {}),
        ...(result.default !== undefined ? { default: result.default } : {}),
      });
    } else {
      result.anyOf = nonNull.map((b) => sanitizeSchemaForKimi(b));
    }
  }

  if (result.properties && typeof result.properties === 'object' && !Array.isArray(result.properties)) {
    const props: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(result.properties as Record<string, unknown>)) {
      props[key] = val && typeof val === 'object' && !Array.isArray(val)
        ? sanitizeSchemaForKimi(val as Record<string, unknown>)
        : val;
    }
    result.properties = props;
  }

  if (result.items && typeof result.items === 'object' && !Array.isArray(result.items)) {
    result.items = sanitizeSchemaForKimi(result.items as Record<string, unknown>);
  }

  if (result.additionalProperties && typeof result.additionalProperties === 'object' && !Array.isArray(result.additionalProperties)) {
    result.additionalProperties = sanitizeSchemaForKimi(result.additionalProperties as Record<string, unknown>);
  }

  return result;
}

/**
 * Moonshot AI (Kimi) chat adapter. The Kimi platform speaks the OpenAI Chat
 * Completions protocol, so we point the OpenAI adapter at the Moonshot base
 * URL by default. Users can override the URL when registering the provider to
 * target the mainland China endpoint (api.moonshot.cn).
 */
export class KimiChatProvider extends OpenAIChatProvider {
  constructor(apiKey: string, apiUrl?: string) {
    super(apiKey, apiUrl ?? DEFAULT_KIMI_BASE_URL);
  }

  protected formatToolParameters(
    tool: Parameters<typeof toolParametersJsonSchema>[0],
    _modelId: string,
  ): Record<string, unknown> {
    return sanitizeSchemaForKimi(toolParametersJsonSchema(tool));
  }
}
