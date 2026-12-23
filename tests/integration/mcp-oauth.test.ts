// The sign-in an MCP client goes through: discovery, registration, consent,
// token exchange, refresh, and the bearer check on /mcp. The first group is
// what real clients already do and must keep working; the second is what the
// server refuses.
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { encrypt } from '../../server/utils/crypto';
import { createTestApp, type TestApp, type TestUser } from '../support/test-app';

const REDIRECT_URI = 'http://localhost:33418/callback';

let ctx: TestApp;
let user: TestUser;

beforeAll(async () => {
  ctx = await createTestApp();
  user = await ctx.createUser();
});

afterAll(async () => { await ctx?.close(); });

type AuthMethod = 'none' | 'client_secret_basic' | 'client_secret_post';
type RegisteredClient = { client_id: string; client_secret?: string; token_endpoint_auth_method: AuthMethod };

function request(path: string, init: RequestInit = {}) {
  return ctx.app.request(path, init);
}

function pkcePair() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

async function register(method: AuthMethod): Promise<RegisteredClient> {
  const res = await request('/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Test MCP client', redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: method }),
  });
  expect(res.status).toBe(201);
  return res.json();
}

function authorizePage(params: Record<string, string>) {
  return request(`/authorize?${new URLSearchParams(params)}`, { headers: { Cookie: user.cookie } });
}

function submitConsent(fields: Record<string, string>) {
  return request('/authorize', {
    method: 'POST',
    headers: { Cookie: user.cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields),
  });
}

/** The callback URL a redirect points at, or fails the test when the response is not a redirect. */
function callback(res: Response): URL {
  expect(res.status).toBe(302);
  const location = res.headers.get('location');
  expect(location).toBeTruthy();
  return new URL(location!);
}

async function tokenRequest(client: RegisteredClient, params: Record<string, string>) {
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded' };
  const body = new URLSearchParams(params);
  if (client.token_endpoint_auth_method === 'client_secret_basic') {
    headers.Authorization = `Basic ${Buffer.from(`${encodeURIComponent(client.client_id)}:${encodeURIComponent(client.client_secret!)}`).toString('base64')}`;
  } else {
    body.set('client_id', client.client_id);
    if (client.token_endpoint_auth_method === 'client_secret_post') body.set('client_secret', client.client_secret!);
  }
  const res = await request('/token', { method: 'POST', headers, body });
  return { status: res.status, body: await res.json() };
}

/** Runs the whole browser leg of the flow and returns the authorization code. */
async function authorize(client: RegisteredClient, pkce?: { challenge: string; method?: string }, scope = 'mcp:tools') {
  const state = crypto.randomUUID();
  const params: Record<string, string> = {
    client_id: client.client_id,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    scope,
    state,
  };
  if (pkce) {
    params.code_challenge = pkce.challenge;
    if (pkce.method) params.code_challenge_method = pkce.method;
  }
  const page = await authorizePage(params);
  expect(page.status).toBe(200);
  const html = await page.text();
  // Approve with exactly the fields the consent page carries.
  const fields: Record<string, string> = { action: 'approve' };
  for (const match of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) {
    fields[match[1]] = match[2].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  }
  const redirect = callback(await submitConsent(fields));
  expect(`${redirect.origin}${redirect.pathname}`).toBe(REDIRECT_URI);
  expect(redirect.searchParams.get('state')).toBe(state);
  const code = redirect.searchParams.get('code');
  expect(code).toBeTruthy();
  return code!;
}

/** Calls /mcp and returns the JSON-RPC response, read out of the SSE body. */
async function mcpCall(accessToken: string, method: string, params?: unknown) {
  const res = await request('/mcp', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
  });
  const text = await res.text();
  const data = text.split('\n').find((line) => line.startsWith('data: '));
  return { status: res.status, message: data ? JSON.parse(data.slice(6)) : null };
}

async function expectToolsListed(accessToken: string) {
  const { status, message } = await mcpCall(accessToken, 'tools/list');
  expect(status).toBe(200);
  const names = message.result.tools.map((tool: { name: string }) => tool.name);
  expect(names).toContain('list_libraries');
}

describe('discovery', () => {
  test('/mcp without a token answers 401 with the resource metadata challenge', async () => {
    const res = await request('/mcp', { method: 'POST' });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('resource_metadata="http://localhost/.well-known/oauth-protected-resource"');
  });

  test('metadata names the MCP resource and advertises S256 only', async () => {
    const resource = await (await request('/.well-known/oauth-protected-resource')).json();
    expect(resource.resource).toBe('http://localhost/mcp');
    const server = await (await request('/.well-known/oauth-authorization-server')).json();
    expect(server.code_challenge_methods_supported).toEqual(['S256']);
  });
});

