# Building an MCP Endpoint into a Node.js Full-Stack App

An MCP endpoint lets AI clients such as Claude, Claude Code, Codex, the MCP Inspector or the app's own assistant act on a signed-in user's data through tools. In a full-stack web app that takes more than one route:

- **Backend:** the MCP transport, an OAuth authorization server, an API for managing tokens and connected clients, and a tool registry that the transport and the in-app assistant share.
- **Frontend:** the hand-off from login back to OAuth consent, a page where users create tokens and see connected clients, and, optionally, interactive views shown next to tool results.

Remix Studio (Hono on Node.js, Prisma on PostgreSQL, React with Vite) implements all of it. Each step below names the file that does the work, so you can read the real code alongside the step.

---

## The finished shape

```
                        ┌──────────────────────── Node.js process (Hono) ────────────────────────┐
  MCP client  ────────▶ │  /mcp            bearer check ─▶ new McpServer per request ─┐          │
  (Claude, Codex, …)    │  /.well-known/*  /register  /authorize  /token              │          │
                        │       (OAuth authorization server)                          ▼          │
                        │                                                   tool registry ───────┼─▶ repositories,
  Browser (React SPA) ─▶│  /login (SPA) ─▶ /authorize consent page                    ▲          │   storage, queues,
                        │  /api/oauth/*      token + client management                │          │   live events
                        │  /api/assistant/*  in-app assistant, same tools ────────────┘          │
                        └────────────────────────────────────────────────────────────────────────┘
```

| Path | Method | Purpose | Implemented in |
|---|---|---|---|
| `/mcp` | POST (GET and DELETE go to the transport too) | MCP JSON-RPC over Streamable HTTP | `server/mcp/mcp-server.ts` |
| `/.well-known/oauth-protected-resource` | GET | RFC 9728: names the resource and its authorization server | `server/routes/oauth.ts` |
| `/.well-known/oauth-authorization-server` | GET | RFC 8414: endpoints, grants, PKCE methods, scopes | `server/routes/oauth.ts` |
| `/register` | POST | RFC 7591: dynamic client registration | `server/routes/oauth.ts` |
| `/authorize` | GET, POST | Consent page; issues the authorization code | `server/routes/oauth.ts` |
| `/token` | POST | `authorization_code` and `refresh_token` grants; for runners only, `device_code` and `client_credentials` | `server/routes/oauth.ts` |
| `/authorize/device`, `/authorize/runner` | POST; GET, POST | Authorizing a runner through a link, see `mcp-oauth-implementation.md` section 1.4 | `server/routes/oauth.ts` |
| `/api/oauth/tokens`, `/api/oauth/tokens/:id` | GET, POST, DELETE | Personal access tokens (session-cookie auth) | `server/routes/oauth.ts` |
| `/api/oauth/clients`, `/api/oauth/clients/:clientId`, `…/revoke` | GET, PATCH, DELETE | Connected OAuth clients (session-cookie auth) | `server/routes/oauth.ts` |
| `/api/staged-uploads/:id` | PUT | Raw file bytes for the `create_upload` tool | `server/routes/staged-uploads.ts` |
| `/login?next=…` | SPA page | Sends the user back to `/authorize` after sign-in | `src/v2/pages/Login.tsx` |
| `/connected-apps` | SPA page | Setup guide, MCP tool list, authorized apps, tokens | `src/v2/pages/ConnectedApps.tsx`, `src/v2/components/connected-apps/` |

### Decisions the rest of the guide builds on

1. **One tool registry, several transports.** Tools are plain objects with a handler that takes `(userId, input)`. The MCP transport and the in-app assistant both register them from `createAssistantToolDefinitions()` in `server/mcp/tool-definitions.ts`, so a tool written once shows up in both.
2. **Stateless transport, one server per request.** Every `/mcp` request authenticates, builds a fresh `McpServer` bound to that user, handles the JSON-RPC message, and throws the server away. There is no session store, and any instance behind a load balancer can answer any request.
3. **The user comes from the token, never from tool input.** Handlers receive `userId` from the bearer check and scope every query by it. No tool takes a user id as an argument.
4. **Only hashes of secrets are stored.** Access tokens, refresh tokens, client secrets and personal access tokens are kept as SHA-256 hex digests. The raw value is shown once, at issue.
5. **Results are written for a model.** Tools return JSON text the model can read, errors that say what to do next, and browser links the model can hand to the user.

---

## Step 1: Install the dependencies

```bash
npm install @modelcontextprotocol/sdk zod hono @hono/node-server
```

Remix Studio also uses Prisma for persistence and, for the optional interactive views (Step 13), `@modelcontextprotocol/ext-apps`, `vite-plugin-singlefile` and `@vitejs/plugin-react`. The versions it runs are in `package.json`. At the time of writing that is `@modelcontextprotocol/sdk` 1.30 and `@modelcontextprotocol/ext-apps` 2.0.

---

## Step 2: Add the token tables

Four tables hold every credential an MCP client can present. In Remix Studio they are in `prisma/schema.prisma`, and the migration that created them is `prisma/migrations/20260410200000_add_mcp_oauth_tables/`.

```prisma
model OAuthClient {
  id                      String    @id @default(uuid())
  clientId                String    @unique
  createdByUserId         String?             // set when a signed-in user registered it
  clientSecretHash        String?             // null for public clients (auth method "none")
  clientName              String?
  redirectUris            Json                // string[]
  grantTypes              Json                // string[]
  responseTypes           Json                // string[]
  tokenEndpointAuthMethod String    @default("client_secret_basic")
  scope                   String?
  clientIdIssuedAt        DateTime  @default(now())
  clientSecretExpiresAt   DateTime?
  createdAt               DateTime  @default(now())

  createdBy          User?                    @relation(fields: [createdByUserId], references: [id], onDelete: SetNull)
  authorizationCodes OAuthAuthorizationCode[]
  accessTokens       OAuthAccessToken[]
  @@index([createdByUserId])
}

model OAuthAuthorizationCode {
  id                  String   @id @default(uuid())
  code                String   @unique
  clientId            String
  userId              String
  redirectUri         String
  scope               String?
  codeChallenge       String?
  codeChallengeMethod String?  @default("S256")
  expiresAt           DateTime            // 10 minutes after issue
  used                Boolean  @default(false)
  createdAt           DateTime @default(now())

  client OAuthClient @relation(fields: [clientId], references: [clientId], onDelete: Cascade)
  user   User        @relation(fields: [userId], references: [id], onDelete: Cascade)
}

model OAuthAccessToken {
  id               String    @id @default(uuid())
  token            String    @unique      // sha256(access token)
  clientId         String
  userId           String
  scope            String?
  expiresAt        DateTime               // 1 hour
  refreshToken     String?   @unique      // sha256(refresh token)
  refreshExpiresAt DateTime?              // 30 days
  revoked          Boolean   @default(false)
  rotatedToId      String?                // successor after a refresh
  rotatedAt        DateTime?
  createdAt        DateTime  @default(now())

  client OAuthClient @relation(fields: [clientId], references: [clientId], onDelete: Cascade)
  user   User        @relation(fields: [userId], references: [id], onDelete: Cascade)
  @@index([userId])
}

model PersonalAccessToken {
  id          String    @id @default(uuid())
  userId      String
  name        String
  tokenHash   String    @unique           // sha256("pat_…")
  tokenPrefix String                      // first 12 characters, for display
  scope       String    @default("mcp:tools")
  lastUsedAt  DateTime?
  expiresAt   DateTime?                   // null = never expires
  revoked     Boolean   @default(false)
  createdAt   DateTime  @default(now())

  user User @relation(fields: [userId], references: [id], onDelete: Cascade)
  @@index([userId])
}
```

