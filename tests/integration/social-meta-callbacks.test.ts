// Meta calls the Threads and Instagram deauthorize and data-deletion endpoints
// server to server, with a request signed with the app secret.
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createTestApp, uid, type TestApp, type TestUser } from '../support/test-app';

let ctx: TestApp;
let user: TestUser;

const apps = [
  { platform: 'threads', secretEnv: 'THREADS_APP_SECRET' },
  { platform: 'instagram', secretEnv: 'INSTAGRAM_APP_SECRET' },
] as const;

function signedRequest(payload: object, secret: string) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return `${sig}.${body}`;
}

async function postForm(path: string, signed: string) {
  const res = await ctx.app.request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ signed_request: signed }).toString(),
  });
  return { status: res.status, body: await res.json() };
}

async function connectedAccount(platform: string) {
  const accountId = uid('meta');
  await ctx.prisma.socialAccount.create({
    data: { userId: user.id, platform, accountId, profileName: platform, accessToken: 'enc' },
  });
  return accountId;
}

beforeAll(async () => {
  ctx = await createTestApp();
  user = await ctx.createUser();
  for (const { secretEnv, platform } of apps) process.env[secretEnv] = `${platform}-secret`;
});
afterAll(async () => {
  await ctx?.close();
});

describe.each(apps)('$platform lifecycle callbacks', ({ platform }) => {
  const secret = `${platform}-secret`;

  test('deauthorize removes the account named in a correctly signed request', async () => {
    const accountId = await connectedAccount(platform);
    const res = await postForm(`/api/social/${platform}/deauthorize`, signedRequest({ user_id: accountId }, secret));
    expect(res.status).toBe(200);
    expect(await ctx.prisma.socialAccount.count({ where: { platform, accountId } })).toBe(0);
  });

  test('data deletion removes the account and returns a confirmation', async () => {
    const accountId = await connectedAccount(platform);
    const res = await postForm(`/api/social/${platform}/data-deletion`, signedRequest({ user_id: accountId }, secret));
    expect(res.status).toBe(200);
    expect(res.body.confirmation_code).toMatch(new RegExp(`^${platform}_${accountId}_`));
    expect(res.body.url).toContain(`${platform}_deletion=`);
    expect(await ctx.prisma.socialAccount.count({ where: { platform, accountId } })).toBe(0);
  });

  test('a request signed with another secret changes nothing', async () => {
    const accountId = await connectedAccount(platform);
    const res = await postForm(`/api/social/${platform}/deauthorize`, signedRequest({ user_id: accountId }, 'wrong-secret'));
    expect(res.status).toBe(400);
    expect(await ctx.prisma.socialAccount.count({ where: { platform, accountId } })).toBe(1);
  });
});

test('a callback only touches its own platform', async () => {
  const accountId = await connectedAccount('threads');
  await postForm('/api/social/instagram/deauthorize', signedRequest({ user_id: accountId }, 'instagram-secret'));
  expect(await ctx.prisma.socialAccount.count({ where: { platform: 'threads', accountId } })).toBe(1);
});