describe('sign-in flows clients use today', () => {
  test('public client with PKCE (S256) reaches the tools', async () => {
    const client = await register('none');
    expect(client.client_secret).toBeUndefined();
    const { verifier, challenge } = pkcePair();
    const code = await authorize(client, { challenge, method: 'S256' });
    const token = await tokenRequest(client, { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: REDIRECT_URI });
    expect(token.status).toBe(200);
    await expectToolsListed(token.body.access_token);
  });

  test('PKCE without code_challenge_method is read as S256', async () => {
    const client = await register('none');
    const { verifier, challenge } = pkcePair();
    const code = await authorize(client, { challenge });
    const token = await tokenRequest(client, { grant_type: 'authorization_code', code, code_verifier: verifier });
    expect(token.status).toBe(200);
  });

  test('client with a secret (basic auth) and PKCE reaches the tools', async () => {
    const client = await register('client_secret_basic');
    const { verifier, challenge } = pkcePair();
    const code = await authorize(client, { challenge, method: 'S256' });
    const token = await tokenRequest(client, { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: REDIRECT_URI });
    expect(token.status).toBe(200);
    await expectToolsListed(token.body.access_token);
  });

  test('client with a secret and no PKCE still signs in', async () => {
    const client = await register('client_secret_post');
    const code = await authorize(client);
    const token = await tokenRequest(client, { grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI });
    expect(token.status).toBe(200);
    await expectToolsListed(token.body.access_token);
  });

  test('token exchange without redirect_uri still works', async () => {
    const client = await register('client_secret_post');
    const code = await authorize(client);
    const token = await tokenRequest(client, { grant_type: 'authorization_code', code });
    expect(token.status).toBe(200);
  });

  test('refresh rotates the pair; the new access token works and the old one stops', async () => {
    const client = await register('none');
    const { verifier, challenge } = pkcePair();
    const code = await authorize(client, { challenge, method: 'S256' });
    const first = await tokenRequest(client, { grant_type: 'authorization_code', code, code_verifier: verifier });
    expect(first.status).toBe(200);

    const second = await tokenRequest(client, { grant_type: 'refresh_token', refresh_token: first.body.refresh_token });
    expect(second.status).toBe(200);
    expect(second.body.refresh_token).not.toBe(first.body.refresh_token);
    await expectToolsListed(second.body.access_token);
    expect((await mcpCall(first.body.access_token, 'tools/list')).status).toBe(401);
  });

  test('an authorization code works once', async () => {
    const client = await register('none');
    const { verifier, challenge } = pkcePair();
    const code = await authorize(client, { challenge, method: 'S256' });
    expect((await tokenRequest(client, { grant_type: 'authorization_code', code, code_verifier: verifier })).status).toBe(200);
    const replay = await tokenRequest(client, { grant_type: 'authorization_code', code, code_verifier: verifier });
    expect(replay.status).toBe(400);
    expect(replay.body.error).toBe('invalid_grant');
  });

  test('exchanges of one code that arrive together yield one pair of tokens', async () => {
    const client = await register('none');
    for (let round = 0; round < 3; round += 1) {
      const { verifier, challenge } = pkcePair();
      const code = await authorize(client, { challenge, method: 'S256' });
      const before = await ctx.prisma.oAuthAccessToken.count({ where: { clientId: client.client_id } });
      const results = await Promise.all(
        Array.from({ length: 6 }, () => tokenRequest(client, { grant_type: 'authorization_code', code, code_verifier: verifier })),
      );
      expect(results.map((result) => result.status).sort()).toEqual([200, 400, 400, 400, 400, 400]);
      expect(results.filter((result) => result.status === 400).every((result) => result.body.error === 'invalid_grant')).toBe(true);
      expect(await ctx.prisma.oAuthAccessToken.count({ where: { clientId: client.client_id } })).toBe(before + 1);
      await expectToolsListed(results.find((result) => result.status === 200)!.body.access_token);
    }
  });

  test('a wrong code_verifier is refused', async () => {
    const client = await register('none');
    const { challenge } = pkcePair();
    const code = await authorize(client, { challenge, method: 'S256' });
    const token = await tokenRequest(client, { grant_type: 'authorization_code', code, code_verifier: pkcePair().verifier });
    expect(token.status).toBe(400);
    expect(token.body.error).toBe('invalid_grant');
  });

  test('denying consent sends access_denied back to the client', async () => {
    const client = await register('none');
    const redirect = callback(await submitConsent({ action: 'deny', client_id: client.client_id, redirect_uri: REDIRECT_URI, state: 'xyz' }));
    expect(redirect.searchParams.get('error')).toBe('access_denied');
    expect(redirect.searchParams.get('state')).toBe('xyz');
  });

  test('a personal access token reaches the tools', async () => {
    const created = await ctx.client(user).post('/api/oauth/tokens', { name: 'MCP test' });
    expect(created.status).toBe(201);
    await expectToolsListed(created.body.token);
  });
});

