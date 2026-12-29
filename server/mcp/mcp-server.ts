import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { Hono } from 'hono';
import { PrismaClient } from '@prisma/client';
import { bearerChallenge, requestBaseUrl, resolveBearer } from '../auth/bearer';
import { createAssistantToolDefinitions, AssistantToolDefinition, ToolDependencies } from './tool-definitions';
import { getTransportInputSchema, resolveExternalToolCall } from './tool-confirmation';
import { RESOURCE_REF_GUIDE } from './resource-refs';
import { findBlockedStorageKeys } from '../services/agent-access';
import { buildMcpAppResultMeta, getMcpAppToolMeta, registerMcpAppResources } from './apps/mcp-apps';

type Variables = { mcpUserId: string };

function isStructuredContent(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Metadata for the /mcp resource (RFC 9728). */
function mcpResourceMetadataUrl(req: Request): string {
  return `${requestBaseUrl(req)}/.well-known/oauth-protected-resource`;
}

function registerToolOnServer(server: McpServer, tool: AssistantToolDefinition, userId: string, toolDeps: ToolDependencies) {
  const appMeta = getMcpAppToolMeta(tool.name);
  server.registerTool(
    tool.name,
    {
      description: tool.description,
      inputSchema: getTransportInputSchema(tool),
      annotations: {
        title: tool.title,
        readOnlyHint: tool.annotations.readOnlyHint,
        destructiveHint: tool.annotations.destructiveHint,
        idempotentHint: tool.annotations.idempotentHint,
        openWorldHint: tool.annotations.openWorldHint,
      },
      ...(appMeta ? { _meta: appMeta } : {}),
    },
    async (input: unknown) => {
      const resolution = resolveExternalToolCall(tool, input);
      const result =
        resolution.kind === 'execute'
          ? await tool.handler(userId, resolution.input)
          : resolution.result;
      const structuredContent = isStructuredContent(result.structuredContent)
        ? result.structuredContent
        : undefined;
      const resultMeta = appMeta && !result.isError
        ? await buildMcpAppResultMeta(tool.name, structuredContent, toolDeps.storage, (keys) => findBlockedStorageKeys(toolDeps.prisma, userId, keys))
        : undefined;
      const content: Array<
        | { type: 'text'; text: string }
        | { type: 'image'; data: string; mimeType: string }
      > = [{ type: 'text' as const, text: result.text }];
      if (result.images && result.images.length > 0) {
        for (const img of result.images) {
          content.push({
            type: 'image' as const,
            data: img.base64,
            mimeType: img.mimeType,
          });
        }
      }
      return {
        content,
        ...(structuredContent ? { structuredContent } : {}),
        ...(resultMeta ? { _meta: resultMeta } : {}),
        ...(result.isError ? { isError: true } : {}),
      };
    },
  );
}

function createMcpServerInstance(toolDeps: ToolDependencies, userId: string, appBaseUrl: string) {
  const server = new McpServer(
    {
      name: 'remix-studio',
      version: '1.0.0',
    },
    { instructions: RESOURCE_REF_GUIDE },
  );

  // appBaseUrl is per-request (the incoming origin), so it is layered on top
  // of the shared dependencies rather than stored with them.
  const tools = createAssistantToolDefinitions({ ...toolDeps, appBaseUrl, actorSource: 'mcp' });
  for (const tool of tools) {
    registerToolOnServer(server, tool, userId, toolDeps);
  }
  registerMcpAppResources(server, toolDeps.storage);

  return server;
}

export function createMcpRouter(prisma: PrismaClient, toolDeps: ToolDependencies) {
  const router = new Hono<{ Variables: Variables }>();

  const authMiddleware = async (c: any, next: any) => {
    const principal = await resolveBearer(prisma, c.req.header('authorization'));
    const resourceMetadataUrl = mcpResourceMetadataUrl(c.req.raw);
    if (!principal) {
      c.header('WWW-Authenticate', bearerChallenge({ resourceMetadataUrl, scope: 'mcp:tools' }));
      return c.json({ error: 'Unauthorized' }, 401);
    }
    // Tokens issued for the external API alone cannot drive the MCP tools.
    if (!principal.scopes.has('mcp:tools')) {
      c.header('WWW-Authenticate', bearerChallenge({
        resourceMetadataUrl,
        scope: 'mcp:tools',
        error: 'insufficient_scope',
        errorDescription: 'This token does not have the mcp:tools scope.',
      }));
      return c.json({ error: 'insufficient_scope', error_description: 'This token does not have the mcp:tools scope.' }, 403);
    }
    c.set('mcpUserId', principal.userId);
    return next();
  };

  router.use('/mcp/*', authMiddleware);
  router.use('/mcp', authMiddleware);

  router.all('/mcp', async (c) => {
    const userId = c.get('mcpUserId');
    const server = createMcpServerInstance(toolDeps, userId, requestBaseUrl(c.req.raw));

    const transport = new WebStandardStreamableHTTPServerTransport();

    await server.connect(transport);
    return transport.handleRequest(c.req.raw);
  });

  return router;
}