Add the back-relations on `User`, then create the migration:

```bash
npx prisma migrate dev --name add_mcp_oauth_tables
```

`rotatedToId` and `rotatedAt` are needed for refresh-token rotation (Step 7). They let the token endpoint tell a lost response apart from a stolen token. Add them in the first migration rather than later.

---

## Step 3: Define the tool contract

Put a transport-neutral contract in one module. Remix Studio's is at the top of `server/mcp/tool-definitions.ts`:

```ts
import { z } from 'zod';

export interface ToolResult {
  text: string;                 // what the model reads, usually JSON.stringify(payload)
  structuredContent?: unknown;  // the same payload as an object, for clients and views
  isError?: boolean;
}

export type ToolCategory = 'read' | 'mutate' | 'destructive';

export interface AssistantToolDefinition<Shape extends z.ZodRawShape = z.ZodRawShape> {
  name: string;                 // snake_case, stable: clients cache tool lists
  title: string;
  description: string;          // written for the model (see Step 4)
  inputSchema: Shape;           // a Zod *raw shape*, not z.object(...)
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  category: ToolCategory;       // drives the confirmation gate (Step 5)
  requiresConfirmation?: boolean; // explicit override of the gate
  mcpOnly?: boolean;            // hide from the in-app assistant (Step 14)
  handler: (userId: string, input: any, context?: ToolExecutionContext) => Promise<ToolResult>;
}

export interface ToolExecutionContext {
  conversationId?: string;      // set only inside an in-app assistant conversation
}
```

The services a handler needs are passed into a factory, never imported as globals. Tests can then build the registry against test doubles, and the MCP router and the assistant share one set of instances.

```ts
export interface ToolDependencies {
  repository: IRepository;
  userRepository: UserRepository;
  prisma: PrismaClient;
  providerRepository: ProviderRepository;
  storage: S3Storage;           // media bucket: presigned URLs
  exportStorage: S3Storage;     // archives, quota checks
  queueManager: QueueManager;
  exportManager: ExportManager;
  projectEvents?: ProjectEventPublisher; // live updates for open project pages
  liveEvents?: LiveEventPublisher;       // live updates for libraries, campaigns, posts
  appBaseUrl?: string;          // per-request origin for browser links
}

export function createAssistantToolDefinitions(deps: ToolDependencies): AssistantToolDefinition[] {
  const tools: AssistantToolDefinition[] = [];
  // tools.push({...}) for each tool
  return tools;
}
```

`inputSchema` is a raw shape because `McpServer.registerTool({ inputSchema })` accepts one directly, and the in-app assistant wraps the same shape in `z.object(shape)` to validate model output itself.

---

## Step 4: Write tools

A read tool, condensed from `list_libraries`:

```ts
tools.push({
  name: 'list_libraries',
  title: 'List Libraries',
  description:
    'List libraries (text, image, audio, video) for the authenticated user. Returns library id, name, ' +
    'description, type, item count, and a "url" that opens the library in Remix Studio — show that url ' +
    'when presenting a library to the user.',
  inputSchema: {
    query: z.string().optional().describe('Optional: search libraries by name (case-insensitive)'),
    type: z.enum(['text', 'image', 'audio', 'video']).optional().describe('Optional: filter by library type'),
    page: z.number().int().min(1).default(1).describe('Page number (default 1)'),
    limit: z.number().int().min(1).max(100).default(50).describe('Items per page (default 50)'),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  category: 'read',
  handler: async (userId, input) => {
    const { query, type, page, limit } = input;
    const result = await repository.getUserLibraries(userId, page, limit, query, false, type);
    const payload = {
      libraries: result.items.map((lib) => ({
        id: lib.id,
        url: appUrls.library(lib.id),
        name: lib.name,
        type: lib.type,
        itemCount: lib.itemCount ?? 0,
      })),
      total: result.total,
      page: result.page,
      pages: result.pages,
      ...paginationHints(result.page, result.pages), // { hasMore, nextPage }
    };
    return { text: JSON.stringify(payload, null, 2) };
  },
});
```

A write tool, condensed from `create_library`:

```ts
tools.push({
  name: 'create_library',
  title: 'Create Library',
  description: 'Create a new library of a specific type (text, image, audio, video). Returns the library "url" — share it with the user so they can open the new library.',
  inputSchema: {
    name: z.string().min(1).max(256).describe('Library name'),
    description: z.string().max(2000).optional().describe('What the library contains or when to use it'),
    type: z.enum(['text', 'image', 'audio', 'video']).default('text').describe('Library type (default "text")'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  category: 'mutate',
  handler: async (userId, { name, description, type }) => {
    const id = crypto.randomUUID();
    await repository.createLibrary(userId, { id, name, description: description?.trim() || undefined, type });
    liveEvents?.publishChange(userId, { resource: 'library', action: 'created', id });
    return { text: JSON.stringify({ id, name, type, url: appUrls.library(id), message: 'Library created successfully' }) };
  },
});
```

### Rules every handler follows

- **Scope by `userId`, and check ownership of every id in the input.** Look the record up through a user-scoped query (`repository.getLibrarySummary(userId, library_id)`). If it comes back empty, return a "not found" error. Do not reveal whether the id exists for someone else.
- **Return errors, don't throw them.** Expected failures come back as `{ text: JSON.stringify({ error }), isError: true }`, with a message that names the next step: "Use storage keys from get_project, get_library_items or get_album_items, or upload the file with create_upload and pass its uploadId." Let only unexpected exceptions propagate.
- **Write descriptions for the model.** Say what the tool does, when to call it instead of a neighbouring tool, what it returns, and which tool comes next. Every input field gets `.describe()`, a range, and a default where one makes sense.
- **Return browser links.** `createAppUrlBuilder()` in `server/mcp/app-urls.ts` builds `/library/:id`, `/project/:id`, `/campaigns/:id/posts/:postId` and so on, from `APP_URL` if set, else the request origin, else `http://localhost:3000`. The model can then hand the user something to click.
- **Tell open pages about the change.** Mutating tools call `liveEvents.publishChange(userId, …)` or `projectEvents`. A browser tab showing the library refreshes as soon as an agent writes to it. This is the part of a full-stack MCP endpoint that is easiest to forget.
- **Paginate and truncate.** List tools take `page`/`limit` and return `total`, `pages`, `hasMore` and `nextPage`. Long text is cut (`MAX_CONTENT_PREVIEW_CHARS = 4096`, posts at 280) with `truncated: true`, and a separate `get_*` tool returns the full value.
- **Check quotas before writing.** Tools that create stored data call `checkStorageLimit()` first, with the same estimate as the REST routes, so both paths refuse at the same point.
- **Never sign arbitrary URLs.** Tools return internal storage keys. `get_file_urls` presigns them only after `resolveOwnedStorageKeys()` confirms that one of this user's library items, album items, job outputs, project workflow items or post media references each key. Values that are already `http(s)://` or `data:` are refused.
- **Set `structuredContent` when a client or view renders the result.** The MCP router (Step 6) forwards it only when it is a plain object.

