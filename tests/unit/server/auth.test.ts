import { Hono } from 'hono';
import jwt from 'jsonwebtoken';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  adminOnly,
  authMiddleware,
  configureAuth,
  hashPassword,
  hashToken,
  signFlowToken,
  signToken,
  verifyFlowToken,
  verifyPassword,
  verifyToken,
  type JwtPayload,
} from '../../../server/auth/auth';
import { decodeBase32, generateOtpAuthUri, generateTotpSecret, normalizeBase32Secret, verifyTotpCode } from '../../../server/auth/totp';
import type { UserRepository } from '../../../server/auth/user-repository';

const payload: JwtPayload = { userId: 'user-1', email: 'a@example.test', role: 'user', sessionVersion: 0 };

describe('passwords and tokens', () => {
  test('a password verifies against its hash, and a wrong one does not', async () => {
    const hash = await hashPassword('correct horse');
    expect(hash).not.toContain('correct horse');
    expect(await verifyPassword('correct horse', hash)).toBe(true);
    expect(await verifyPassword('wrong horse', hash)).toBe(false);
  });

  test('a signed session token round-trips and expires after two hours', () => {
    const token = signToken(payload);
    const decoded = verifyToken(token) as JwtPayload & { exp: number; iat: number };
    expect(decoded).toMatchObject(payload);
    expect(decoded.exp - decoded.iat).toBe(2 * 60 * 60);
  });

  test('a token signed with another secret is rejected', () => {
    const forged = jwt.sign(payload, 'someone-elses-secret');
    expect(() => verifyToken(forged)).toThrow();
  });

  test('flow tokens carry their purpose', () => {
    const token = signFlowToken({ purpose: 'login-2fa', userId: 'user-1' });
    expect(verifyFlowToken(token)).toMatchObject({ purpose: 'login-2fa', userId: 'user-1' });
  });

  test('a flow token is not a session', () => {
    for (const purpose of ['login-2fa', 'google-oauth', 'drive-connect'] as const) {
      expect(() => verifyToken(signFlowToken({ purpose, userId: 'user-1' }))).toThrow();
    }
  });

  test('refresh tokens are stored as a fixed-length hash', () => {
    expect(hashToken('abc')).toMatch(/^[0-9a-f]{64}$/);
    expect(hashToken('abc')).toBe(hashToken('abc'));
    expect(hashToken('abc')).not.toBe(hashToken('abd'));
  });
});

describe('authMiddleware', () => {
  type StoredUser = { role: 'user' | 'admin'; email: string; status: string; sessionVersion?: number };
  let stored: StoredUser | null;

  function appWithUser(user: StoredUser | null) {
    stored = user;
    configureAuth({ findById: vi.fn(async () => stored) } as unknown as UserRepository);
    const app = new Hono<{ Variables: { user: JwtPayload } }>();
    app.get('/private', authMiddleware, (c) => c.json(c.get('user')));
    app.get('/admin', authMiddleware, adminOnly, (c) => c.json({ ok: true }));
    return app;
  }

  const withToken = (token: string) => ({ headers: { Cookie: `token=${token}` } });

  afterEach(() => configureAuth(null as unknown as UserRepository));

  test('no cookie is unauthorized', async () => {
    const res = await appWithUser({ role: 'user', email: payload.email, status: 'active' }).request('/private');
    expect(res.status).toBe(401);
  });

  test('a garbage token is unauthorized', async () => {
    const res = await appWithUser({ role: 'user', email: payload.email, status: 'active' }).request('/private', withToken('not-a-jwt'));
    expect(res.status).toBe(401);
  });

  test('a valid token passes and takes role and email from the database', async () => {
    const app = appWithUser({ role: 'admin', email: 'new@example.test', status: 'active', sessionVersion: 0 });
    const res = await app.request('/private', withToken(signToken(payload)));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ userId: 'user-1', role: 'admin', email: 'new@example.test' });
  });

  test('a deleted user is unauthorized', async () => {
    const res = await appWithUser(null).request('/private', withToken(signToken(payload)));
    expect(res.status).toBe(401);
  });

  test('a disabled user is forbidden', async () => {
    const res = await appWithUser({ role: 'user', email: payload.email, status: 'disabled' }).request('/private', withToken(signToken(payload)));
    expect(res.status).toBe(403);
  });

  test('signing out everywhere (a newer session version) invalidates old tokens', async () => {
    const res = await appWithUser({ role: 'user', email: payload.email, status: 'active', sessionVersion: 1 }).request('/private', withToken(signToken(payload)));
    expect(res.status).toBe(401);
  });

  test('an expired token is unauthorized', async () => {
    const expired = jwt.sign({ ...payload, exp: Math.floor(Date.now() / 1000) - 10 }, process.env.JWT_SECRET!);
    const res = await appWithUser({ role: 'user', email: payload.email, status: 'active' }).request('/private', withToken(expired));
    expect(res.status).toBe(401);
  });

  test('a role claimed in the token does not grant admin when the database says user', async () => {
    const app = appWithUser({ role: 'user', email: payload.email, status: 'active', sessionVersion: 0 });
    const res = await app.request('/admin', withToken(signToken({ ...payload, role: 'admin' })));
    expect(res.status).toBe(403);
  });

  test('admins reach admin routes', async () => {
    const app = appWithUser({ role: 'admin', email: payload.email, status: 'active', sessionVersion: 0 });
    const res = await app.request('/admin', withToken(signToken(payload)));
    expect(res.status).toBe(200);
  });
});

describe('two-factor codes', () => {
  // RFC 6238 test secret: ASCII "12345678901234567890".
  const RFC_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

  afterEach(() => vi.useRealTimers());

  test('matches the RFC 6238 reference values', () => {
    vi.useFakeTimers();
    vi.setSystemTime(59_000);
    expect(verifyTotpCode(RFC_SECRET, '287082')).toBe(true);
    vi.setSystemTime(1_111_111_109_000);
    expect(verifyTotpCode(RFC_SECRET, '081804')).toBe(true);
  });

  test('accepts one step of clock drift but not two', () => {
    vi.useFakeTimers();
    vi.setSystemTime(59_000 + 30_000);
    expect(verifyTotpCode(RFC_SECRET, '287082')).toBe(true);
    vi.setSystemTime(59_000 + 60_000);
    expect(verifyTotpCode(RFC_SECRET, '287082')).toBe(false);
  });

  test('rejects malformed codes', () => {
    expect(verifyTotpCode(RFC_SECRET, '')).toBe(false);
    expect(verifyTotpCode(RFC_SECRET, '12345')).toBe(false);
    expect(verifyTotpCode(RFC_SECRET, 'abcdef')).toBe(false);
  });

  test('new secrets are 20 bytes of base32 and appear in the authenticator URI', () => {
    const secret = generateTotpSecret();
    expect(secret).toMatch(/^[A-Z2-7]+$/);
    expect(decodeBase32(secret)).toHaveLength(20);
    const uri = new URL(generateOtpAuthUri('a@example.test', secret));
    expect(uri.protocol).toBe('otpauth:');
    expect(uri.searchParams.get('secret')).toBe(secret);
    expect(uri.searchParams.get('digits')).toBe('6');
  });

  test('secrets typed with spaces or lowercase still work', () => {
    expect(normalizeBase32Secret('gezd gnbv-gy3t')).toBe('GEZDGNBVGY3T');
  });
});
