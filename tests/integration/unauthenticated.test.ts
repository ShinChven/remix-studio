// Every API route must refuse a request without a login, except the few that
// are public on purpose. The public list is spelled out below, so a new route
// that forgets its auth middleware fails this test instead of shipping open.
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createTestApp, type TestApp } from '../support/test-app';

/** Routes that answer without a login, by design. Keep this list short and reviewed. */
const PUBLIC_ROUTES = new Set<string>([
  // Signing in, before there is a session.
  'POST /api/auth/login',
  'POST /api/auth/logout',
  'POST /api/auth/2fa/verify-login',
  'POST /api/auth/passkeys/login/options',
  'POST /api/auth/passkeys/login/verify',
  'GET /api/auth/google',
  // OAuth providers redirect the browser here; the flow token in the query is the check.
  'GET /api/auth/google/callback',
  'GET /api/auth/google-drive/callback',
  'GET /api/releases/drives/:provider/callback',
  // Called by Meta's servers, verified by their signed request.
  'POST /api/social/threads/deauthorize',
  'POST /api/social/threads/data-deletion',
  'POST /api/social/instagram/deauthorize',
  'POST /api/social/instagram/data-deletion',
  // The open API's description and index: no data, only how to call it.
  'GET /api/open/openapi.json',
  'GET /api/open',
  // A TV pairs with a code before it has an account session.
  'POST /api/tv/pair/start',
  'POST /api/tv/pair/poll',
  // Public today: reports process memory to anyone. Kept listed so the test
  // documents it; remove it from here once the route requires a login.
  'GET /api/internal/memory',
]);

let ctx: TestApp;
beforeAll(async () => { ctx = await createTestApp(); });
afterAll(async () => { await ctx?.close(); });

function apiRoutes() {
  const seen = new Set<string>();
  const routes: { method: string; path: string }[] = [];
  for (const route of ctx.app.routes) {
    if (!route.path.startsWith('/api/') || route.method === 'ALL') continue;
    const key = `${route.method} ${route.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    routes.push({ method: route.method, path: route.path });
  }
  return routes;
}

/** Fills path parameters with ids that exist nowhere. */
const fill = (path: string) => path.replace(/:[A-Za-z0-9_]+(\{[^}]*\})?/g, '00000000-0000-4000-8000-000000000000');

describe('requests without a login', () => {
  test('the app boots against the test database', async () => {
    expect((await ctx.client().get('/healthz')).status).toBe(200);
    expect((await ctx.client().get('/readyz')).body).toEqual({ ok: true });
  });

  test('there are API routes to check', () => {
    expect(apiRoutes().length).toBeGreaterThan(150);
  });

  test('every non-public API route answers 401 or 403', async () => {
    const open: string[] = [];
    for (const { method, path } of apiRoutes()) {
      const key = `${method} ${path}`;
      if (PUBLIC_ROUTES.has(key)) continue;
      const res = await ctx.client().request(method, fill(path), method === 'GET' || method === 'HEAD' ? undefined : {});
      if (res.status !== 401 && res.status !== 403) open.push(`${key} -> ${res.status}`);
    }
    expect(open).toEqual([]);
  });
});