If the server has rules that apply to every tool, for example how to read ids the user pastes, put them in the server `instructions` (Step 6) instead of repeating them in each description. Remix Studio's are in `server/mcp/resource-refs.ts`.

---

## Step 5: Gate write tools behind confirmation

An external MCP client may run tools without asking the user. Remix Studio makes every non-read tool a two-call protocol, so a well-behaved agent has to show the user the effect before anything changes. The code is in `server/mcp/tool-confirmation.ts`.

**Which tools are gated:**

```ts
export function toolRequiresConfirmation(tool): boolean {
  if (typeof tool.requiresConfirmation === 'boolean') return tool.requiresConfirmation;
  return tool.category !== 'read' || tool.annotations.readOnlyHint === false;
}
```

**Gated tools get two extra input fields** on the MCP transport only:

```ts
export function getTransportInputSchema(tool): z.ZodRawShape {
  if (!toolRequiresConfirmation(tool)) return tool.inputSchema;
  return {
    ...tool.inputSchema,
    confirmed: z.boolean().optional().describe('Set to true only after the user explicitly approves this exact action. …'),
    confirmationHash: z.string().min(1).optional().describe('Echo back the confirmationHash returned by the preview call. …'),
  };
}
```

**The call is resolved before the handler runs:**

1. Strip `confirmed` and `confirmationHash` from the input. What is left are the normalized arguments.
2. If `confirmed !== true`, do not run the handler. Return a preview:
   ```json
   {
     "requiresConfirmation": true,
     "confirmationLevel": "write",
     "tool": { "name": "create_library", "title": "Create Library", "category": "mutate" },
     "summary": "Create a text library named \"Scripts\".",
     "normalizedArguments": { "name": "Scripts", "type": "text" },
     "confirmationHash": "9f2c…",
     "message": "Review this action with the user. To execute it, re-call create_library with the exact same arguments plus confirmed: true and the returned confirmationHash."
   }
   ```
3. If `confirmed === true`, recompute `sha256(toolName + "\0" + stableStringify(normalizedArguments))` (keys sorted at every depth) and compare it with the hash the client sent. If they differ or the hash is missing, return an error. If they match, run the handler.

The hash needs no server-side storage, and it ties the approval to the exact arguments the user saw. It is a protocol nudge, not a security boundary: a client that ignores the user can still make both calls. Real authorization stays in the token and in the handler's ownership checks.

For every new write tool, add a case to `summarizeToolEffect()` so the preview says what will change in plain words ("Move 3 items from library 'Scripts' to the Recycle Bin."). The default ("Run write tool …") tells the user nothing.

Set `requiresConfirmation: false` only for writes the user cannot see that undo themselves. `create_upload` is the example: staging expires on its own, and the attach tools that use the staged file ask for approval.

---

## Step 6: Serve the MCP transport at `/mcp`

`server/mcp/mcp-server.ts`, condensed:

```ts
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { Hono } from 'hono';

const sha256 = (v: string) => crypto.createHash('sha256').update(v).digest('hex');

// Behind a reverse proxy, the public origin comes from the forwarded headers.
function getBaseUrl(req: Request): string {
  const proto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim();
  const host = req.headers.get('x-forwarded-host')?.split(',')[0]?.trim();
  return proto && host ? `${proto.toLowerCase()}://${host}` : new URL(req.url).origin;
}

// 1. Resolve the bearer token to a user: OAuth access token first, then PAT.
async function resolveBearer(prisma: PrismaClient, authHeader?: string): Promise<string | null> {
  if (!authHeader?.startsWith('Bearer ')) return null;
  const tokenHash = sha256(authHeader.slice(7));

  const oauth = await prisma.oAuthAccessToken.findUnique({ where: { token: tokenHash } });
  if (oauth && !oauth.revoked && oauth.expiresAt > new Date()) return oauth.userId;

  const pat = await prisma.personalAccessToken.findUnique({ where: { tokenHash } });
  if (pat && !pat.revoked && (!pat.expiresAt || pat.expiresAt > new Date())) {
    // Fire-and-forget: never make a tool call wait on an audit write.
    prisma.personalAccessToken.update({ where: { id: pat.id }, data: { lastUsedAt: new Date() } }).catch(() => {});
    return pat.userId;
  }
  return null;
}

// 2. Register one tool, wrapping its handler with the confirmation gate.
function registerToolOnServer(server: McpServer, tool, userId: string, deps: ToolDependencies) {
  const appMeta = getMcpAppToolMeta(tool.name);                  // Step 13, optional
  server.registerTool(
    tool.name,
    {
      description: tool.description,
      inputSchema: getTransportInputSchema(tool),
      annotations: { title: tool.title, ...tool.annotations },
      ...(appMeta ? { _meta: appMeta } : {}),
    },
    async (input) => {
      const resolution = resolveExternalToolCall(tool, input);
      const result = resolution.kind === 'execute'
        ? await tool.handler(userId, resolution.input)
        : resolution.result;
      const structuredContent = isPlainObject(result.structuredContent) ? result.structuredContent : undefined;
      const resultMeta = appMeta && !result.isError
        ? await buildMcpAppResultMeta(tool.name, structuredContent, deps.storage)   // Step 13
        : undefined;
      return {
        content: [{ type: 'text' as const, text: result.text }],
        ...(structuredContent ? { structuredContent } : {}),
        ...(resultMeta ? { _meta: resultMeta } : {}),
        ...(result.isError ? { isError: true } : {}),
      };
    },
  );
}

// 3. One server per request, bound to the authenticated user.
function createMcpServerInstance(deps: ToolDependencies, userId: string, appBaseUrl: string) {
  const server = new McpServer({ name: 'remix-studio', version: '1.0.0' }, { instructions: RESOURCE_REF_GUIDE });
  for (const tool of createAssistantToolDefinitions({ ...deps, appBaseUrl })) {
    registerToolOnServer(server, tool, userId, deps);
  }
  registerMcpAppResources(server, deps.storage);                 // Step 13, optional
  return server;
}