describe('what the server refuses', () => {
  test('approve or deny with a redirect_uri the client never registered gets no redirect', async () => {
    const client = await register('none');
    const { challenge } = pkcePair();
    for (const action of ['approve', 'deny']) {
      const res = await submitConsent({
        action,
        client_id: client.client_id,
        redirect_uri: 'https://attacker.example/steal',
        state: 's',
        code_challenge: challenge,
        code_challenge_method: 'S256',
      });
      expect(res.status).toBe(400);
      expect(res.headers.get('location')).toBeNull();
    }
    expect(await ctx.prisma.oAuthAuthorizationCode.count({ where: { clientId: client.client_id } })).toBe(0);
  });

  test('a public client without PKCE is sent back with invalid_request', async () => {
    const client = await register('none');
    const redirect = callback(await authorizePage({
      client_id: client.client_id,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      state: 'st',
    }));
    expect(`${redirect.origin}${redirect.pathname}`).toBe(REDIRECT_URI);
    expect(redirect.searchParams.get('error')).toBe('invalid_request');
    expect(redirect.searchParams.get('state')).toBe('st');
    expect(redirect.searchParams.get('code')).toBeNull();

    // The consent form's hidden fields can be edited; the post is checked too.
    const posted = callback(await submitConsent({ action: 'approve', client_id: client.client_id, redirect_uri: REDIRECT_URI, state: 'st' }));
    expect(posted.searchParams.get('error')).toBe('invalid_request');
    expect(await ctx.prisma.oAuthAuthorizationCode.count({ where: { clientId: client.client_id } })).toBe(0);
  });

  test('code_challenge_method "plain" is refused for every client', async () => {
    for (const method of ['none', 'client_secret_basic'] as const) {
      const client = await register(method);
      const { challenge } = pkcePair();
      const redirect = callback(await authorizePage({
        client_id: client.client_id,
        redirect_uri: REDIRECT_URI,
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'plain',
      }));
      expect(redirect.searchParams.get('error')).toBe('invalid_request');

      const posted = callback(await submitConsent({
        action: 'approve',
        client_id: client.client_id,
        redirect_uri: REDIRECT_URI,
        code_challenge: challenge,
        code_challenge_method: 'plain',
      }));
      expect(posted.searchParams.get('error')).toBe('invalid_request');
      expect(await ctx.prisma.oAuthAuthorizationCode.count({ where: { clientId: client.client_id } })).toBe(0);
    }
  });

  test('a stored code without S256 PKCE cannot be exchanged by a public client', async () => {
    const client = await register('none');
    const withoutPkce = crypto.randomBytes(32).toString('base64url');
    const plain = crypto.randomBytes(32).toString('base64url');
    const verifier = crypto.randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + 60_000);
    await ctx.prisma.oAuthAuthorizationCode.createMany({
      data: [
        { code: withoutPkce, clientId: client.client_id, userId: user.id, redirectUri: REDIRECT_URI, scope: 'mcp:tools', codeChallenge: null, codeChallengeMethod: null, expiresAt },
        { code: plain, clientId: client.client_id, userId: user.id, redirectUri: REDIRECT_URI, scope: 'mcp:tools', codeChallenge: verifier, codeChallengeMethod: 'plain', expiresAt },
      ],
    });
    const missing = await tokenRequest(client, { grant_type: 'authorization_code', code: withoutPkce });
    expect(missing.status).toBe(400);
    expect(missing.body.error).toBe('invalid_grant');
    const plainExchange = await tokenRequest(client, { grant_type: 'authorization_code', code: plain, code_verifier: verifier });
    expect(plainExchange.status).toBe(400);
    expect(plainExchange.body.error).toBe('invalid_grant');
  });
});

