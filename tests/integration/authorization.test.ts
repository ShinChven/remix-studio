// One user must never read or change another user's data. User A creates one
// of everything; user B then calls every API route with A's ids filled in.
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { encrypt } from '../../server/utils/crypto';
import { createTestApp, uid, type TestApp, type TestClient, type TestUser } from '../support/test-app';

let ctx: TestApp;
let alice: TestUser;
let bob: TestUser;
let asAlice: TestClient;
let asBob: TestClient;

/** Appears in every name Alice gives her data, so a leak in any response body is easy to spot. */
const SECRET = `ALICE-SECRET-${crypto.randomUUID()}`;

const ids = {
  project: uid('project'),
  library: uid('library'),
  item: uid('item'),
  campaign: '',
  post: '',
  provider: '',
  conversation: '',
  skill: '',
  socialAccount: '',
};

beforeAll(async () => {
  ctx = await createTestApp();
  alice = await ctx.createUser();
  bob = await ctx.createUser();
  asAlice = ctx.client(alice);
  asBob = ctx.client(bob);

  expect((await asAlice.post('/api/projects', { id: ids.project, name: `Project ${SECRET}` })).status).toBe(201);
  expect((await asAlice.post('/api/libraries', { id: ids.library, name: `Library ${SECRET}`, type: 'text' })).status).toBe(201);
  expect((await asAlice.post(`/api/libraries/${ids.library}/items`, { id: ids.item, content: `Prompt ${SECRET}`, title: `Item ${SECRET}` })).status).toBe(201);

  const campaign = await asAlice.post('/api/campaigns', { name: `Campaign ${SECRET}` });
  expect(campaign.status).toBe(200);
  ids.campaign = campaign.body.id;
  ids.post = (await ctx.prisma.post.create({ data: { campaignId: ids.campaign, userId: alice.id, textContent: `Post ${SECRET}` } })).id;

  const provider = await asAlice.post('/api/providers', { name: `Provider ${SECRET}`, type: 'OpenAI', apiKey: `sk-${SECRET}`, apiUrl: 'http://127.0.0.1:1/v1' });
  expect(provider.status).toBe(201);
  ids.provider = provider.body.id;

  const conversation = await asAlice.post('/api/assistant/conversations', { title: `Chat ${SECRET}` });
  expect(conversation.status).toBe(201);
  ids.conversation = conversation.body.conversation.id;

  const skill = await asAlice.post('/api/assistant/skills', { title: `Skill ${SECRET}`, content: `Skill body ${SECRET}` });
  expect(skill.status).toBe(201);
  ids.skill = skill.body.id ?? skill.body.skill?.id;

  ids.socialAccount = (await ctx.prisma.socialAccount.create({
    data: { userId: alice.id, platform: 'twitter', accountId: uid('acct'), profileName: `Social ${SECRET}`, accessToken: encrypt('token') },
  })).id;
});

afterAll(async () => { await ctx?.close(); });

/** Every row that belongs to Alice, to compare before and after Bob's requests. */
async function snapshotAlice() {
  const userId = alice.id;
  const p = ctx.prisma;
  return {
    user: await p.user.findUnique({ where: { id: userId } }),
    projects: await p.project.findMany({ where: { userId }, orderBy: { id: 'asc' } }),
    jobs: await p.job.findMany({ where: { userId }, orderBy: { id: 'asc' } }),
    libraries: await p.library.findMany({ where: { userId }, orderBy: { id: 'asc' } }),
    libraryItems: await p.libraryItem.findMany({ where: { library: { userId } }, orderBy: { id: 'asc' } }),
    campaigns: await p.campaign.findMany({ where: { userId }, orderBy: { id: 'asc' }, include: { socialAccounts: { select: { id: true } } } }),
    posts: await p.post.findMany({ where: { userId }, orderBy: { id: 'asc' } }),
    providers: await p.provider.findMany({ where: { userId }, orderBy: { id: 'asc' } }),
    conversations: await p.assistantConversation.findMany({ where: { userId }, orderBy: { id: 'asc' } }),
    skills: await p.assistantSkill.findMany({ where: { userId }, orderBy: { id: 'asc' } }),
    socialAccounts: await p.socialAccount.findMany({ where: { userId }, orderBy: { id: 'asc' } }),
  };
}

