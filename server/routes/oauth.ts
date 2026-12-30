import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { PrismaClient } from '@prisma/client';
import crypto from 'crypto';
import { authMiddleware, getSessionUser, type JwtPayload } from '../auth/auth';
import { verifyCodeChallenge } from '../auth/pkce';
import { renderAuthorizePage, renderRunnerAnswerPage, renderRunnerAuthorizePage } from './authorize-page';
import { DEFAULT_SCOPE, formatScopes, OPEN_API_SCOPES, parseScopeParam, SCOPES, scopesFromStored, sortScopes, type PublicScope, type Scope } from '../auth/scopes';
import { clientAddress } from '../media-share/net-utils';
import { ACCESS_DAYS, DEFAULT_ACCESS_DAYS, type RunnerAuthorizations } from '../runners/authorizations';
import { handleClientCredentialsGrant, handleDeviceCodeGrant } from '../runners/credentials';
import { authorizationRequestSchema } from '../runners/protocol';
import { checkRateLimit } from '../utils/rate-limiter';

type Variables = { user: JwtPayload };

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function base64UrlEncode(buffer: Buffer): string {
  return buffer.toString('base64url');
}

function generateSecureToken(bytes = 32): string {
  return base64UrlEncode(crypto.randomBytes(bytes));
}

/** Registered without a secret (token_endpoint_auth_method "none"): PKCE is all that proves it started the flow. */
function isPublicClient(client: { clientSecretHash: string | null }): boolean {
  return !client.clientSecretHash;
}

/**
 * Why an authorization request fails the PKCE rules, or null when it passes.
 * Only S256 is accepted, and a missing method is read as S256. Public clients
 * must send a challenge; clients with a secret may leave PKCE out, since some
 * of those registered by hand cannot do it.
 */
function pkceProblem(
  client: { clientSecretHash: string | null },
  codeChallenge: string | undefined,
  codeChallengeMethod: string,
): string | null {
  if (codeChallengeMethod !== 'S256') return 'Only the S256 code_challenge_method is supported';
  if (!codeChallenge && isPublicClient(client)) return 'code_challenge is required for clients without a client secret';
  return null;
}

/** An error sent back to the client's (already validated) redirect URI, per RFC 6749 §4.1.2.1. */
function authorizationErrorUrl(redirectUri: string, error: string, description: string, state?: string): string {
  const url = new URL(redirectUri);
  url.searchParams.set('error', error);
  url.searchParams.set('error_description', description);
  if (state) url.searchParams.set('state', state);
  return url.toString();
}

function getBaseUrl(req: Request): string {
  const forwardedProto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim();
  const forwardedHost = req.headers.get('x-forwarded-host')?.split(',')[0]?.trim();
  if (forwardedProto && forwardedHost) {
    return `${forwardedProto.toLowerCase()}://${forwardedHost}`;
  }
  const url = new URL(req.url);
  return url.origin;
}

function getProtectedResourceMetadataUrl(req: Request): string {
  return `${getBaseUrl(req)}/.well-known/oauth-protected-resource`;
}

/** An authorization is started before anyone signed in, so only the address limits it. */
const MAX_RUNNER_AUTHORIZATIONS = { bucket: 'runner-authorization', maxAttempts: 20, windowMs: 10 * 60 * 1000 };

function buildLoginRedirect(req: Request, next = new URL(req.url).pathname + new URL(req.url).search): URL {
  const loginUrl = new URL('/login', getBaseUrl(req));
  loginUrl.searchParams.set('next', next);
  return loginUrl;
}