export function createMcpRouter(prisma: PrismaClient, deps: ToolDependencies) {
  const router = new Hono<{ Variables: { mcpUserId: string } }>();

  const auth = async (c, next) => {
    const userId = await resolveBearer(prisma, c.req.header('authorization'));
    if (!userId) {
      // RFC 9728 challenge: tells the client where OAuth discovery starts.
      const resourceMetadata = `${getBaseUrl(c.req.raw)}/.well-known/oauth-protected-resource`;
      c.header('WWW-Authenticate', `Bearer realm="remix-studio", scope="mcp:tools", resource_metadata="${resourceMetadata}"`);
      return c.json({ error: 'Unauthorized' }, 401);
    }
    c.set('mcpUserId', userId);
    return next();
  };
  router.use('/mcp', auth);
  router.use('/mcp/*', auth);

  router.all('/mcp', async (c) => {
    const server = createMcpServerInstance(deps, c.get('mcpUserId'), getBaseUrl(c.req.raw));
    const transport = new WebStandardStreamableHTTPServerTransport(); // no sessionIdGenerator → stateless
    await server.connect(transport);
    return transport.handleRequest(c.req.raw);
  });

  return router;
}
```

Notes on this step:

- **Use `WebStandardStreamableHTTPServerTransport`.** It takes and returns Web-standard `Request`/`Response`, which is what Hono hands you (`c.req.raw`). There is no Node `req`/`res` adapter to write.
- **Leave `sessionIdGenerator` unset.** Without it the transport runs stateless and refuses to handle a second request, which is why a new transport (and server) is created each time. Clients get no `Mcp-Session-Id` and nothing has to be cleaned up.
- **Expect SSE-formatted responses.** `enableJsonResponse` is off by default, so a response comes back as `event: message` / `data: {…}`. Clients must send `Accept: application/json, text/event-stream`, or the transport answers 406.
- **The 401 challenge is how OAuth starts.** An MCP client that gets a 401 with `resource_metadata` follows it into discovery (Step 7) on its own. Without that header, clients cannot find your authorization server.
- **Per-request cost is small.** Building the tool list allocates Zod schemas and closures but does no I/O. Any expensive setup belongs in `ToolDependencies`, which are built once in `createApp()`.

---

## Step 7: Build the OAuth authorization server

All of this is in `server/routes/oauth.ts`. Here is what an MCP client does the first time it connects:

```
client                                   server
  │ POST /mcp  (no token)                   │
  │◀─────────── 401 WWW-Authenticate: … resource_metadata="…/.well-known/oauth-protected-resource"
  │ GET /.well-known/oauth-protected-resource ─▶ { resource: ".../mcp", authorization_servers: [base] }
  │ GET /.well-known/oauth-authorization-server ─▶ { authorization_endpoint, token_endpoint, registration_endpoint, … }
  │ POST /register { redirect_uris, token_endpoint_auth_method } ─▶ { client_id, client_secret? }
  │ open browser: GET /authorize?client_id&redirect_uri&response_type=code&state&code_challenge&code_challenge_method=S256
  │      no session cookie → 302 /login?next=/authorize?… → user signs in → full page load back to /authorize
  │      consent page → POST /authorize action=approve → 302 redirect_uri?code=…&state=…
  │ POST /token grant_type=authorization_code&code&code_verifier&redirect_uri ─▶ { access_token, refresh_token, expires_in: 3600 }
  │ POST /mcp  Authorization: Bearer <access_token> ─▶ tools
  │ … an hour later: POST /token grant_type=refresh_token ─▶ new pair (old one revoked)
