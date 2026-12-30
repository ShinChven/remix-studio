# Model Context Protocol (MCP) and OAuth Implementation Guide

## Introduction

Remix Studio integrates the **Model Context Protocol (MCP)** to empower AI models with the ability to interact directly with the project's ecosystem. By exposing a set of specialized tools, Remix Studio allows LLMs to list libraries, search for prompts, create new content, and manage storage resources. To ensure these interactions are secure and standards-compliant, the project implements a robust **OAuth authorization layer** based on the OAuth 2.0 authorization code flow with PKCE support.

This document provides a deep dive into the architectural design, implementation details, and security mechanisms of both the MCP server and the OAuth authorization layer. It serves as a comprehensive reference for developers looking to understand, maintain, or extend the platform's AI-ready interfaces.

---

## 1. OAuth Connector Architecture

The OAuth implementation in Remix Studio is designed to be a modern authorization server built on OAuth 2.0 RFCs and modern security practices. In practice, the server supports the authorization code grant, refresh tokens, dynamic client registration, and PKCE (`S256`). Remix Runner has two grants of its own, `device_code` and `client_credentials`; see [1.4](#14-runner-authorization). It does not expose legacy grants such as the implicit grant, but it also does not currently require PKCE for every authorization request, so it should not be described as a strict OAuth 2.1 implementation.

### 1.1 Core Components and RFC Compliance

The authorization server is implemented in `server/routes/oauth.ts` using the Hono framework. It implements several key specifications:

- **RFC 8414 (Authorization Server Metadata):** The server exposes a metadata endpoint at `/.well-known/oauth-authorization-server`. This allows clients to automatically discover the authorization endpoint, token endpoint, supported scopes (`mcp:tools`), and supported grant types (`authorization_code`, `refresh_token`). This discovery mechanism is crucial for cross-platform compatibility, enabling tools like Claude Desktop to "find" the Remix Studio endpoints without manual configuration.
- **RFC 9728 (Protected Resource Metadata):** The metadata for the protected MCP resource is available at `/.well-known/oauth-protected-resource`. It points to the MCP endpoint (`/mcp`) and lists the authorized authorization servers. This RFC is particularly important for MCP, as it allows clients to verify that they are talking to the correct resource server and that the authorization server is trusted.
- **RFC 7591 (Dynamic Client Registration):** Clients can register themselves via the `/register` endpoint. This is essential for ecosystem growth, allowing third-party MCP clients to obtain a `client_id` and `client_secret` dynamically. The registration process enforces strict redirect URI validation (must be `localhost` or `https`) to prevent redirection attacks.
- **RFC 7636 (PKCE):** The server supports Proof Key for Code Exchange using the `S256` method. When a client sends a `code_challenge`, the token exchange validates the corresponding `code_verifier`. PKCE mitigates the risk of authorization code interception and is the recommended mode for public clients such as browser-based apps or CLI tools.

### 1.2 The Authorization Flow

The primary method for obtaining access to MCP tools is the **Authorization Code Flow**, with PKCE supported for clients that send a `code_challenge`:

1.  **Authorization Request (`GET /authorize`):** The client redirects the user to the authorization endpoint. The request includes parameters such as `client_id`, `redirect_uri`, `response_type=code`, `scope`, `code_challenge`, and `state`.
2.  **Authentication Check:** Remix Studio first checks if the user is logged in by verifying the `token` cookie. If the session is missing or invalid, the user is redirected to the login page with a `next` parameter to return them to the authorization flow after signing in.
3.  **User Consent:** Once authenticated, a consent page (`renderAuthorizePage`) is displayed. This page clearly shows the client's name and the specific scope they are requesting (`mcp:tools`). This ensures transparency, as users know exactly what permissions they are granting.
4.  **Authorization Code Issuance:** Upon clicking "Approve", the server generates a cryptographically secure `oAuthAuthorizationCode`. This code is short-lived (10 minutes) and is stored in the database along with the `code_challenge` and `userId`. The user is then redirected back to the client's `redirect_uri` with the `code` and the original `state`.
5.  **Token Exchange (`POST /token`):** The client sends a POST request to the token endpoint with the `code`, `client_id`, `client_secret` (if issued), and the `code_verifier`.
6.  **Verification and Issuance:** The server hashes the `code_verifier` and compares it to the stored `code_challenge`. If they match, and the code hasn't been used before, the server issues a Bearer `access_token` (valid for 1 hour) and a `refresh_token` (valid for 30 days).

### 1.3 Personal Access Tokens (PAT)

For developers, CLI tools, or simple integrations where the complexity of OAuth is not required, Remix Studio provides **Personal Access Tokens**.
- **Creation:** Users can manage these tokens in their settings. The backend provides endpoints `GET /api/oauth/tokens` to list and `POST /api/oauth/tokens` to create.
- **One-Time Display:** When a PAT is created, the raw token (starting with `pat_`) is returned once. It is never stored in plain text and cannot be retrieved again.
- **Storage:** Only the SHA-256 hash of the token is stored, along with a `tokenPrefix` (the first 12 characters) for UI identification.
- **Revocation:** Users can revoke a PAT at any time, instantly cutting off access for any script or tool using it.

### 1.4 Runner Authorization

A runner is a program on another machine, started from a command line with no browser to redirect back to. It therefore uses the **device flow** (RFC 8628) with PKCE to get a credential, and the **client credentials grant** to sign in with it. Both are only for runners: they are left out of the RFC 8414 metadata, `/register` cannot hand them out, and the scope `runner:work` opens only `/api/runner/v1`.

There is no code for the user to type. The link carries the request, as `verification_uri_complete`.

```text
Runner                              Remix Studio                     User's browser
  |                                      |                                 |
  |-- POST /authorize/device ----------->|                                 |
  |<- device_code, link, interval -------|                                 |
  |                                      |                                 |
  |   shows the link; the user opens it  |<- GET /authorize/runner --------|
  |                                      |                                 |
  |-- POST /token, device_code --------->|                                 |
  |<- authorization_pending -------------|<- POST /authorize/runner -------|
  |                                      |   action=approve, access_days   |
  |-- POST /token, device_code --------->|                                 |
  |<- access_token, client_id, secret ---|  creates the credential now     |
  |                                      |                                 |
  |-- POST /token, client_credentials -->|  every hour from then on        |
  |<- access_token ----------------------|                                 |
```

**1. Start: `POST /authorize/device`** (form encoded, no authentication, 20 requests per 10 minutes per address)

| Field | Value |
|---|---|
| `client_id` | `remix-runner`, shared by every runner until it has its own |
| `code_challenge`, `code_challenge_method` | Base64url SHA-256 of the verifier, and `S256`. Both are required |
| `runner_name`, `runner_version` | Shown on the page and in the runner list |
| `installation_id` | Tells one machine from another. The prefix `temporary-` marks one that is gone after its session, such as on Colab |
| `platform`, `device`, `memory_gb` | Shown on the page so the user can recognise the machine |

The answer has `device_code`, `verification_uri_complete`, `expires_in` (1800) and `interval` (3).

**2. Consent: `/authorize/runner`.** `GET` needs a session, or redirects to `/login?next=…`. It only shows the request and changes nothing. `POST` takes `request`, `action` and `access_days` (7, 30, 90, 365 or `never`; anything else counts as 30). Only `action=approve` authorizes. The page cannot be framed or cached.

**3. Collect: `POST /token`** with `grant_type=urn:ietf:params:oauth:grant-type:device_code`, `client_id=remix-runner`, `device_code` and `code_verifier`.

| Answer | Meaning |
|---|---|
| `authorization_pending` | Nobody has answered. Ask again after `interval` seconds |
| `access_denied` | The user declined, or the runner cannot be added; the description says why |
| `expired_token` | The request is over 30 minutes old, unknown, or already used. Start again |
| `invalid_grant` | The verifier does not match. The request stays valid |
| `200` | `access_token`, `client_id`, `client_secret`, `client_secret_expires_at` (seconds since 1970, 0 for never) and `runner_name` |

**4. Sign in: `POST /token`** with `grant_type=client_credentials` and the runner's own `client_id` and `client_secret`. The token lasts an hour. There is no refresh token, because the runner can always ask again. A credential whose access has ended gets `401 invalid_client` with the reason; a wrong secret gets one general answer.

Rules to keep when changing this:

- **The link must not be enough.** The device code and verifier never appear in it, on the page or in logs.
- **The credential is created in step 3, not in step 2.** A runner that gave up then leaves nothing behind, and no secret has to be stored in readable form. The request is deleted before the credential is made, so two requests at once cannot both get one.
- **There is no code to compare**, so the page has to show the machine and warn against authorizing one the user did not start.
- **An access token never outlasts the credential** (`OAuthClient.clientSecretExpiresAt`).
- **The same `installation_id` renews the same runner.** A `temporary-` one takes over the user's temporary runner that is offline, never one that is online.

The code is in `server/runners/authorizations.ts` and `server/runners/credentials.ts`, the page in `server/routes/authorize-page.ts`, and the tests in `tests/integration/runners.test.ts`. The user guide is `docs-site/integrations/remix-runner.md`.

---

## 2. Model Context Protocol (MCP) Integration

The MCP server acts as the gateway between AI models (like Claude, GPT-4, or other MCP-compatible agents) and the Remix Studio backend.

### 2.1 Implementation Details

The MCP server is implemented in `server/mcp/mcp-server.ts` using the official `@modelcontextprotocol/sdk`.

- **Transport:** The server utilizes the `WebStandardStreamableHTTPServerTransport`. This transport is designed for modern web environments and works seamlessly with Hono's request/response handling. Unlike legacy SSE, this transport handles bi-directional communication more efficiently over standard HTTP.
- **Initialization:** When a request hits `/mcp`, the `createMcpRouter` middleware first authenticates the request. If authorized, it instantiates a new `McpServer` instance, passing in the `userId` so that all subsequent tool calls are scoped to that specific user.
- **Authentication Middleware:** The `resolveBearer` function is the gatekeeper. It extracts the Bearer token from the `Authorization` header and performs a two-step check:
    1.  It searches the `OAuthAccessToken` table for a matching hash.
    2.  If not found, it searches the `PersonalAccessToken` table.
    It verifies that the token is not revoked and has not expired. For Personal Access Tokens, it also updates the `lastUsedAt` timestamp for audit purposes.

### 2.2 Security Middleware

Every MCP request is passed through a Hono middleware that:
1.  Extracts the `Authorization` header.
2.  Resolves the `userId` using `resolveBearer`.
3.  If resolution fails, it returns a `401 Unauthorized` response with a `WWW-Authenticate` header. This header includes `resource_metadata`, pointing the client back to the OAuth discovery endpoints. This follows the RFC 9728 pattern, allowing smart clients to automatically trigger an OAuth flow when they receive a 401.

---

## 3. Comprehensive Tool Specification

Remix Studio currently exposes several high-level tools to MCP clients. Each tool is strictly typed using Zod schemas, which also serves as documentation for the LLM.

### 3.1 `list_libraries`
- **Description:** Lists all text-based libraries owned by the authenticated user.
- **Inputs:** `page` (optional number), `limit` (optional number).
- **Example Output:**
  ```json
  {
    "libraries": [
      { "id": "lib-123", "name": "Video Scripts", "type": "text", "itemCount": 15 },
      { "id": "lib-456", "name": "Social Media Prompts", "type": "text", "itemCount": 8 }
    ],
    "total": 2,
    "page": 1,
    "pages": 1
  }
  ```
- **Use Case:** Allows an AI to understand where a user stores their prompts and scripts.

### 3.2 `create_library`
- **Description:** Creates a new text library.
- **Inputs:** `name` (required string).
- **Functionality:** This is useful for organizing newly generated content into specific categories.

### 3.3 `create_prompt`
- **Description:** Adds a text prompt (item) to a specific library.
- **Inputs:** `library_id` (string), `content` (string), `title` (optional string), `tags` (optional array).
- **Use Case:** An AI agent can use this to "save" its best generations for the user to use later in the Remix Studio UI.

### 3.4 `search_library_items`
- **Description:** Performs a cross-library search for text prompts.
- **Inputs:** `query` (string), `library_id` (optional), `tags` (optional array).
- **Use Case:** If a user asks "find my script about space travel", the AI can use this tool to retrieve the exact text from the database.

### 3.5 `get_storage_usage`
- **Description:** Provides a detailed breakdown of the user's storage consumption.
- **Returns:** Total size, limit, and breakdown for Projects, Libraries, Archives, and Trash.
- **Use Case:** Allows the AI to help the user manage their quotas or explain why a new upload might fail.

### 3.6 `list_albums`
- **Description:** Lists project albums with their respective sizes and item counts.
- **Use Case:** Gives the AI visibility into the user's media projects, allowing it to reference them in conversation.

### 3.7 `get_album_items`
- **Description:** Browses the generated items inside one project's album, paginated and optionally filtered by aspect ratio.
- **Inputs:** `project_id` (string), `sort` (`newest`/`oldest`), `aspect_ratios` (optional array), `page`, `limit`.
- **Returns:** Per item: `id`, `jobId`, truncated `prompt`, `storageKey`, `thumbnailKey`, `optimizedKey`, `format`, `aspectRatio`, `size`, `createdAt`.
- **Use Case:** Lets the AI reference a specific generated image before signing a URL for it.

### 3.8 `get_file_urls`
- **Description:** Mints temporary presigned HTTPS URLs for internal storage keys so files can actually be fetched, viewed, or downloaded.
- **Inputs:** `keys` (array of internal storage keys, max 50), `expires_in` (seconds, 60–86400, default 3600), `download` (boolean — when true the URL carries `Content-Disposition: attachment`).
- **Returns:** `urls` (`key`, `url`, `filename`), `denied` (`key`, `reason`), plus `expiresIn` / `expiresAt`.
- **Authorization:** Each key is re-checked against the caller's own `LibraryItem`, `AlbumItem`, `Job`, and `PostMedia` rows. Keys that no record of the authenticated user references are refused, as are values that are already absolute URLs (`http(s)://`, `data:`).
- **Note:** When the deployment sets `S3_PUBLIC_CUSTOM_DOMAIN`, the storage layer returns a direct public URL instead of a SigV4-signed one.
- **Use Case:** "Show me / download the last image from that campaign post" — the AI resolves keys via `get_album_items` / `get_library_items` / `get_post`, then signs them here.

---

## 4. Database Schema Details

The persistence layer for these features is managed via Prisma. The `prisma/schema.prisma` file defines several critical models that work together to maintain security and state.

### 4.1 `OAuthClient`
This model stores the metadata for applications that connect to Remix Studio.
- `clientId`: A unique, public identifier for the client.
- `clientSecretHash`: A SHA-256 hash of the client's secret.
- `redirectUris`: A JSON array of allowed callback URLs.
- `grantTypes`: Allowed grant types (e.g., `authorization_code`).
- `responseTypes`: Allowed response types (e.g., `code`).
- `tokenEndpointAuthMethod`: How the client authenticates (e.g., `client_secret_basic`).
- `clientSecretExpiresAt`: When a runner's access ends. Null means never.

### 4.2 `OAuthAuthorizationCode`
Stores the temporary codes used during the authorization flow.
- `code`: The actual code string.
- `clientId`: References the `OAuthClient`.
- `userId`: References the `User` who granted access.
- `codeChallenge`: The PKCE challenge string.
- `codeChallengeMethod`: Usually `S256`.
- `expiresAt`: Codes expire after 10 minutes.
- `used`: A boolean flag to prevent replay attacks.

### 4.3 `OAuthAccessToken`
The long-term storage for access and refresh tokens.
- `token`: SHA-256 hash of the access token.
- `refreshToken`: SHA-256 hash of the refresh token.
- `expiresAt`: When the access token dies (typically 1 hour).
- `refreshExpiresAt`: When the refresh token dies (typically 30 days).
- `revoked`: Whether the user or system has invalidated this token pair.

### 4.4 `PersonalAccessToken`
A simpler model for manual token management.
- `tokenHash`: SHA-256 hash of the `pat_...` string.
- `tokenPrefix`: The first 12 characters for user reference.
- `lastUsedAt`: A timestamp updated every time the token is used for an MCP call.

### 4.5 `RunnerAuthorization`
One request to authorize a runner. Rows are deleted when the runner collects its credential, or cleaned up after they expire.
- `requestId`: The ID in the link.
- `deviceCodeHash`: SHA-256 hash of the device code only the runner has.
- `codeChallenge`: The PKCE challenge (`S256`).
- `status`: `pending`, `approved` or `denied`.
- `accessDays`: The access period the user chose. Null means no end.
- `name`, `version`, `hardware`, `installationId`: What the machine said about itself.
- `userId`: Who answered.
- `expiresAt`: 30 minutes after the start.

---

## 5. Security Considerations and Best Practices

### 5.1 Token Hashing
Remix Studio never stores raw tokens (Access, Refresh, or Personal). Instead, it uses `crypto.createHash('sha256')`. This ensures that even if the database is leaked, the tokens cannot be used by an attacker without brute-forcing the 256-bit space, which is computationally infeasible.

### 5.2 Dynamic Client Registration Policy
The `/register` endpoint enforces a strict policy:
- Redirect URIs must be `localhost` (for developers) or `https` (for production).
- Insecure `http` on public domains is prohibited.
- Scope is strictly limited to `mcp:tools` by default.

### 5.3 PKCE Behavior
The implementation in `handleAuthorizationCodeGrant` checks for the presence of `code_verifier` if a `code_challenge` was recorded during the authorization phase. This protects PKCE-enabled clients against authorization code injection attacks. At present, PKCE is supported and recommended, but not universally enforced for every authorization request. Runner authorization always requires it.

### 5.4 Bearer Token Rotation
When a refresh token is used, the old access token and the old refresh token record are marked as `revoked`. A new pair is issued. This "Refresh Token Rotation" is a critical security feature that helps detect and mitigate token theft. If an attacker and a legitimate user both try to use the same refresh token, one of them will fail, and the system can flag the breach.

---

## 6. How to Extend the MCP Implementation

Adding a new tool to Remix Studio is straightforward:

1.  **Define the Tool:** In `server/mcp/mcp-server.ts`, use the `server.tool` method.
2.  **Define the Schema:** Use Zod to define the input parameters. Provide clear descriptions for the AI.
3.  **Implement the Logic:** Use the `repository` or `prisma` instances to perform database operations. Ensure all operations are scoped to the `userId` provided in the closure.
4.  **Register the Tool:** Since the server is instantiated per request, the new tool will be immediately available to all authenticated clients.

Example:
```typescript
server.tool(
  'delete_library',
  'Delete a text library by ID.',
  { id: z.string().describe('The ID of the library to delete') },
  async ({ id }) => {
    await repository.deleteLibrary(userId, id);
    return { content: [{ type: 'text', text: 'Library deleted' }] };
  }
);
```

---

## 7. Troubleshooting and Common Issues

### 7.1 "Unauthorized" Errors
If an MCP client receives a 401 error:
1.  **Check Token Expiration:** Access tokens expire after 1 hour. Use the refresh token to get a new one.
2.  **Check Token Prefix:** If using a Personal Access Token, ensure the full string (including `pat_`) is sent in the `Authorization: Bearer <token>` header.
3.  **Audit Logs:** Check the `PersonalAccessToken.lastUsedAt` field in the database to see if the server even registered the attempt.

### 7.2 "Invalid Redirect URI"
During registration or authorization:
1.  Ensure the URI is exactly as registered.
2.  Check that the URI uses `https` unless the host is `localhost`.
3.  Ensure the URI doesn't contain fragment identifiers (`#`).

### 7.3 "PKCE Verification Failed"
1.  Ensure the client uses the same hashing algorithm (S256) for both the challenge and the verifier.
2.  Check that the `code_verifier` is sent as `code_verifier` (with an underscore) in the token request.

---

## 8. Integration Guide for Third-Party Clients

If you are building a tool that needs to connect to Remix Studio's MCP:

1.  **Discovery:** Fetch `/.well-known/oauth-authorization-server` to find the endpoints.
2.  **Registration:** Call `POST /register` to get your `client_id`.
3.  **Authorization:** Direct the user to `/authorize` with a PKCE challenge.
4.  **Token Exchange:** Exchange the code for an `access_token`.
5.  **MCP Connection:** Open a connection to `/mcp` using the Bearer token in the `Authorization` header. Use an SSE-capable client that supports the Model Context Protocol JSON-RPC standard.

---

## 9. Conclusion

By combining the Model Context Protocol with a standards-compliant OAuth authorization server, Remix Studio provides a secure and powerful interface for AI-driven workflows. The implementation ensures that user data is protected through modern cryptography (SHA-256 hashing) and strong protocol controls such as PKCE support, refresh-token rotation, and HTTPS redirect validation, while the MCP tools offer a rich set of capabilities for LLMs to assist users in managing their creative assets.

The architecture is designed to be future-proof, allowing for the addition of more tools and resources as the platform evolves. Whether through the fully automated OAuth flow or via Personal Access Tokens, Remix Studio is ready for the next generation of AI-integrated software.
