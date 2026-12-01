// Builds the real app against the test database and S3 server, and gives tests a
// small client that signs in as a given user.
import crypto from 'node:crypto';
import { createApp, type AppContext } from '../../server/app';
import { hashPassword, signToken } from '../../server/auth/auth';
import { assertTestTargets, loadTestEnv } from './test-env';

export interface TestUser {
  id: string;
  email: string;
  password: string;
  role: 'user' | 'admin';
  cookie: string;
}

export interface TestApp extends AppContext {
  createUser(options?: { role?: 'user' | 'admin'; email?: string }): Promise<TestUser>;
  client(user?: TestUser | null): TestClient;
}

export type TestResponse = { status: number; headers: Headers; body: any; text: string };

export interface TestClient {
  request(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<TestResponse>;
  get(path: string): Promise<TestResponse>;
  post(path: string, body?: unknown): Promise<TestResponse>;
  put(path: string, body?: unknown): Promise<TestResponse>;
  patch(path: string, body?: unknown): Promise<TestResponse>;
  delete(path: string, body?: unknown): Promise<TestResponse>;
}

export const uid = (prefix = 'test') => `${prefix}-${crypto.randomUUID()}`;

export async function createTestApp(): Promise<TestApp> {
  const env = loadTestEnv();
  for (const [key, value] of Object.entries(env)) process.env[key] = value;
  const bucket = env.TEST_S3_BUCKET;
  assertTestTargets(env.TEST_DATABASE_URL, [bucket, `${bucket}-exports`]);

  const storage = {
    endpoint: env.S3_ENDPOINT,
    region: env.AWS_REGION,
    accessKeyId: env.S3_ACCESS_KEY_ID,
    secretAccessKey: env.S3_SECRET_ACCESS_KEY,
    publicCustomDomain: false,
  };
  const context = await createApp({
    databaseUrl: env.TEST_DATABASE_URL,
    storage: { ...storage, bucket },
    exportStorage: { ...storage, bucket: `${bucket}-exports` },
    autoCreateBuckets: true,
    importDataDir: null,
    appVersion: 'test',
    env: { ...process.env, DLNA_ENABLED: 'false' },
  });

  async function createUser(options: { role?: 'user' | 'admin'; email?: string } = {}): Promise<TestUser> {
    const id = crypto.randomUUID();
    const email = options.email ?? `${id}@example.test`;
    const password = `pw-${id}`;
    const role = options.role ?? 'user';
    await context.userRepository.createUser({
      pk: 'USER',
      sk: id,
      email,
      passwordHash: await hashPassword(password),
      role,
      status: 'active',
      createdAt: Date.now(),
    });
    const cookie = `token=${signToken({ userId: id, email, role, sessionVersion: 0 })}`;
    return { id, email, password, role, cookie };
  }

  function client(user?: TestUser | null): TestClient {
    async function request(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<TestResponse> {
      const init: RequestInit = { method, headers: { ...headers } };
      if (user) (init.headers as Record<string, string>).Cookie = user.cookie;
      if (body !== undefined) {
        (init.headers as Record<string, string>)['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      const res = await context.app.request(path, init);
      const text = await res.text();
      let parsed: any = text;
      try { parsed = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
      return { status: res.status, headers: res.headers, body: parsed, text };
    }
    return {
      request,
      get: (path) => request('GET', path),
      post: (path, body) => request('POST', path, body ?? {}),
      put: (path, body) => request('PUT', path, body ?? {}),
      patch: (path, body) => request('PATCH', path, body ?? {}),
      delete: (path, body) => request('DELETE', path, body),
    };
  }

  return { ...context, createUser, client };
}