```

### 7.1 CORS for browser-based clients

The MCP Inspector's direct mode and other browser clients call discovery, registration and the token endpoint across origins:

```ts
const oauthCors = cors({
  origin: '*',
  allowHeaders: ['Authorization', 'Content-Type', 'Accept', 'MCP-Protocol-Version'],
  allowMethods: ['GET', 'POST', 'OPTIONS'],
});
router.use('/.well-known/*', oauthCors);
router.use('/register', oauthCors);
router.use('/token', oauthCors);
```

Do not put this CORS on `/authorize` or on `/api/*`. Those use the session cookie.

### 7.2 Discovery documents

```ts
router.get('/.well-known/oauth-authorization-server', (c) => {
  const base = getBaseUrl(c.req.raw);
  return c.json({
    issuer: base,
    authorization_endpoint: `${base}/authorize`,
    token_endpoint: `${base}/token`,
    registration_endpoint: `${base}/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'none'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: ['mcp:tools'],
  });
});

router.get('/.well-known/oauth-protected-resource', (c) => {
  const base = getBaseUrl(c.req.raw);
  return c.json({
    resource: `${base}/mcp`,
    authorization_servers: [base],
    bearer_methods_supported: ['header'],
    scopes_supported: ['mcp:tools'],
  });
});
```

Both documents use the **request's** origin, from the forwarded headers, not `APP_URL`. In production the reverse proxy must set `X-Forwarded-Proto` and `X-Forwarded-Host`. If it doesn't, the documents advertise the internal `http://` address and clients fail to connect.

### 7.3 Dynamic client registration: `POST /register`

1. Require a non-empty `redirect_uris`. Every URI must be `https:` or point at `localhost`, `127.0.0.1` or `::1`.
2. Create a `client_id` from 16 random bytes in base64url. If `token_endpoint_auth_method` is `none` (a public client such as a CLI), issue no secret. Otherwise create a 32-byte secret and store only its SHA-256.
3. If the request carries a valid session cookie, store `createdByUserId`. That is how the settings page tells "clients I registered", which the user can edit, from "clients that hold a token for me".
4. Reply `201` with `client_id`, `client_secret` (when issued), `client_secret_expires_at: 0`, and the stored metadata.

### 7.4 Authorization: `GET` and `POST /authorize`

`GET /authorize`:

1. Require `client_id`, `redirect_uri` and `response_type=code`. Load the client and require that `redirect_uri` exactly matches one of its registered URIs. Until both pass, answer with a 400 and never redirect.
2. Apply the PKCE rule (`pkceProblem`): `code_challenge_method` must be `S256` (a missing method is read as `S256`), and a client without a secret must send a `code_challenge`. If either fails, redirect to `redirect_uri?error=invalid_request&error_description=…&state=…`, as RFC 6749 §4.1.2.1 asks once the client and redirect URI are known.
3. Read the session cookie (`token`, the app's normal login JWT). If there is none, redirect to `/login?next=<this path and query>`. The frontend sends the user back here after sign-in (Step 10).
4. Render a server-side consent page with the client's name, the scope, and a form that posts every parameter back as hidden fields: `client_id`, `redirect_uri`, `state`, `code_challenge`, `code_challenge_method`. Escape every value you put into the HTML (`renderAuthorizePage` has an `escHtml` helper). The page is plain HTML from the server, not an SPA route, so it works before the SPA bundle loads and keeps OAuth out of the client router.

`POST /authorize`:

1. Load the client and check `redirect_uri` against its registered URIs again, with a 400 on failure. The form's hidden fields can be edited, so this check comes before any redirect, the deny answer included.
2. If `action=deny`, redirect to `redirect_uri?error=access_denied&state=…`.
3. Apply the same PKCE rule as `GET`, for the same reason.
4. Resolve the user from the session cookie again. If there is none, redirect to login.
5. Store a 32-byte authorization code with `userId`, `redirectUri`, `scope`, `codeChallenge`, `codeChallengeMethod` and a 10-minute `expiresAt`.
6. Redirect to `redirect_uri?code=…&state=…`.

The session cookie is `SameSite=Lax`, so a cross-site form post to `/authorize` arrives without it and ends at the login page. That is what protects the consent form from CSRF.

### 7.5 Token endpoint: `POST /token`

Accept both `application/x-www-form-urlencoded` and JSON bodies. Take client credentials from `Authorization: Basic` (URL-decode both parts) or from `client_id`/`client_secret` in the body.

`grant_type=authorization_code`:

1. Load the client. If it has a secret hash, require a matching secret (`401 invalid_client`).
2. Load the code. It must exist, belong to this client, be unused, be unexpired, and match `redirect_uri` when one is sent. Otherwise return `400 invalid_grant`.
3. If a `code_challenge` was stored, require `code_verifier`, require the stored method to be `S256`, and check `base64url(sha256(verifier)) === challenge`. If no challenge was stored and the client has no secret, refuse with `invalid_grant`.
4. Mark the code used, then issue a 32-byte access token (1 hour) and refresh token (30 days), storing their hashes in one `OAuthAccessToken` row.
5. Reply `{ access_token, token_type: 'Bearer', expires_in: 3600, refresh_token, scope }`.

`grant_type=refresh_token` rotates the pair on every use:

1. Check the client as above. Look the row up by `sha256(refresh_token)`. It must belong to this client and be unexpired.
2. If the row is **revoked**:
   - with no `rotatedToId`, it was explicitly revoked: return `invalid_grant`;
   - rotated **within 60 seconds** and its successor still usable: the client probably never got the previous response, so rotate the successor and return a fresh pair;
   - otherwise it is reuse of a spent token, which means it may have been stolen: walk the `rotatedToId` chain, revoke every token in it, and return `invalid_grant`.
3. In **one transaction**, create the new row and mark the old one `revoked`, with `rotatedToId` and `rotatedAt` set. If that ran as two separate writes, a crash between them could leave the user with a revoked token and no successor.
4. Log refresh failures with a reason code (`not_found`, `client_mismatch`, `expired`, `revoked`, `reuse_detected`). Never log token material.

### 7.6 Hardening, and what to leave alone

Every change here runs in front of every MCP client's sign-in. A check that one client fails turns into "authentication is broken" for that client's users. Run the full flow against real clients (Step 15) before and after any change to this file.

What the official TypeScript client (`@modelcontextprotocol/sdk`, `client/auth.js`) sends: PKCE with `S256` on every authorization request (it refuses servers that do not advertise `S256`), `redirect_uri` in the token request, and `resource` on both requests, but only when protected resource metadata exists, using the `resource` value from that metadata. Clients built on other libraries, and clients registered by hand, may send less.

Remix Studio applies these two (7.4 and 7.5), because no correct flow is affected:

- **Re-check `redirect_uri` against the client in `POST /authorize`**, not only in `GET`. `GET` already requires an exact match and the consent form posts the same value back, so only an edited form fails.
- **Require PKCE with `S256` for public clients** (`token_endpoint_auth_method: none`, no secret). A public client has nothing else to prove that it started the flow. Reject `plain` everywhere: the metadata advertises only `S256`, and the official client never sends `plain`.

`tests/integration/mcp-oauth.test.ts` covers both: the flows clients use today, and the requests the server refuses.

Leave these alone:

- **Do not require PKCE from confidential clients.** The connections page registers clients by hand for tools that cannot register themselves, and those may authenticate with a client secret and no PKCE.
- **Do not make `redirect_uri` mandatory at `/token`.** The official client sends it, but others may not, and PKCE already ties the code to the client that started the flow.
- **Do not enforce the `resource` parameter or bind tokens to an audience.** Clients send the resource in different forms (the URL the user typed, with or without a trailing slash, or the metadata's value). The server computes its own origin from proxy headers, and personal access tokens have no resource at all. A single mismatch makes every `/mcp` call return 401. This server issues tokens only for itself, so binding them adds little.

---

## Step 8: Personal access tokens and the management API

Some clients cannot run an OAuth flow, such as scripts, CI jobs and older MCP clients. Personal access tokens (PATs) cover them with a long-lived bearer token that the user creates in the web app. These routes use the normal session-cookie `authMiddleware` because the browser calls them.

| Route | Behaviour |
|---|---|
| `GET /api/oauth/tokens` | The user's non-revoked PATs: `name`, `tokenPrefix`, `lastUsedAt`, `expiresAt`, `expired`. Never the hash. |
| `POST /api/oauth/tokens` `{ name, expiresInDays? }` | Creates `pat_<32 random bytes, base64url>`, stores `sha256` and the first 12 characters, and returns the raw token **once**. |
| `DELETE /api/oauth/tokens/:id` | `updateMany({ where: { id, userId, revoked: false }, data: { revoked: true } })`. A 404 if nothing matched. |
| `GET /api/oauth/clients` | Clients the user registered **or** that hold a live token for the user, with `activeTokens` and `isOwned`. |
| `PATCH /api/oauth/clients/:clientId` `{ redirect_uris }` | Same URI rules as `/register`. Allowed only when `createdByUserId` is this user. |
| `DELETE /api/oauth/clients/:clientId/revoke` | Revokes every token this user granted the client. Other users' grants are untouched. |

The `pat_` prefix makes tokens easy to spot in logs and in secret scanners. `resolveBearer` tries OAuth first, then PAT, so both work in the same `Authorization: Bearer` header.

---

## Step 9: Mount the routes in the Node server

In `server/app.ts`, `createApp()` builds the dependencies once and mounts both routers. Build `toolDeps` in one place, because the assistant runtime gets the same object:

```ts
app.route('/', createOAuthRouter(prisma));

const toolDeps = {
  repository, userRepository, prisma, providerRepository,
  storage, exportStorage, exportManager, queueManager,
  projectEvents, liveEvents,
};
app.route('/', createMcpRouter(prisma, toolDeps));
app.route('/', createStagedUploadRouter({ prisma, storage, exportStorage, repository, userRepository }));

const assistantRunner = new AssistantRunner(assistantRepo, providerRepository, toolDeps);
```

The routes also have to win against the SPA. `server.ts` differs by environment:

- **Development.** A plain `http.createServer` sends server paths to Hono and everything else to Vite's middleware. MCP and OAuth paths must be on that list:
  ```ts
  if (url.startsWith('/api/') || url.startsWith('/mcp') || url.startsWith('/authorize') ||
      url.startsWith('/register') || url.startsWith('/token') || url.startsWith('/.well-known/') || …) {
    honoListener(req, res);
  } else {
    vite.middlewares(req, res);
  }
  ```
  A path left off the list gets Vite's `index.html`, and an MCP client then sees HTML where it expected JSON.
- **Production.** Hono serves everything. The routers are mounted inside `createApp()` before `server.ts` adds the static-asset middleware and the `app.get('*')` SPA fallback, so `/mcp`, `/authorize` and `/.well-known/*` match first.

`/authorize` and `/token` are top-level paths, not under `/api/`, because OAuth clients build them from the discovery document. Any rate limiter, body-size limit or origin check you put on `/api/*` does not cover them. Add what they need explicitly.

---

## Step 10: Frontend, part 1: the login hand-off

When `/authorize` finds no session, it redirects to `/login?next=/authorize?...`. The login page must:

1. **Accept only same-site relative paths** in `next`. Remix Studio uses `rawNext.startsWith('/') ? … : '/'`, which stops `next` from being used as an open redirect.
2. **Leave the SPA with a full page load** when `next` is a server route. React Router would otherwise try to render `/authorize` itself. From `src/v2/pages/Login.tsx`:
   ```ts
   /** Paths the router can show; the OAuth and MCP endpoints need a full page load instead. */
   function isClientRoutablePath(url: string) {
     if (!url.startsWith('/')) return false;
     const pathname = new URL(url, window.location.origin).pathname;
     if (pathname === '/authorize' || pathname === '/register' || pathname === '/token') return false;
     if (pathname.startsWith('/.well-known/') || pathname.startsWith('/mcp') || pathname.startsWith('/api/')) return false;
     return true;
   }

   const go = (destination: string) => {
     if (isClientRoutablePath(destination)) navigate(destination, { replace: true });
     else window.location.replace(destination);
   };
   ```
3. **Redirect after every sign-in method.** Password, passkey and two-factor completion call `finishLogin()`, which calls `go(nextUrl)`. So does the effect that runs when the page loads and a session already exists. Sign-in that leaves the site, such as Google, has to carry `next` through the provider round trip. Remix Studio's `server/routes/auth.ts` puts it in the signed `state` flow token and, on success, redirects straight to it from the server.
4. **Set the session cookie the server reads.** `/authorize` reads the `token` cookie, so the login flow has to set it as an HTTP cookie. A token kept only in JavaScript memory or `localStorage` is not sent with the browser's request to `/authorize`.

---

## Step 11: Frontend, part 2: the connections page

Users need a page in the app for MCP access. In Remix Studio it is the **Connected apps** page, `src/v2/pages/ConnectedApps.tsx` at `/connected-apps` (`/account/mcp` and `/assistant/settings?tab=mcp` redirect there), built from the parts in `src/v2/components/connected-apps/`. Its API calls live in `src/api.ts` (`fetchOAuthClients`, `registerOAuthClient`, `updateOAuthClientRedirectUris`, `revokeOAuthClient`, `fetchPersonalAccessTokens`, `createPersonalAccessToken`, `revokePersonalAccessToken`).

The page has four parts:

1. **Setup snippets built from `window.location.origin`**, each with a copy button, in an OAuth form and a token form:
   ```bash
   claude mcp add --transport http remix-studio https://studio.example.com/mcp
   ```
   ```bash
   claude mcp add --transport http remix-studio https://studio.example.com/mcp --header "Authorization: Bearer YOUR_MCP_TOKEN"
   ```
   ```bash
   codex mcp add remix-studio --url https://studio.example.com/mcp
   ```
   ```bash
   codex mcp login remix-studio
   ```
   ```json
   { "mcpServers": { "remix-studio": { "type": "http", "url": "https://studio.example.com/mcp",
       "headers": { "Authorization": "Bearer YOUR_MCP_TOKEN" } } } }
   ```
2. **Personal access tokens.** A create form with a name and an expiry (never, 7, 30 or 90 days, 1 year). The new token is shown **once** in a copy field, with a clear note that it cannot be shown again. Below it, a list showing prefix, last used (relative time) and expiry, with a revoke action behind a confirm dialog.
3. **Connected OAuth clients.** Name, redirect URIs and active-token count. Revoke access for any client. Clients the user registered (`isOwned`) can also have their redirect URIs edited.
4. **Manual client registration** for clients that cannot register themselves. It posts to `/register` from the browser, which sends the session cookie, so the client is recorded as owned. Show the returned `client_id` and `client_secret` once.

Build it from the app's own component library and keep every string in i18n. The tokens and clients on this page are the only way users can see and cut off what an agent can do on their behalf.

---

## Step 12: Keep file bytes out of tool calls

Large files sent as base64 inside JSON-RPC are slow, fill the model's context, and hit body limits. Remix Studio moves bytes over plain HTTP and passes only ids through tools.

**Upload (agent → app), the staged-upload pattern:**

1. `create_upload({ files: [{ filename, mimeType, size }] })` creates a staged upload per file. It returns an `uploadId`, a one-time `uploadUrl` (`/api/staged-uploads/:id?token=…`, valid 15 minutes) and a ready-made `curl -T` command. The tool is marked `mcpOnly: true` because the in-app assistant has no file bytes to send, and `requiresConfirmation: false` because staging changes nothing the user can see.
2. The agent `PUT`s the raw bytes to `uploadUrl`. `server/routes/staged-uploads.ts` checks the single-use token, the declared size and type, and the file's real content type.
3. The agent passes the `uploadId` to an attach tool (`add_files_to_library`, `create_posts_from_files`, `add_media_to_post`, or a workflow item in `update_project`). That call is gated by Step 5. Staged files expire after 24 hours and count toward quota until then.

**Download (app → agent):** tools return internal storage keys. `get_file_urls({ keys, expires_in, download })` presigns up to 50 keys after the ownership check described in Step 4, and returns refused keys in a separate `denied` list instead of failing the whole call.

---

## Step 13 (optional): Interactive views with MCP Apps

MCP Apps (the `io.modelcontextprotocol/ui` extension) lets a host such as Claude render an HTML view next to a tool result in a sandboxed iframe. Hosts without the extension ignore it and show the text result, so adding views changes nothing for them.

### 13.1 Write the views

Views live in `src/mcp-apps/`, one `.html` entry, one `.tsx` and one `.css` per view (`media-grid`, `queue-monitor`, `post-preview`, `project-preview`, `generation-batch`), plus `shared/` for the runtime, UI pieces, styles and i18n.

The runtime hook, `src/mcp-apps/shared/runtime.ts`, wraps `useApp` from `@modelcontextprotocol/ext-apps/react`:

```ts
const { app, isConnected } = useApp({
  appInfo: { name: `remix-studio-${viewName}`, version: '1.0.0' },
  capabilities: {},
  onAppCreated: (created) => {
    // Attach before the handshake, or the result sent right after connecting is lost.
    created.addEventListener('toolinput', (p) => setToolArgs(p.arguments ?? {}));
    created.addEventListener('toolresult', (p) => setState(readResult(p)));
    created.addEventListener('toolcancelled', () => setState({ error: 'Cancelled', … }));
    created.addEventListener('hostcontextchanged', (p) => setHostContext((prev) => ({ ...prev, ...p })));
  },
});
useHostStyles(app, app?.getHostContext());   // host CSS variables
// applyDocumentTheme(hostContext.theme) for light/dark; hostContext.locale for i18n
```

A view reads `structuredContent`, falling back to parsing the text. It can page or refresh with `app.callServerTool({ name, arguments })`, but only when the host advertises `serverTools`. It opens links through `app.openLink({ url })`. It has **no network access to your server**, so all code and CSS is inlined, and media can come only from URLs the server signed into the result.

### 13.2 Share the result contract

Nothing at runtime checks that a view reads the fields a tool returns. A renamed field does not raise an error. The view falls back to placeholders instead: steps labelled "Step", empty stats, a card with only a title. The type system is the only thing that catches it, so the tool and the view have to share one type.

- **Contract types.** `src/mcp-apps/shared/contracts.ts` defines the result each view renders (`ProjectViewResult`, `PostViewResult`), and the `MEDIA_URLS_META_KEY` constant. Both the server (`tool-definitions.ts`, `mcp-apps.ts`) and the views import it. It holds types and constants only, so importing it adds no runtime code to either side.
- **Handlers check their result against the contract.** A handler builds its `structuredContent` as the contract type, or with `satisfies`: `structuredContent: { … } satisfies ProjectViewResult`. The model's text result stays free-form.
- **One shape per view.** Several tools can feed one view. All the project tools (`get_project`, `create_project_with_workflow`, `update_project`, `draft_jobs`, `get_project_job_counts`) return `ProjectViewResult`. The three that return a whole project build it with the shared `projectViewFields()` helper; `draft_jobs` and `get_project_job_counts` return only the project id, name, link and `counts`. An `action` field (`read`, `created`, `updated`, `drafted`, `counted`) tells the view what the call did, so it does not infer that from which fields are present.
- **Results must survive `JSON.stringify`.** Prisma `BigInt` columns such as `PostMedia.size` throw on serialization. Convert them to numbers before returning, as the REST routes do.
- **Keep result-to-display logic in a pure function.** `src/mcp-apps/project-model.ts` exports `toProjectView(result, t)`, which turns a `ProjectViewResult` into labelled steps, stats and a summary line. The `.tsx` file only renders that model, so the model can be tested without a DOM or a host.
- **Contract tests.** `tests/unit/server/mcp-app-contracts.test.ts` runs the real handlers against mocked repositories, passes their `structuredContent` through the view's model, and asserts that no placeholder comes out. It also checks that every name in `MCP_APP_TOOL_NAMES` is a real tool.

The project and post results are covered so far. The media-grid, queue-monitor, post-preview and generation-batch views still declare their own result interfaces in their `.tsx` files.

### 13.3 Build each view to a single HTML file

`scripts/build-mcp-apps.mjs` runs one Vite build per view with `vite-plugin-singlefile`, writing `dist/mcp-apps/<view>.html`. Inlining needs a single entry, hence one build each.

```js
await build({
  configFile: false,
  root: 'src/mcp-apps',
  plugins: [react(), viteSingleFile({ removeViteModuleLoader: true })],
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  build: { outDir: 'dist/mcp-apps', emptyOutDir: false, rollupOptions: { input: `src/mcp-apps/${view}.html` } },
});
```

`package.json` has `"build:mcp-apps": "node scripts/build-mcp-apps.mjs"`, and the main `build` script runs it before the server bundle. In development, run `npm run build:mcp-apps` once. Until you do, the resource returns a short "has not been built" page instead of failing.

### 13.4 Serve the views and attach them to tools

`server/mcp/apps/mcp-apps.ts` holds a `VIEWS` table (file, `ui://remix-studio/<view>.html` URI, title, description) and an `APP_TOOLS` table that maps tool names to a view, plus an optional `mediaKeys(result)` extractor.