/** Fills each path parameter with Alice's id for the resource the path is about. */
function fillWithAliceIds(path: string): string {
  const segments = path.split('/');
  return segments.map((segment, index) => {
    if (!segment.startsWith(':')) return segment;
    const parent = segments[index - 1];
    const grand = segments[index - 2];
    switch (parent) {
      case 'projects': return ids.project;
      case 'libraries': return ids.library;
      case 'items': return grand === 'libraries' || segments.includes('libraries') ? ids.item : crypto.randomUUID();
      case 'campaigns': return ids.campaign;
      case 'posts': return ids.post;
      case 'providers': return ids.provider;
      case 'conversations': return ids.conversation;
      case 'skills': return ids.skill;
      case 'accounts':
      case 'social': return ids.socialAccount;
      default: return crypto.randomUUID();
    }
  }).join('/');
}

function routesWithParams() {
  const seen = new Set<string>();
  return ctx.app.routes
    .filter((r) => r.path.startsWith('/api/') && r.path.includes('/:') && r.method !== 'ALL')
    .filter((r) => !r.path.startsWith('/api/admin/')) // Bob is not an admin; covered separately.
    .filter((r) => {
      const key = `${r.method} ${r.path}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

describe("another user's data", () => {
  test('GET routes never return any of it', async () => {
    const leaks: string[] = [];
    for (const route of routesWithParams().filter((r) => r.method === 'GET')) {
      const res = await asBob.get(fillWithAliceIds(route.path));
      if (res.text.includes(SECRET)) leaks.push(`GET ${route.path} -> ${res.status}`);
    }
    expect(leaks).toEqual([]);
  });

  test('list routes show none of it', async () => {
    const lists = ['/api/projects', '/api/libraries', '/api/campaigns', '/api/providers', '/api/assistant/conversations', '/api/assistant/skills', '/api/social/accounts', '/api/data', '/api/trash'];
    for (const path of lists) {
      const res = await asBob.get(path);
      expect(res.text, path).not.toContain(SECRET);
    }
  });

  test('changing routes leave all of it exactly as it was', async () => {
    const before = await snapshotAlice();
    for (const route of routesWithParams().filter((r) => r.method !== 'GET')) {
      await asBob.request(route.method, fillWithAliceIds(route.path), {});
    }
    // Some routes answer 200 to a request about data that is not yours and do
    // nothing; what matters is that nothing of Alice's changed.
    expect(await snapshotAlice()).toEqual(before);
  });

  test("Alice's data is all still there and unchanged afterwards", async () => {
    expect((await asAlice.get(`/api/projects/${ids.project}`)).body).toMatchObject({ name: `Project ${SECRET}` });
    expect((await asAlice.get(`/api/libraries/${ids.library}`)).body).toMatchObject({ name: `Library ${SECRET}` });
    expect(await ctx.prisma.libraryItem.findUnique({ where: { id: ids.item } })).toMatchObject({ content: `Prompt ${SECRET}` });
    expect(await ctx.prisma.campaign.findUnique({ where: { id: ids.campaign } })).toMatchObject({ name: `Campaign ${SECRET}`, userId: alice.id });
    expect(await ctx.prisma.post.findUnique({ where: { id: ids.post } })).toMatchObject({ textContent: `Post ${SECRET}`, userId: alice.id });
    expect(await ctx.prisma.provider.findUnique({ where: { id: ids.provider } })).toMatchObject({ name: `Provider ${SECRET}`, userId: alice.id });
    expect(await ctx.prisma.assistantConversation.findUnique({ where: { id: ids.conversation } })).toMatchObject({ userId: alice.id });
    expect(await ctx.prisma.assistantSkill.findUnique({ where: { id: ids.skill } })).toMatchObject({ title: `Skill ${SECRET}` });
    expect(await ctx.prisma.socialAccount.findUnique({ where: { id: ids.socialAccount } })).toMatchObject({ userId: alice.id, status: 'active' });
  });

  test('creating a project with an id Alice already uses does not take hers over', async () => {
    const res = await asBob.post('/api/projects', { id: ids.project, name: 'Hijacked' });
    expect(res.status).not.toBe(201);
    expect(await ctx.prisma.project.findUnique({ where: { id: ids.project } })).toMatchObject({ userId: alice.id, name: `Project ${SECRET}` });
  });

  test('creating a library with an id Alice already uses does not take hers over', async () => {
    const res = await asBob.post('/api/libraries', { id: ids.library, name: 'Hijacked', type: 'text' });
    expect(res.status).not.toBe(201);
    expect(await ctx.prisma.library.findUnique({ where: { id: ids.library } })).toMatchObject({ userId: alice.id });
  });

  // A linked account is what scheduled posts are published through, so linking
  // Alice's account would let Bob post as her.
  test("a new campaign cannot be linked to Alice's social account", async () => {
    const res = await asBob.post('/api/campaigns', { name: 'Bob campaign', socialAccountIds: [ids.socialAccount] });
    expect(res.status).toBe(400);
    expect(await ctx.prisma.socialAccount.findUnique({ where: { id: ids.socialAccount }, include: { campaigns: true } }))
      .toMatchObject({ campaigns: [] });
  });

  test("an existing campaign cannot be linked to Alice's social account", async () => {
    const own = await asBob.post('/api/campaigns', { name: 'Bob campaign' });
    expect(own.status).toBe(200);
    const res = await asBob.put(`/api/campaigns/${own.body.id}`, { socialAccountIds: [ids.socialAccount] });
    expect(res.status).toBe(400);
    const linked = await ctx.prisma.campaign.findUnique({ where: { id: own.body.id }, include: { socialAccounts: true } });
    expect(linked?.socialAccounts).toEqual([]);
  });

  test('a campaign can still be linked to your own social account', async () => {
    const mine = await ctx.prisma.socialAccount.create({
      data: { userId: bob.id, platform: 'twitter', accountId: uid('acct'), profileName: 'Bob social', accessToken: encrypt('token') },
    });
    const created = await asBob.post('/api/campaigns', { name: 'Bob linked', socialAccountIds: [mine.id] });
    expect(created.status).toBe(200);
    expect(created.body.socialAccounts.map((a: { id: string }) => a.id)).toEqual([mine.id]);
    const updated = await asBob.put(`/api/campaigns/${created.body.id}`, { socialAccountIds: [] });
    expect(updated.status).toBe(200);
    expect(updated.body.socialAccounts).toEqual([]);
  });
});

describe('admin routes', () => {
  test('a regular user is refused every admin route', async () => {
    const allowed: string[] = [];
    const seen = new Set<string>();
    for (const route of ctx.app.routes.filter((r) => r.path.startsWith('/api/admin/') && r.method !== 'ALL')) {
      const key = `${route.method} ${route.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const res = await asBob.request(route.method, fillWithAliceIds(route.path).replace(/\/users\/[^/]+/, `/users/${alice.id}`), route.method === 'GET' ? undefined : {});
      if (res.status !== 403) allowed.push(`${key} -> ${res.status}`);
    }
    expect(allowed).toEqual([]);
  });

  test('an admin can list users', async () => {
    const admin = await ctx.createUser({ role: 'admin' });
    const res = await ctx.client(admin).get('/api/admin/users');
    expect(res.status).toBe(200);
    expect(res.text).toContain(alice.email);
  });
});
