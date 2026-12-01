// Signing in and out through the real routes and database.
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createTestApp, type TestApp, type TestUser } from '../support/test-app';

let ctx: TestApp;
let user: TestUser;

beforeAll(async () => {
  ctx = await createTestApp();
  user = await ctx.createUser();
});
afterAll(async () => { await ctx?.close(); });

/** The `name=value` pairs a response sets, for sending back as a Cookie header. */
function cookiesFrom(headers: Headers): string {
  return headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
}

describe('sign-in', () => {
  test('the right password signs in with httpOnly cookies, and /me answers', async () => {
    const res = await ctx.client().post('/api/auth/login', { email: user.email, password: user.password });
    expect(res.status).toBe(200);
    const setCookies = res.headers.getSetCookie();
    expect(setCookies.find((c) => c.startsWith('token='))).toMatch(/HttpOnly/i);
    expect(setCookies.find((c) => c.startsWith('refreshToken='))).toMatch(/HttpOnly/i);

    const me = await ctx.app.request('/api/auth/me', { headers: { Cookie: cookiesFrom(res.headers) } });
    expect(me.status).toBe(200);
    expect((await me.json()).user.email).toBe(user.email);
  });

  test('email is matched case-insensitively', async () => {
    const res = await ctx.client().post('/api/auth/login', { email: user.email.toUpperCase(), password: user.password });
    expect(res.status).toBe(200);
  });

  test('a wrong password and an unknown email get the same answer', async () => {
    const wrong = await ctx.client().post('/api/auth/login', { email: user.email, password: 'nope-nope' });
    const unknown = await ctx.client().post('/api/auth/login', { email: 'nobody@example.test', password: 'nope-nope' });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body).toEqual(unknown.body);
  });

  test('missing fields are a 400', async () => {
    expect((await ctx.client().post('/api/auth/login', { email: user.email })).status).toBe(400);
  });

  test('a disabled account cannot sign in', async () => {
    const disabled = await ctx.createUser();
    await ctx.prisma.user.update({ where: { id: disabled.id }, data: { status: 'disabled' } });
    const res = await ctx.client().post('/api/auth/login', { email: disabled.email, password: disabled.password });
    expect(res.status).toBe(403);
  });

  test('repeated wrong passwords for one account are rate limited', async () => {
    const target = await ctx.createUser();
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) {
      statuses.push((await ctx.client().post('/api/auth/login', { email: target.email, password: `wrong-${i}` })).status);
    }
    expect(statuses).toContain(429);
    // The right password is refused too while the limit is in force.
    expect((await ctx.client().post('/api/auth/login', { email: target.email, password: target.password })).status).toBe(429);
  });
});

describe('sessions', () => {
  test('a refresh token issues a new session, and logout revokes it', async () => {
    const login = await ctx.client().post('/api/auth/login', { email: user.email, password: user.password });
    const cookie = cookiesFrom(login.headers);

    const refreshed = await ctx.app.request('/api/auth/refresh', { method: 'POST', headers: { Cookie: cookie } });
    expect(refreshed.status).toBe(200);
    const newCookie = cookiesFrom(refreshed.headers);

    const logout = await ctx.app.request('/api/auth/logout', { method: 'POST', headers: { Cookie: newCookie } });
    expect(logout.status).toBe(200);
    const again = await ctx.app.request('/api/auth/refresh', { method: 'POST', headers: { Cookie: newCookie } });
    expect(again.status).toBe(401);
  });

  test('changing the password needs the current one, and the new one works', async () => {
    const changer = await ctx.createUser();
    const api = ctx.client(changer);
    expect((await api.put('/api/auth/password', { currentPassword: 'wrong-wrong', newPassword: 'brand-new-pass' })).status).toBe(401);
    expect((await api.put('/api/auth/password', { currentPassword: changer.password, newPassword: 'short' })).status).toBe(400);
    expect((await api.put('/api/auth/password', { currentPassword: changer.password, newPassword: 'brand-new-pass' })).status).toBe(200);
    expect((await ctx.client().post('/api/auth/login', { email: changer.email, password: 'brand-new-pass' })).status).toBe(200);
    expect((await ctx.client().post('/api/auth/login', { email: changer.email, password: changer.password })).status).toBe(401);
  });

  test('an admin can disable a user, which ends their access at once', async () => {
    const admin = await ctx.createUser({ role: 'admin' });
    const target = await ctx.createUser();
    expect((await ctx.client(target).get('/api/projects')).status).toBe(200);
    const res = await ctx.client(admin).put(`/api/admin/users/${target.id}/status`, { status: 'disabled' });
    expect(res.status).toBe(200);
    expect((await ctx.client(target).get('/api/projects')).status).toBe(403);
  });
});