- **Tool metadata.** `getMcpAppToolMeta(name)` returns `{ ui: { resourceUri }, 'ui/resourceUri': resourceUri }`. The flat key is for hosts built against early drafts. Step 6 passes it as `_meta` to `registerTool`.
- **Cache-busting URI.** The `resourceUri` carries `?v=<first 12 hex of sha256(html)>`. Hosts cache a view by URI, so a rebuilt view needs a new one.
- **Resources.** `registerMcpAppResources()` registers each view twice: the plain URI, and a `ResourceTemplate` matching `<uri>{?v}`. Any version query, including a stale one from a tool list fetched before a deploy, then reads the current build. The resource has MIME type `text/html;profile=mcp-app` and `_meta.ui = { csp: { resourceDomains: [storageOrigin] }, prefersBorder: true }`. The storage origin is read from a presigned URL, so AWS virtual-hosted buckets, path-style MinIO and R2 custom domains all come out right.
- **Signed media in the result.** `buildMcpAppResultMeta()` runs the tool's `mediaKeys` extractor on `structuredContent`, presigns up to 300 keys for one hour, and returns them under the result `_meta` key `remix-studio/mediaUrls`. Hosts pass `_meta` to the view but keep it out of the model's context, so the model's text result does not change. The keys came from the handler's own user-scoped result, so they need no second ownership check.