export function createOAuthRouter(prisma: PrismaClient, runnerAuthorizations: RunnerAuthorizations) {
  const router = new Hono<{ Variables: Variables }>();

  // CORS for OAuth discovery, registration, and token endpoints.
  // Required by the MCP spec for browser-based OAuth flows (e.g. MCP Inspector direct mode).
  // These endpoints are safe to expose: discovery is public metadata, /token requires
  // a valid authorization code + PKCE verifier, /register is public by design (RFC 7591).
  const oauthCors = cors({
    origin: '*',
    allowHeaders: ['Authorization', 'Content-Type', 'Accept', 'MCP-Protocol-Version'],
    allowMethods: ['GET', 'POST', 'OPTIONS'],
  });
  router.use('/.well-known/*', oauthCors);
  router.use('/register', oauthCors);
  router.use('/token', oauthCors);

  // ============================================================
  // RFC 8414 — OAuth 2.0 Authorization Server Metadata
  // ============================================================
  router.get('/.well-known/oauth-authorization-server', (c) => {
    const baseUrl = getBaseUrl(c.req.raw);
    return c.json({
      issuer: baseUrl,
      authorization_endpoint: `${baseUrl}/authorize`,
      token_endpoint: `${baseUrl}/token`,
      registration_endpoint: `${baseUrl}/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token', 'client_credentials'],
      token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'none'],
      code_challenge_methods_supported: ['S256'],
      scopes_supported: SCOPES,
    });
  });

  // RFC 9728 — OAuth 2.0 Protected Resource Metadata. The bare path and its
  // /mcp form both describe the MCP server; /api/open has its own document.
  const mcpResourceMetadata = (c: { req: { raw: Request } }) => {
    const baseUrl = getBaseUrl(c.req.raw);
    return {
      resource: `${baseUrl}/mcp`,
      authorization_servers: [baseUrl],
      bearer_methods_supported: ['header'],
      scopes_supported: ['mcp:tools'],
    };
  };
  router.get('/.well-known/oauth-protected-resource', (c) => c.json(mcpResourceMetadata(c)));
  router.get('/.well-known/oauth-protected-resource/mcp', (c) => c.json(mcpResourceMetadata(c)));
  router.get('/.well-known/oauth-protected-resource/api/open', (c) => {
    const baseUrl = getBaseUrl(c.req.raw);
    return c.json({
      resource: `${baseUrl}/api/open`,
      authorization_servers: [baseUrl],
      bearer_methods_supported: ['header'],
      scopes_supported: OPEN_API_SCOPES,
    });
  });

  // ============================================================
  // RFC 7591 — Dynamic Client Registration
  // ============================================================
  router.post('/register', async (c) => {
    try {
      const createdByUserId = (await getSessionUser(c))?.userId ?? null;

      const body = await c.req.json();
      const redirectUris = body.redirect_uris;
      if (!Array.isArray(redirectUris) || redirectUris.length === 0) {
        return c.json({ error: 'invalid_client_metadata', error_description: 'redirect_uris is required' }, 400);
      }

      // Validate redirect URIs: must be localhost or HTTPS
      for (const uri of redirectUris) {
        try {
          const parsed = new URL(uri);
          const isLocalhost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1';
          if (!isLocalhost && parsed.protocol !== 'https:') {
            return c.json({ error: 'invalid_client_metadata', error_description: 'Redirect URIs must be localhost or HTTPS' }, 400);
          }
        } catch {
          return c.json({ error: 'invalid_client_metadata', error_description: `Invalid redirect URI: ${uri}` }, 400);
        }
      }

      const clientId = generateSecureToken(16);
      const grantTypes = body.grant_types ?? ['authorization_code'];
      if (Array.isArray(grantTypes) && grantTypes.includes('client_credentials')) {
        return c.json({ error: 'invalid_client_metadata', error_description: 'client_credentials is only for Remix Runners, which are added in Connected apps' }, 400);
      }
      const responseTypes = body.response_types ?? ['code'];
      const tokenEndpointAuthMethod = body.token_endpoint_auth_method ?? 'client_secret_basic';
      const clientName = body.client_name ?? null;
      // The registered scope is what the client says it will ask for. What a
      // token gets is decided at /authorize, where the user sees every scope.
      let scope: string = DEFAULT_SCOPE;
      if (body.scope !== undefined && body.scope !== null) {
        const parsed = typeof body.scope === 'string' ? parseScopeParam(body.scope) : null;
        if (!parsed || parsed.ok === false) {
          return c.json({
            error: 'invalid_client_metadata',
            error_description: parsed && parsed.ok === false ? `Unknown scope: ${parsed.unknown.join(', ')}` : 'scope must be a space-separated string',
          }, 400);
        }
        scope = formatScopes(parsed.scopes);
      }
      const clientSecret = tokenEndpointAuthMethod === 'none' ? null : generateSecureToken(32);
      const clientSecretHash = clientSecret ? sha256(clientSecret) : null;

      await prisma.oAuthClient.create({
        data: {
          clientId,
          createdByUserId,
          clientSecretHash,
          clientName,
          redirectUris,
          grantTypes,
          responseTypes,
          tokenEndpointAuthMethod,
          scope,
        },
      });

      const now = Math.floor(Date.now() / 1000);
      return c.json({
        client_id: clientId,
        client_id_issued_at: now,
        ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : { client_secret_expires_at: 0 }),
        client_name: clientName,
        redirect_uris: redirectUris,
        grant_types: grantTypes,
        response_types: responseTypes,
        token_endpoint_auth_method: tokenEndpointAuthMethod,
        scope,
      }, 201);
    } catch (e) {
      console.error('[POST /register]', e);
      return c.json({ error: 'server_error', error_description: 'Failed to register client' }, 500);
    }
  });

  // ============================================================
  // Authorization Endpoint — GET /authorize
  // Shows login form or consent page
  // ============================================================
  router.get('/authorize', async (c) => {
    const clientId = c.req.query('client_id');
    const redirectUri = c.req.query('redirect_uri');
    const responseType = c.req.query('response_type');
    const state = c.req.query('state');
    const scope = c.req.query('scope');
    const codeChallenge = c.req.query('code_challenge');
    const codeChallengeMethod = c.req.query('code_challenge_method') || 'S256';

    if (!clientId || !redirectUri || responseType !== 'code') {
      return c.json({ error: 'invalid_request', error_description: 'Missing required parameters' }, 400);
    }

    // Verify client
    const client = await prisma.oAuthClient.findUnique({ where: { clientId, runner: null } });
    if (!client) {
      return c.json({ error: 'invalid_client', error_description: 'Unknown client_id' }, 400);
    }

    // Verify redirect URI
    const allowedUris = client.redirectUris as string[];
    if (!allowedUris.includes(redirectUri)) {
      return c.json({ error: 'invalid_request', error_description: 'Redirect URI not registered' }, 400);
    }

    const pkceError = pkceProblem(client, codeChallenge, codeChallengeMethod);
    if (pkceError) {
      return c.redirect(authorizationErrorUrl(redirectUri, 'invalid_request', pkceError, state));
    }

    const requestedScopes = parseScopeParam(scope);
    if (requestedScopes.ok === false) {
      return c.redirect(authorizationErrorUrl(redirectUri, 'invalid_scope', `Unknown scope: ${requestedScopes.unknown.join(', ')}`, state));
    }

    // Check if user is already logged in via session cookie
    const loggedInUser = await getSessionUser(c);
    if (!loggedInUser) return c.redirect(buildLoginRedirect(c.req.raw).toString());

    // Render the consent page
    const html = renderAuthorizePage({
      clientName: client.clientName || clientId,
      scopes: requestedScopes.scopes,
      clientId,
      redirectUri,
      state: state || '',
      codeChallenge: codeChallenge || '',
      codeChallengeMethod,
      loggedInEmail: loggedInUser.email || null,
    });

    return c.html(html);
  });

  // ============================================================
  // Authorization Endpoint — POST /authorize
  // Handles user login + consent approval
  // ============================================================
  router.post('/authorize', async (c) => {
    const body = await c.req.parseBody();
    const clientId = body.client_id as string;
    const redirectUri = body.redirect_uri as string;
    const state = body.state as string;
    const codeChallenge = body.code_challenge as string;
    const codeChallengeMethod = (body.code_challenge_method as string) || 'S256';
    const scopeField = typeof body.scope === 'string' ? body.scope : '';
    const action = body.action as string;

    if (!clientId || !redirectUri) {
      return c.json({ error: 'invalid_request' }, 400);
    }

    // Verify client
    const client = await prisma.oAuthClient.findUnique({ where: { clientId, runner: null } });
    if (!client) {
      return c.json({ error: 'invalid_client' }, 400);
    }

    // The form's hidden fields can be edited, so check them again before
    // redirecting anywhere, the deny answer included.
    if (!(client.redirectUris as string[]).includes(redirectUri)) {
      return c.json({ error: 'invalid_request', error_description: 'Redirect URI not registered' }, 400);
    }

    if (action === 'deny') {
      const url = new URL(redirectUri);
      url.searchParams.set('error', 'access_denied');
      if (state) url.searchParams.set('state', state);
      return c.redirect(url.toString());
    }

    const pkceError = pkceProblem(client, codeChallenge, codeChallengeMethod);
    if (pkceError) {
      return c.redirect(authorizationErrorUrl(redirectUri, 'invalid_request', pkceError, state));
    }

    // The scope the consent page showed travels in a hidden field; check it
    // again, since the form can be edited.
    const grantedScopes = parseScopeParam(scopeField);
    if (grantedScopes.ok === false) {
      return c.redirect(authorizationErrorUrl(redirectUri, 'invalid_scope', `Unknown scope: ${grantedScopes.unknown.join(', ')}`, state));
    }

    const userId = (await getSessionUser(c))?.userId;
    if (!userId) return c.redirect(buildLoginRedirect(c.req.raw).toString());

    // Generate authorization code
    const code = generateSecureToken(32);
    await prisma.oAuthAuthorizationCode.create({
      data: {
        code,
        clientId,
        userId,
        redirectUri,
        scope: formatScopes(grantedScopes.scopes),
        codeChallenge: codeChallenge || null,
        codeChallengeMethod: codeChallenge ? codeChallengeMethod : null,
        expiresAt: new Date(Date.now() + 10 * 60 * 1000), // 10 minutes
      },
    });

    const url = new URL(redirectUri);
    url.searchParams.set('code', code);
    if (state) url.searchParams.set('state', state);
    return c.redirect(url.toString());
  });

  // ============================================================
  // Remix Runner — RFC 8628 device flow, with PKCE
  // The runner starts it from its command line and shows the link; the user
  // authorizes it on the page; the runner collects its credential at /token.
  // Not in the metadata above, because no other client may use it.
  // ============================================================
  router.post('/authorize/device', async (c) => {
    c.header('Cache-Control', 'no-store');
    const request = authorizationRequestSchema.safeParse(await c.req.parseBody());
    if (!request.success) {
      const [issue] = request.error.issues;
      return c.json({ error: 'invalid_request', error_description: `${issue.path.join('.')}: ${issue.message}` }, 400);
    }
    if (!checkRateLimit({ ...MAX_RUNNER_AUTHORIZATIONS, keyParts: [clientAddress(c)] })) {
      return c.json({ error: 'slow_down', error_description: 'Too many requests. Try again later.' }, 429);
    }
    const { deviceCode, requestId, expiresIn, interval } = await runnerAuthorizations.start(request.data);
    return c.json({
      device_code: deviceCode,
      verification_uri_complete: `${getBaseUrl(c.req.raw)}/authorize/runner?request=${requestId}`,
      expires_in: expiresIn,
      interval,
    });
  });

  router.use('/authorize/runner', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    c.header('X-Frame-Options', 'DENY');
    await next();
  });

  router.get('/authorize/runner', async (c) => {
    const user = await getSessionUser(c);
    if (!user) return c.redirect(buildLoginRedirect(c.req.raw).toString());
    const requestId = c.req.query('request') ?? '';
    const runner = await runnerAuthorizations.waiting(user.userId, requestId);
    if (!runner) return c.html(renderRunnerAnswerPage('expired'), 404);
    return c.html(renderRunnerAuthorizePage({ runner, requestId, loggedInEmail: user.email || null }));
  });

  router.post('/authorize/runner', async (c) => {
    const body = await c.req.parseBody();
    const requestId = typeof body.request === 'string' ? body.request : '';
    const user = await getSessionUser(c);
    if (!user) return c.redirect(buildLoginRedirect(c.req.raw, `/authorize/runner?request=${encodeURIComponent(requestId)}`).toString());
    const runner = await runnerAuthorizations.waiting(user.userId, requestId);
    if (!runner) return c.html(renderRunnerAnswerPage('expired'), 404);
    // Only the button's own value authorizes; anything else declines.
    const approved = body.action === 'approve';
    if (approved && runner.problem) return c.html(renderRunnerAuthorizePage({ runner, requestId, loggedInEmail: user.email || null }), 409);
    const days = Number(body.access_days);
    const accessDays = body.access_days === 'never' ? null : ACCESS_DAYS.includes(days) ? days : DEFAULT_ACCESS_DAYS;
    const answered = await runnerAuthorizations.answer(user.userId, requestId, approved ? { status: 'approved', accessDays } : { status: 'denied' });
    if (!answered) return c.html(renderRunnerAnswerPage('expired'), 404);
    return c.html(renderRunnerAnswerPage(approved ? 'approved' : 'denied', runner.existing?.name ?? runner.name));
  });

  // ============================================================
  // Token Endpoint — POST /token
  // Exchanges authorization code for access token, or refreshes
  // ============================================================
  router.post('/token', async (c) => {
    const contentType = c.req.header('content-type') || '';
    let params: Record<string, string> = {};

    if (contentType.includes('application/x-www-form-urlencoded')) {
      const body = await c.req.parseBody();
      for (const [k, v] of Object.entries(body)) {
        if (typeof v === 'string') params[k] = v;
      }
    } else if (contentType.includes('application/json')) {
      params = await c.req.json();
    } else {
      const body = await c.req.parseBody();
      for (const [k, v] of Object.entries(body)) {
        if (typeof v === 'string') params[k] = v;
      }
    }

    // Extract client credentials from Authorization header or body
    let clientId = params.client_id;
    let clientSecret = params.client_secret;

    const authHeader = c.req.header('authorization');
    if (authHeader?.startsWith('Basic ')) {
      const decoded = Buffer.from(authHeader.slice(6), 'base64').toString('utf-8');
      const [id, secret] = decoded.split(':');
      clientId = decodeURIComponent(id);
      clientSecret = decodeURIComponent(secret);
    }

    const grantType = params.grant_type;

    if (grantType === 'authorization_code') {
      return handleAuthorizationCodeGrant(c, prisma, clientId, clientSecret, params);
    } else if (grantType === 'refresh_token') {
      return handleRefreshTokenGrant(c, prisma, clientId, clientSecret, params);
    } else if (grantType === 'client_credentials') {
      return handleClientCredentialsGrant(c, prisma, clientId, clientSecret);
    } else if (grantType === 'urn:ietf:params:oauth:grant-type:device_code') {
      return handleDeviceCodeGrant(c, prisma, runnerAuthorizations, clientId, params);
    } else {
      return c.json({ error: 'unsupported_grant_type' }, 400);
    }
  });

  // ============================================================
  // OAuth Client Management API (for logged-in users)
  // ============================================================

  router.get('/api/oauth/clients', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;

      const clients = await prisma.oAuthClient.findMany({
        where: {
          // Runner credentials are managed in Connected apps.
          runner: null,
          OR: [
            { createdByUserId: user.userId },
            {
              accessTokens: {
                some: { userId: user.userId, revoked: false, expiresAt: { gt: new Date() } },
              },
            },
          ],
        },
        select: {
          id: true,
          clientId: true,
          createdByUserId: true,
          clientName: true,
          redirectUris: true,
          scope: true,
          createdAt: true,
          _count: {
            select: {
              accessTokens: {
                where: { userId: user.userId, revoked: false, expiresAt: { gt: new Date() } },
              },
            },
          },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      });

      // What the user's live tokens for each client allow, and when one was last used.
      const liveTokens = await prisma.oAuthAccessToken.findMany({
        where: { userId: user.userId, revoked: false, expiresAt: { gt: new Date() }, clientId: { in: clients.map((client) => client.clientId) } },
        select: { clientId: true, scope: true, lastUsedAt: true },
      });
      const grants = new Map<string, { scopes: Set<Scope>; lastUsedAt: number | null }>();
      for (const token of liveTokens) {
        const grant = grants.get(token.clientId) ?? { scopes: new Set<Scope>(), lastUsedAt: null };
        for (const scope of scopesFromStored(token.scope)) grant.scopes.add(scope);
        if (token.lastUsedAt) grant.lastUsedAt = Math.max(grant.lastUsedAt ?? 0, token.lastUsedAt.getTime());
        grants.set(token.clientId, grant);
      }

      return c.json(clients.map((client) => {
        const grant = grants.get(client.clientId);
        return {
          id: client.id,
          clientId: client.clientId,
          clientName: client.clientName,
          redirectUris: client.redirectUris,
          scope: client.scope,
          grantedScopes: grant ? sortScopes(grant.scopes) : [],
          lastUsedAt: grant?.lastUsedAt ?? null,
          activeTokens: client._count.accessTokens,
          createdAt: client.createdAt.getTime(),
          isOwned: client.createdByUserId === user.userId,
        };
      }));
    } catch (e) {
      console.error('[GET /api/oauth/clients]', e);
      return c.json({ error: 'Failed to list OAuth clients' }, 500);
    }
  });

  router.patch('/api/oauth/clients/:clientId', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const clientId = c.req.param('clientId');
      const body = await c.req.json();
      const redirectUris = body.redirect_uris;

      if (!Array.isArray(redirectUris) || redirectUris.length === 0) {
        return c.json({ error: 'invalid_client_metadata', error_description: 'redirect_uris is required' }, 400);
      }

      for (const uri of redirectUris) {
        try {
          const parsed = new URL(uri);
          const isLocalhost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1';
          if (!isLocalhost && parsed.protocol !== 'https:') {
            return c.json({ error: 'invalid_client_metadata', error_description: 'Redirect URIs must be localhost or HTTPS' }, 400);
          }
        } catch {
          return c.json({ error: 'invalid_client_metadata', error_description: `Invalid redirect URI: ${uri}` }, 400);
        }
      }

      const client = await prisma.oAuthClient.findUnique({
        where: { clientId, runner: null },
        select: { id: true, createdByUserId: true },
      });

      if (!client) {
        return c.json({ error: 'invalid_client', error_description: 'Unknown client_id' }, 404);
      }

      if (client.createdByUserId !== user.userId) {
        return c.json({ error: 'forbidden', error_description: 'You do not own this client' }, 403);
      }

      const updated = await prisma.oAuthClient.update({
        where: { clientId },
        data: { redirectUris },
        select: {
          id: true,
          clientId: true,
          clientName: true,
          redirectUris: true,
          scope: true,
          createdAt: true,
          _count: {
            select: {
              accessTokens: {
                where: { userId: user.userId, revoked: false, expiresAt: { gt: new Date() } },
              },
            },
          },
        },
      });

      return c.json({
        id: updated.id,
        clientId: updated.clientId,
        clientName: updated.clientName,
        redirectUris: updated.redirectUris,
        scope: updated.scope,
        activeTokens: updated._count.accessTokens,
        createdAt: updated.createdAt.getTime(),
        isOwned: true,
      });
    } catch (e) {
      console.error('[PATCH /api/oauth/clients/:clientId]', e);
      return c.json({ error: 'Failed to update OAuth client' }, 500);
    }
  });

  router.delete('/api/oauth/clients/:clientId/revoke', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const clientId = c.req.param('clientId');

      // Revoke all tokens for this user+client
      const result = await prisma.oAuthAccessToken.updateMany({
        where: { clientId, userId: user.userId, revoked: false },
        data: { revoked: true },
      });

      return c.json({ success: true, revokedCount: result.count });
    } catch (e) {
      console.error('[DELETE /api/oauth/clients/:clientId/revoke]', e);
      return c.json({ error: 'Failed to revoke client access' }, 500);
    }
  });

  // ============================================================
  // Personal Access Tokens (for MCP clients without OAuth)
  // ============================================================

  router.get('/api/oauth/tokens', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const tokens = await prisma.personalAccessToken.findMany({
        where: { userId: user.userId, revoked: false },
        select: {
          id: true,
          name: true,
          tokenPrefix: true,
          scope: true,
          lastUsedAt: true,
          expiresAt: true,
          createdAt: true,
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      });

      return c.json(tokens.map((t) => ({
        ...t,
        scopes: sortScopes(scopesFromStored(t.scope)),
        lastUsedAt: t.lastUsedAt?.getTime() ?? null,
        expiresAt: t.expiresAt?.getTime() ?? null,
        createdAt: t.createdAt.getTime(),
        expired: t.expiresAt ? t.expiresAt < new Date() : false,
      })));
    } catch (e) {
      console.error('[GET /api/oauth/tokens]', e);
      return c.json({ error: 'Failed to list tokens' }, 500);
    }
  });

  router.post('/api/oauth/tokens', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const body = await c.req.json();
      const name = typeof body?.name === 'string' ? body.name.trim() : '';
      const expiresInDays = typeof body?.expiresInDays === 'number' && body.expiresInDays !== 0 ? body.expiresInDays : null;

      if (!name || name.length > 128) {
        return c.json({ error: 'Name is required (max 128 characters)' }, 400);
      }

      // Without a scope list the token is for MCP, as every token was before scopes.
      let scopes: PublicScope[] = [DEFAULT_SCOPE];
      if (body?.scopes !== undefined) {
        if (!Array.isArray(body.scopes) || body.scopes.length === 0 || body.scopes.some((scope: unknown) => typeof scope !== 'string' || !/^\S+$/.test(scope))) {
          return c.json({ error: 'scopes must be a non-empty list of scope names' }, 400);
        }
        const parsed = parseScopeParam((body.scopes as string[]).join(' '));
        if (parsed.ok === false) {
          return c.json({ error: `Unknown scope: ${parsed.unknown.join(', ')}` }, 400);
        }
        scopes = parsed.scopes;
      }
      if (expiresInDays !== null && (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 3650)) {
        return c.json({ error: 'expiresInDays must be a whole number of days from 1 to 3650' }, 400);
      }

      const rawToken = `pat_${generateSecureToken(32)}`;
      const tokenHash = sha256(rawToken);
      const tokenPrefix = rawToken.slice(0, 12);

      await prisma.personalAccessToken.create({
        data: {
          userId: user.userId,
          name,
          tokenHash,
          tokenPrefix,
          scope: formatScopes(scopes),
          expiresAt: expiresInDays ? new Date(Date.now() + expiresInDays * 24 * 3600 * 1000) : null,
        },
      });

      // Return the raw token ONCE — it cannot be retrieved again
      return c.json({ token: rawToken, name, tokenPrefix, scopes }, 201);
    } catch (e) {
      console.error('[POST /api/oauth/tokens]', e);
      return c.json({ error: 'Failed to create token' }, 500);
    }
  });

  router.delete('/api/oauth/tokens/:id', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const tokenId = c.req.param('id');

      const result = await prisma.personalAccessToken.updateMany({
        where: { id: tokenId, userId: user.userId, revoked: false },
        data: { revoked: true },
      });

      if (result.count === 0) {
        return c.json({ error: 'Token not found' }, 404);
      }

      return c.json({ success: true });
    } catch (e) {
      console.error('[DELETE /api/oauth/tokens/:id]', e);
      return c.json({ error: 'Failed to revoke token' }, 500);
    }
  });

  return router;
}

async function handleAuthorizationCodeGrant(
  c: any, prisma: PrismaClient,
  clientId: string | undefined, clientSecret: string | undefined,
  params: Record<string, string>,
) {
  const code = params.code;
  const redirectUri = params.redirect_uri;
  const codeVerifier = params.code_verifier;

  if (!code || !clientId) {
    return c.json({ error: 'invalid_request', error_description: 'Missing code or client_id' }, 400);
  }

  // Look up client
  const client = await prisma.oAuthClient.findUnique({ where: { clientId } });
  if (!client) {
    return c.json({ error: 'invalid_client' }, 401);
  }

  // Verify client secret if the client was issued one
  if (client.clientSecretHash) {
    if (!clientSecret || sha256(clientSecret) !== client.clientSecretHash) {
      return c.json({ error: 'invalid_client', error_description: 'Invalid client credentials' }, 401);
    }
  }

  // Look up auth code
  const authCode = await prisma.oAuthAuthorizationCode.findUnique({ where: { code } });
  if (!authCode || authCode.clientId !== clientId || authCode.used) {
    return c.json({ error: 'invalid_grant', error_description: 'Invalid or expired authorization code' }, 400);
  }

  if (authCode.expiresAt < new Date()) {
    return c.json({ error: 'invalid_grant', error_description: 'Authorization code expired' }, 400);
  }

  if (redirectUri && authCode.redirectUri !== redirectUri) {
    return c.json({ error: 'invalid_grant', error_description: 'Redirect URI mismatch' }, 400);
  }

  // Verify PKCE
  if (authCode.codeChallenge) {
    if (!codeVerifier) {
      return c.json({ error: 'invalid_grant', error_description: 'code_verifier is required' }, 400);
    }
    const method = authCode.codeChallengeMethod || 'S256';
    if (method !== 'S256' || !verifyCodeChallenge(codeVerifier, authCode.codeChallenge)) {
      return c.json({ error: 'invalid_grant', error_description: 'PKCE verification failed' }, 400);
    }
  } else if (isPublicClient(client)) {
    return c.json({ error: 'invalid_grant', error_description: 'PKCE is required for clients without a client secret' }, 400);
  }

  // Issue tokens
  const accessToken = generateSecureToken(32);
  const refreshToken = generateSecureToken(32);
  const expiresInSeconds = 3600; // 1 hour

  // Exchanges of the same code can arrive together: only the one that marks it
  // used gets tokens. Both writes commit together, so a failure in between does
  // not spend the code.
  const issued = await prisma.$transaction(async (tx) => {
    const claimed = await tx.oAuthAuthorizationCode.updateMany({ where: { code, used: false }, data: { used: true } });
    if (claimed.count === 0) return false;
    await tx.oAuthAccessToken.create({
      data: {
        token: sha256(accessToken),
        clientId,
        userId: authCode.userId,
        scope: authCode.scope,
        expiresAt: new Date(Date.now() + expiresInSeconds * 1000),
        refreshToken: sha256(refreshToken),
        refreshExpiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000), // 30 days
      },
    });
    return true;
  });
  if (!issued) {
    return c.json({ error: 'invalid_grant', error_description: 'Invalid or expired authorization code' }, 400);
  }

  return c.json({
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: expiresInSeconds,
    refresh_token: refreshToken,
    scope: authCode.scope || 'mcp:tools',
  });
}

// Window during which a just-rotated refresh token may be presented again
// without being treated as reuse. This tolerates the common case where the
// rotation response was lost in transit (network blip, client crash before
// persisting) so the client still holds the previous refresh token. Within the
// window we rotate its successor and hand the client a fresh, working pair
// instead of locking the account out until re-login.
const REFRESH_ROTATION_GRACE_MS = 60_000;

// Log an invalid_grant with a de-identified reason so refresh failures can be
// diagnosed from server logs. Never logs token material.
function logRefreshGrantFailure(reason: string, detail: Record<string, unknown> = {}) {
  console.warn('[POST /token] refresh_token invalid_grant', { reason, ...detail });
}

// Walk the rotation chain forward from `startId` (following rotatedToId) and
// revoke every token in it. Used on genuine refresh-token reuse so a stolen or
// replayed token cannot keep spawning new access tokens.
async function revokeRotationChain(prisma: PrismaClient, startId: string): Promise<void> {
  const seen = new Set<string>();
  let currentId: string | null = startId;
  while (currentId && !seen.has(currentId)) {
    seen.add(currentId);
    const rec = await prisma.oAuthAccessToken.findUnique({
      where: { id: currentId },
      select: { id: true, rotatedToId: true, revoked: true },
    });
    if (!rec) break;
    if (!rec.revoked) {
      await prisma.oAuthAccessToken.update({ where: { id: rec.id }, data: { revoked: true } });
    }
    currentId = rec.rotatedToId;
  }
}

async function handleRefreshTokenGrant(
  c: any, prisma: PrismaClient,
  clientId: string | undefined, clientSecret: string | undefined,
  params: Record<string, string>,
) {
  const refreshToken = params.refresh_token;
  if (!refreshToken || !clientId) {
    return c.json({ error: 'invalid_request' }, 400);
  }

  const client = await prisma.oAuthClient.findUnique({ where: { clientId } });
  if (!client) {
    return c.json({ error: 'invalid_client' }, 401);
  }

  if (client.clientSecretHash) {
    if (!clientSecret || sha256(clientSecret) !== client.clientSecretHash) {
      return c.json({ error: 'invalid_client' }, 401);
    }
  }

  let tokenRecord = await prisma.oAuthAccessToken.findUnique({
    where: { refreshToken: sha256(refreshToken) },
  });

  if (!tokenRecord) {
    logRefreshGrantFailure('not_found', { clientId });
    return c.json({ error: 'invalid_grant', error_description: 'Unknown refresh token' }, 400);
  }

  if (tokenRecord.clientId !== clientId) {
    logRefreshGrantFailure('client_mismatch', { clientId, tokenId: tokenRecord.id });
    return c.json({ error: 'invalid_grant', error_description: 'Refresh token was not issued to this client' }, 400);
  }

  if (tokenRecord.refreshExpiresAt && tokenRecord.refreshExpiresAt < new Date()) {
    logRefreshGrantFailure('expired', { tokenId: tokenRecord.id });
    return c.json({ error: 'invalid_grant', error_description: 'Refresh token expired' }, 400);
  }

  // The presented token was already revoked. Distinguish rotation (recoverable
  // within the grace window) from an explicit revoke or genuine reuse.
  if (tokenRecord.revoked) {
    if (!tokenRecord.rotatedToId) {
      logRefreshGrantFailure('revoked', { tokenId: tokenRecord.id });
      return c.json({ error: 'invalid_grant', error_description: 'Refresh token was revoked' }, 400);
    }

    const successor = await prisma.oAuthAccessToken.findUnique({ where: { id: tokenRecord.rotatedToId } });
    const withinGrace =
      tokenRecord.rotatedAt != null &&
      Date.now() - tokenRecord.rotatedAt.getTime() <= REFRESH_ROTATION_GRACE_MS;
    const successorUsable =
      !!successor &&
      !successor.revoked &&
      (!successor.refreshExpiresAt || successor.refreshExpiresAt > new Date());

    if (withinGrace && successorUsable) {
      // Lost-response replay: the client never received the previous rotation.
      // Rotate the successor so the client recovers with a fresh, working pair.
      logRefreshGrantFailure('rotation_replay_within_grace', { tokenId: tokenRecord.id });
      tokenRecord = successor!;
    } else {
      // Reuse of an already-rotated refresh token outside the grace window:
      // treat as compromise and revoke the entire rotation chain.
      await revokeRotationChain(prisma, tokenRecord.id);
      logRefreshGrantFailure('reuse_detected', { tokenId: tokenRecord.id });
      return c.json({ error: 'invalid_grant', error_description: 'Refresh token has already been used' }, 400);
    }
  }

  // Issue new tokens and revoke the old record atomically so a crash mid-way
  // can never leave the account with a revoked refresh token and no successor.
  const newAccessToken = generateSecureToken(32);
  const newRefreshToken = generateSecureToken(32);
  const expiresInSeconds = 3600;
  const rotatedId = tokenRecord.id;
  const scope = tokenRecord.scope;
  const userId = tokenRecord.userId;

  await prisma.$transaction(async (tx) => {
    const created = await tx.oAuthAccessToken.create({
      data: {
        token: sha256(newAccessToken),
        clientId,
        userId,
        scope,
        expiresAt: new Date(Date.now() + expiresInSeconds * 1000),
        refreshToken: sha256(newRefreshToken),
        refreshExpiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000),
      },
    });
    await tx.oAuthAccessToken.update({
      where: { id: rotatedId },
      data: { revoked: true, rotatedToId: created.id, rotatedAt: new Date() },
    });
  });

  return c.json({
    access_token: newAccessToken,
    token_type: 'Bearer',
    expires_in: expiresInSeconds,
    refresh_token: newRefreshToken,
    scope: scope || 'mcp:tools',
  });
}