describe('scopes', () => {
  async function signIn(scope: string) {
    const client = await register('none');
    const { verifier, challenge } = pkcePair();
    const code = await authorize(client, { challenge, method: 'S256' }, scope);
    const token = await tokenRequest(client, { grant_type: 'authorization_code', code, code_verifier: verifier });
    expect(token.status).toBe(200);
    return { client, token: token.body };
  }

  test('metadata lists every scope, and each resource its own', async () => {
    const server = await (await request('/.well-known/oauth-authorization-server')).json();
    expect(server.scopes_supported).toEqual(['mcp:tools', 'library:read', 'library:write', 'album:read', 'album:write']);
    const mcp = await (await request('/.well-known/oauth-protected-resource')).json();
    expect(mcp.scopes_supported).toEqual(['mcp:tools']);
    const mcpSuffixed = await (await request('/.well-known/oauth-protected-resource/mcp')).json();
    expect(mcpSuffixed).toEqual(mcp);
    const open = await (await request('/.well-known/oauth-protected-resource/api/open')).json();
    expect(open.resource).toBe('http://localhost/api/open');
    expect(open.scopes_supported).toEqual(['library:read', 'library:write', 'album:read', 'album:write']);
  });

  test('the consent page shows each requested scope and carries it to the post', async () => {
    const client = await register('none');
    const page = await authorizePage({
      client_id: client.client_id,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      code_challenge: pkcePair().challenge,
      code_challenge_method: 'S256',
      scope: 'album:read library:read',
    });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('<code>library:read</code>');
    expect(html).toContain('<code>album:read</code>');
    expect(html).not.toContain('<code>mcp:tools</code>');
    expect(html).toContain('<input type="hidden" name="scope" value="library:read album:read">');
  });

  test('the token carries the scopes approved, and only those open their resource', async () => {
    const { token } = await signIn('library:read album:read');
    expect(token.scope).toBe('library:read album:read');

    const mcp = await request('/mcp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token.access_token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(mcp.status).toBe(403);
    expect((await mcp.json()).error).toBe('insufficient_scope');
    expect(mcp.headers.get('www-authenticate')).toContain('error="insufficient_scope"');
    expect(mcp.headers.get('www-authenticate')).toContain('scope="mcp:tools"');

    const info = await request('/api/open/token', { headers: { Authorization: `Bearer ${token.access_token}` } });
    expect(info.status).toBe(200);
    expect(await info.json()).toEqual({ scopes: ['library:read', 'album:read'], tokenType: 'oauth' });
  });

  test('refreshing keeps the scopes', async () => {
    const { client, token } = await signIn('album:write');
    const refreshed = await tokenRequest(client, { grant_type: 'refresh_token', refresh_token: token.refresh_token });
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.scope).toBe('album:write');
  });

  test('no scope still means MCP, as before', async () => {
    const { token } = await signIn('');
    expect(token.scope).toBe('mcp:tools');
    await expectToolsListed(token.access_token);
    const open = await request('/api/open/token', { headers: { Authorization: `Bearer ${token.access_token}` } });
    expect(open.status).toBe(403);
  });

  test('an unknown scope is refused at authorize and at the post', async () => {
    const client = await register('none');
    const { challenge } = pkcePair();
    const redirect = callback(await authorizePage({
      client_id: client.client_id,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      scope: 'library:read post:read',
      state: 'sc',
    }));
    expect(redirect.searchParams.get('error')).toBe('invalid_scope');
    expect(redirect.searchParams.get('state')).toBe('sc');

    const posted = callback(await submitConsent({
      action: 'approve',
      client_id: client.client_id,
      redirect_uri: REDIRECT_URI,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      scope: 'campaign:write',
    }));
    expect(posted.searchParams.get('error')).toBe('invalid_scope');
    expect(await ctx.prisma.oAuthAuthorizationCode.count({ where: { clientId: client.client_id } })).toBe(0);
  });

  test('registration refuses an unknown scope and keeps a known one', async () => {
    const bad = await request('/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'x', redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: 'none', scope: 'everything' }),
    });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toBe('invalid_client_metadata');

    const good = await request('/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'x', redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: 'none', scope: 'album:read library:read' }),
    });
    expect(good.status).toBe(201);
    expect((await good.json()).scope).toBe('library:read album:read');
  });

  test('the user sees what each app may do and when it was last used', async () => {
    const { client, token } = await signIn('library:read');
    const before = await ctx.client(user).get('/api/oauth/clients');
    const listed = before.body.find((c: { clientId: string }) => c.clientId === client.client_id);
    expect(listed).toMatchObject({ grantedScopes: ['library:read'], lastUsedAt: null, activeTokens: 1 });

    expect((await request('/api/open/token', { headers: { Authorization: `Bearer ${token.access_token}` } })).status).toBe(200);
    // The request records its use without waiting for the write, so look until it lands.
    await vi.waitFor(
      async () => {
        const after = await ctx.client(user).get('/api/oauth/clients');
        const used = after.body.find((c: { clientId: string }) => c.clientId === client.client_id);
        expect(typeof used.lastUsedAt).toBe('number');
      },
      { timeout: 5000, interval: 50 },
    );
  });

  test('personal access tokens take scopes and validate them', async () => {
    const api = ctx.client(user);
    const scoped = await api.post('/api/oauth/tokens', { name: 'Library reader', scopes: ['library:read', 'library:read'] });
    expect(scoped.status).toBe(201);
    expect(scoped.body.scopes).toEqual(['library:read']);
    expect((await mcpCall(scoped.body.token, 'tools/list')).status).toBe(403);

    const listed = await api.get('/api/oauth/tokens');
    const row = listed.body.find((t: { name: string }) => t.name === 'Library reader');
    expect(row.scopes).toEqual(['library:read']);
    expect(JSON.stringify(listed.body)).not.toContain(scoped.body.token);

    const plain = await api.post('/api/oauth/tokens', { name: 'Default' });
    expect(plain.body.scopes).toEqual(['mcp:tools']);

    for (const scopes of [[], ['post:read'], [''], ['library:read album:read'], 'library:read', [1]]) {
      expect((await api.post('/api/oauth/tokens', { name: 'Bad', scopes })).status).toBe(400);
    }
    for (const expiresInDays of [-1, 1.5, 4000]) {
      expect((await api.post('/api/oauth/tokens', { name: 'Bad expiry', expiresInDays })).status).toBe(400);
    }
    expect((await api.post('/api/oauth/tokens', { name: 'Week', expiresInDays: 7 })).status).toBe(201);
  });

  test("a disabled account's tokens stop working", async () => {
    const other = await ctx.createUser();
    const created = await ctx.client(other).post('/api/oauth/tokens', { name: 'Soon disabled', scopes: ['mcp:tools', 'library:read'] });
    expect(created.status).toBe(201);
    await expectToolsListed(created.body.token);
    await ctx.prisma.user.update({ where: { id: other.id }, data: { status: 'disabled' } });
    expect((await mcpCall(created.body.token, 'tools/list')).status).toBe(401);
    expect((await request('/api/open/token', { headers: { Authorization: `Bearer ${created.body.token}` } })).status).toBe(401);
  });
});

