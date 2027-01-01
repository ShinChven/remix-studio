// Each send of a campaign post reaches each account once, however many workers
// and manual sends overlap. The platform is a stand-in that counts its posts.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { PostAlreadySendingError, PostManager } from '../../server/queue/post-manager';
import { SocialChannelFactory } from '../../server/services/social';
import { UncertainPublishError } from '../../server/services/social/publish-request';
import { createTestApp, uid, type TestApp, type TestUser } from '../support/test-app';

let ctx: TestApp;
let user: TestUser;
/** Two separate workers, as two server processes would have. */
let first: any;
let second: any;
const publish = vi.fn();

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeAll(async () => {
  ctx = await createTestApp();
  user = await ctx.createUser();
  first = new PostManager(ctx.prisma, ctx.storage);
  second = new PostManager(ctx.prisma, ctx.storage);
});
afterAll(async () => { await ctx?.close(); });

beforeEach(() => {
  publish.mockReset();
  publish.mockImplementation(async () => {
    await wait(100);
    return { externalId: uid('remote') };
  });
  vi.spyOn(SocialChannelFactory, 'getChannel').mockReturnValue({
    selectMedia: (items: any[]) => items,
    publish,
  } as any);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await ctx.prisma.campaign.deleteMany({ where: { userId: user.id } });
});

async function createPost(data: Record<string, unknown> = {}) {
  const campaign = await ctx.prisma.campaign.create({
    data: {
      userId: user.id,
      name: uid('campaign'),
      status: 'active',
      socialAccounts: {
        create: [{ userId: user.id, platform: 'twitter', accountId: uid('account'), profileName: 'Test', accessToken: 'token' }],
      },
    },
  });
  return ctx.prisma.post.create({
    data: { userId: user.id, campaignId: campaign.id, textContent: 'Hello', status: 'draft', ...data },
  });
}

const due = () => ({ status: 'scheduled', scheduledAt: new Date(Date.now() - 1000) });
const executionsOf = (postId: string) => ctx.prisma.postExecution.findMany({ where: { postId } });
const statusOf = async (postId: string) => (await ctx.prisma.post.findUniqueOrThrow({ where: { id: postId } })).status;
/** Makes waiting retries due now. */
const skipBackoff = (postId: string) => ctx.prisma.postExecution.updateMany({
  where: { postId, status: 'pending' },
  data: { nextAttemptAt: new Date(Date.now() - 1000) },
});

test('two workers fan a due post out once', async () => {
  const post = await createPost(due());
  await Promise.all([first.fanOutPost(post.id, 'scheduled'), second.fanOutPost(post.id, 'scheduled')]);
  expect(await executionsOf(post.id)).toHaveLength(1);
});

test('two workers holding the same execution publish it once', async () => {
  const post = await createPost(due());
  const { executions: [execution] } = await first.fanOutPost(post.id, 'scheduled');
  const claimed = await Promise.all([first.executePost(execution), second.executePost(execution)]);
  expect(claimed.sort()).toEqual([false, true]);
  expect(publish).toHaveBeenCalledTimes(1);
});

test('the queue leaves a manual send to the request running it', async () => {
  const post = await createPost(due());
  const sending = first.fanOutAndExecute(post.id);
  await vi.waitFor(async () => expect(await executionsOf(post.id)).toHaveLength(1));
  await Promise.all([second.fanOutPosts(), second.processExecutions()]);
  expect((await sending).results).toMatchObject([{ ok: true }]);
  await second.fanOutPosts();
  await second.processExecutions();
  expect(publish).toHaveBeenCalledTimes(1);
  expect(await statusOf(post.id)).toBe('completed');
});

test('a second Send Now is refused while the first is running', async () => {
  const post = await createPost();
  const sends = await Promise.allSettled([first.fanOutAndExecute(post.id), second.fanOutAndExecute(post.id)]);
  expect(sends.map((send) => send.status).sort()).toEqual(['fulfilled', 'rejected']);
  expect((sends.find((send) => send.status === 'rejected') as PromiseRejectedResult).reason).toBeInstanceOf(PostAlreadySendingError);
  expect(publish).toHaveBeenCalledTimes(1);
});

test('a finished post can be sent again on purpose', async () => {
  const post = await createPost();
  await first.fanOutAndExecute(post.id);
  await first.fanOutAndExecute(post.id);
  expect(publish).toHaveBeenCalledTimes(2);
});

test('a failed Send Now stays queued until its retry, and cannot be sent over it', async () => {
  const post = await createPost();
  publish.mockRejectedValueOnce(new Error('429 rate limited'));
  const { results } = await first.fanOutAndExecute(post.id);
  expect(results).toMatchObject([{ ok: false, error: expect.stringContaining('tried again automatically') }]);
  expect(await statusOf(post.id)).toBe('queued');

  const refused = await ctx.client(user).post(`/api/posts/${post.id}/send`, {});
  expect(refused.status).toBe(409);

  await skipBackoff(post.id);
  await second.processExecutions();
  expect(publish).toHaveBeenCalledTimes(2);
  expect(await statusOf(post.id)).toBe('completed');
});

test('an unconfirmed publish is not tried again', async () => {
  const post = await createPost();
  publish.mockRejectedValueOnce(new UncertainPublishError('X', 'HTTP 503'));
  const { results } = await first.fanOutAndExecute(post.id);
  expect(results).toMatchObject([{ ok: false, error: expect.stringContaining('may already be live') }]);
  expect(await statusOf(post.id)).toBe('failed');
  await second.processExecutions();
  expect(publish).toHaveBeenCalledTimes(1);
});

test('a published post that could not be saved is not put back in the queue', async () => {
  const post = await createPost(due());
  const { executions: [execution] } = await first.fanOutPost(post.id, 'scheduled');
  const update = vi.spyOn(ctx.prisma.postExecution, 'update').mockRejectedValueOnce(new Error('connection lost'));
  await first.executePost(execution);
  expect(update).toHaveBeenCalledTimes(2);
  expect(publish).toHaveBeenCalledTimes(1);
  expect(await executionsOf(post.id)).toMatchObject([{ status: 'posted' }]);
});

test('a send cut off by a restart is settled without publishing again', async () => {
  const post = await createPost(due());
  const { executions: [execution] } = await first.fanOutPost(post.id, 'scheduled');
  await ctx.prisma.postExecution.update({
    where: { id: execution.id },
    data: { status: 'publishing', attempts: 1, lastAttemptAt: new Date(Date.now() - 2 * 60 * 60 * 1000) },
  });
  await second.processExecutions();
  expect(publish).not.toHaveBeenCalled();
  expect(await executionsOf(post.id)).toMatchObject([{ status: 'failed', errorMsg: expect.stringContaining('may already be live') }]);
  expect(await statusOf(post.id)).toBe('failed');
});