The meta key is `MEDIA_URLS_META_KEY` in `src/mcp-apps/shared/contracts.ts`. `mcp-apps.ts` writes it and `shared/runtime.ts` reads it, both through that import.

---

## Step 14 (optional): Reuse the registry in an in-app assistant

Remix Studio's chat assistant calls the same tools in-process, without HTTP. `server/assistant/assistant-runner.ts`:

```ts
this.tools = [
  ...createAssistantToolDefinitions(toolDeps).filter((tool) => !tool.mcpOnly),
  createAskUserTool(),
  createUpdateStepsTool(),
];
```

- The runner validates model output with `z.object(tool.inputSchema)`, calls `tool.handler(userId, input, { conversationId })`, and uses `toolRequiresConfirmation(tool)` to decide when to show its own approval UI instead of the hash protocol.
- Tools that only make sense with a shell and local files (`create_upload`) are marked `mcpOnly`, and tools that only make sense in chat (`ask_user`) are added by the runner alone.

**Hosting MCP Apps views in your own frontend.** The chat renders the same views as Claude through `src/v2/components/assistant/McpAppFrame.tsx`:

1. Load the view HTML from `GET /api/assistant/apps/resource?uri=…` and the stored call from `GET /api/assistant/conversations/:id/apps/:toolCallId`. The server presigns the media again, because links from an old conversation have expired.
2. Inject a strict CSP `<meta>`: `default-src 'none'`, inline script and style only, images and media from `data:`, `blob:` and the declared `resourceDomains`, `connect-src 'none'`.
3. Render it into `<iframe sandbox="allow-scripts" referrerPolicy="no-referrer">` through `srcdoc`, after connecting an `AppBridge` from `@modelcontextprotocol/ext-apps/app-bridge` over a `PostMessageTransport` to the frame's window.
4. Send host context (theme, locale, time zone, container width, and the app's design tokens mapped onto the MCP Apps style variables), then `sendToolInput` and `sendToolResult` from `oninitialized`. Push `setHostContext` again when the theme, language or width changes.
5. Handle `oncalltool` by posting to `/api/assistant/apps/call-tool`. The server lets views call **read tools only** (`category === 'read'`). Handle `onopenlink` by routing same-origin links inside the SPA and opening other `http(s)` links in a new tab. Handle `onsizechange` by resizing the frame.

---

## Step 15: Verify

### Manual checks

Start the app (`npm run dev`), create a PAT in the connections page, and export it as `REMIX_STUDIO_TOKEN`.

The challenge must name the resource metadata:

```bash
curl -i -X POST http://localhost:3000/mcp
```

Expect `401` and `WWW-Authenticate: Bearer realm="remix-studio", scope="mcp:tools", resource_metadata="http://localhost:3000/.well-known/oauth-protected-resource"`.

Both discovery documents must return JSON, not the SPA's HTML:

```bash
curl -s http://localhost:3000/.well-known/oauth-protected-resource
```

```bash
curl -s http://localhost:3000/.well-known/oauth-authorization-server
```

List the tools with the token. The response is SSE-formatted (`event: message`, then `data: {...}`):

```bash
curl -sS http://localhost:3000/mcp -H "Authorization: Bearer $REMIX_STUDIO_TOKEN" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

Call a write tool without confirmation. It must return a preview with a `confirmationHash` and change nothing:

```bash
curl -sS http://localhost:3000/mcp -H "Authorization: Bearer $REMIX_STUDIO_TOKEN" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"create_library","arguments":{"name":"MCP check","type":"text"}}}'
```

Repeat the call with `"confirmed": true, "confirmationHash": "<hash>"` added to `arguments`. Then check that the library appears in an open browser tab without a reload (live events), and that the returned `url` opens it.

Run the full OAuth flow, including dynamic registration, consent and refresh, with the Inspector:

```bash
npm run mcp:inspect
```

Then connect a real client. Remove the server from the client afterwards if it was only for testing.

```bash
claude mcp add --transport http remix-studio http://localhost:3000/mcp
```

Signed out in the browser, the client's sign-in must go `/authorize` → `/login` → back to the consent page → approve → connected.

### Automated tests

The test harness in `tests/support/test-app.ts` builds the real app against a test database and S3 server. Start the services with `npm run test:services:up`, then run `npm run test:integration`.

`tests/integration/mcp-oauth.test.ts` covers the sign-in. It checks the 401 challenge and discovery. It runs register → consent (with the user's cookie) → token → `tools/list` for a public client with PKCE, a basic-auth client with PKCE, and a client with a secret and no PKCE. It also checks refresh rotation, single-use codes, a wrong verifier, deny, and a personal access token. It then checks everything 7.6 refuses. Run it before and after any change to `server/routes/oauth.ts` or to the bearer check: the first group must pass on both sides.

`tests/unit/server/mcp-app-contracts.test.ts` covers the MCP Apps results (13.2). It needs no services: run `npm test`.

Still to write:

- **Unit, confirmation gate:** preview on the first call, error without a hash, error on a hash for different arguments, execution on a matching hash, and no gate for read tools.
- **Integration, `/mcp`:** expired and revoked tokens get the same 401 as unknown ones. A read tool returns only the caller's data when a second user exists.
- **Integration, refresh reuse:** reusing a spent refresh token outside the grace window revokes the chain.

---

## Recipe: adding a tool

1. Add a `tools.push({...})` block in `createAssistantToolDefinitions()` (`server/mcp/tool-definitions.ts`), next to related tools.
2. Pick `category` and `annotations` honestly. `read` tools must not write. Anything that deletes or cannot be undone is `destructive` with `destructiveHint: true`.
3. Write the description for the model: what, when, returns, next tool. `.describe()` every field, with bounds and defaults.
4. In the handler: user-scoped lookups, ownership checks on every id and storage key, quota check before creating stored data, `isError` results with a next step, links from `appUrls`, and `liveEvents`/`projectEvents` after writes.
5. For a write tool, add a `summarizeToolEffect()` case in `server/mcp/tool-confirmation.ts`.
6. If a view should render the result, add it to `APP_TOOLS` in `server/mcp/apps/mcp-apps.ts`, with a `mediaKeys` extractor if it shows stored media. Return `structuredContent` typed as the view's contract from `src/mcp-apps/shared/contracts.ts` (13.2), and add a case to `tests/unit/server/mcp-app-contracts.test.ts`.
7. If the tool needs local files or a shell, set `mcpOnly: true`.
8. Run `npm run lint`, then call the tool through `tools/list` and `tools/call` as in Step 15. The in-app assistant picks it up with no other change.

## Recipe: adding a view

1. Create `src/mcp-apps/<view>.html`, `<view>.tsx` and `<view>.css`. Build on `useToolView()` and the shared UI.
2. Define the result type in `src/mcp-apps/shared/contracts.ts`, not next to the component, and have every handler that feeds the view return it (13.2). Put the result-to-display mapping in a pure `<view>-model.ts` and cover it in the contract test.
3. Add the name to `MCP_APP_VIEWS` in `scripts/build-mcp-apps.mjs` and an entry to `VIEWS` in `server/mcp/apps/mcp-apps.ts`.
4. Map the tools that render with it in `APP_TOOLS`.
5. Run `npm run build:mcp-apps`, then check the view in the Inspector or Claude, and in the in-app chat.

---

## Pitfalls

| Symptom | Cause |
|---|---|
| Client says the server returned HTML | The path is missing from the dev router list in `server.ts`, or a production route was registered after the SPA fallback. |
| `406 Not Acceptable` from `/mcp` | The request's `Accept` header lacks `text/event-stream` (and `application/json` for POST). |
| Every OAuth client gets 401 after an OAuth change, while PATs still work | A new check in `/authorize`, `/token` or the bearer check rejects something real clients send, most often an audience or `resource` comparison. Revert it, then reproduce with the Inspector and Claude Code before trying again. |
| Client never opens a browser to sign in | The 401 has no `WWW-Authenticate … resource_metadata=…`, or discovery is not reachable across origins (CORS). |
| Discovery advertises `http://` or an internal host | The proxy is not setting `X-Forwarded-Proto` / `X-Forwarded-Host`. `APP_URL` does not affect OAuth metadata. |
| After sign-in the user lands on a blank SPA page instead of consent | The login page used client-side navigation for `/authorize`. It must use `window.location.replace`. |
| Client is signed out every hour | It is not using the refresh token, or it stored the old refresh token after rotation. The 60-second grace window covers only a lost response. |
| A client suddenly has to sign in again | A refresh token was replayed outside the grace window and its whole rotation chain was revoked. Look for `reuse_detected` in the logs. |
| `Stateless transport cannot be reused across requests` | One transport instance was reused across requests. Create one (and one server) per request. |
| View shows placeholders ("Step", empty stats, a card with only a title) | The handler's `structuredContent` does not match what the view reads. Type it with the view's contract (13.2) and run the contract test. |
| `get_post` or another tool fails with `Do not know how to serialize a BigInt` | A Prisma `BigInt` column went into the result unconverted. |
| View shows broken images | The media key is not returned by `mediaKeys`, the presigned URL expired (one hour), or the storage origin is missing from `csp.resourceDomains`. |
| A host keeps rendering an old view after deploy | The `?v=` hash was not derived from the built HTML, or the views were not rebuilt. |
| Tool works in Claude but not in the in-app chat | It is marked `mcpOnly`, or the view called a non-read tool through the bridge. |