describe('who can approve an app', () => {
  const consent = async (cookie: string) => {
    const client = await register('none');
    const params = {
      client_id: client.client_id,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      scope: 'mcp:tools',
      code_challenge: pkcePair().challenge,
      code_challenge_method: 'S256',
    };
    const page = await request(`/authorize?${new URLSearchParams(params)}`, { headers: { Cookie: cookie } });
    const approval = await request('/authorize', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...params, action: 'approve' }),
    });
    return { clientId: client.client_id, page, approval };
  };

  /** Both steps send the browser to sign in, and no code exists for the client. */
  async function expectSignIn({ clientId, page, approval }: Awaited<ReturnType<typeof consent>>) {
    for (const res of [page, approval]) {
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toContain('/login');
    }
    expect(await ctx.prisma.oAuthAuthorizationCode.count({ where: { clientId } })).toBe(0);
  }

  test('a signed-in user can', async () => {
    const { page, approval } = await consent((await ctx.createUser()).cookie);
    expect(page.status).toBe(200);
    expect(callback(approval).searchParams.get('code')).toBeTruthy();
  });

  test('a password alone is not enough on an account with two-factor sign-in', async () => {
    const guarded = await ctx.createUser();
    await ctx.userRepository.enableTwoFactor(guarded.id, encrypt('JBSWY3DPEHPK3PXP'));
    const login = await ctx.client().post('/api/auth/login', { email: guarded.email, password: guarded.password });
    expect(login.body.requiresTwoFactor).toBe(true);
    expect(login.body.tempToken).toBeTruthy();
    await expectSignIn(await consent(`token=${login.body.tempToken}`));
  });

  test('a session ended by a password change cannot', async () => {
    const changed = await ctx.createUser();
    const change = await ctx.client(changed).put('/api/auth/password', { currentPassword: changed.password, newPassword: 'another-password-1' });
    expect(change.status).toBe(200);
    await expectSignIn(await consent(changed.cookie));
  });

  test('a disabled account cannot', async () => {
    const disabled = await ctx.createUser();
    await ctx.prisma.user.update({ where: { id: disabled.id }, data: { status: 'disabled' } });
    await expectSignIn(await consent(disabled.cookie));
  });
});
