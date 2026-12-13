// Ultra HDR gain maps are stored files: making one must fit the storage limit.
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { UltraHdrQueue, hdrOptGainMapKey, hdrRawGainMapKey } from '../../server/queue/ultra-hdr-queue';
import { checkStorageLimit } from '../../server/utils/storage-check';
import { createTestApp, uid, type TestApp, type TestUser } from '../support/test-app';

// The quota check is what is under test, not the native encoder, which CI
// does not build: a gain map here is a fixed-size stand-in.
vi.mock('../../server/services/ultra-hdr/engine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../server/services/ultra-hdr/engine')>()),
  generateGainMapFromBuffer: async () => ({ gainMapBuffer: Buffer.alloc(4096, 1), metadata: {} }),
}));

let ctx: TestApp;
let user: TestUser;
let queue: UltraHdrQueue;

beforeAll(async () => {
  ctx = await createTestApp();
  user = await ctx.createUser();
  queue = new UltraHdrQueue(ctx.prisma, ctx.storage, undefined, {}, (userId, incomingBytes) =>
    checkStorageLimit(userId, incomingBytes, ctx.userRepository, ctx.storage, ctx.exportStorage, ctx.repository));
  queue.stop();
});
afterAll(async () => { await ctx?.close(); });

/** An album image with its HDR row claimed for a run, as the queue leaves it. */
async function claimedHdrItem() {
  const projectId = uid('proj');
  await ctx.prisma.project.create({ data: { id: projectId, userId: user.id, name: 'HDR quota', type: 'image' } });
  const raw = await sharp({ create: { width: 96, height: 64, channels: 3, background: { r: 200, g: 120, b: 40 } } }).jpeg().toBuffer();
  const opt = await sharp(raw).resize(48, 32).jpeg().toBuffer();
  const itemId = uid('item');
  const keys = { raw: `${user.id}/${projectId}/${itemId}.jpg`, opt: `${user.id}/${projectId}/${itemId}.opt.jpg` };
  await ctx.storage.save(keys.raw, raw, 'image/jpeg');
  await ctx.storage.save(keys.opt, opt, 'image/jpeg');
  await ctx.prisma.albumItem.create({
    data: {
      id: itemId, projectId, userId: user.id, prompt: itemId, format: 'jpeg',
      imageUrl: keys.raw, optimizedUrl: keys.opt, size: BigInt(raw.length), optimizedSize: BigInt(opt.length),
    },
  });
  const hdr = await ctx.prisma.albumItemHdr.create({
    data: { albumItemId: itemId, projectId, userId: user.id, preset: 'cinema_natural', paramsHash: 'h', status: 'processing' },
  });
  return { itemId, hdrId: hdr.id };
}

async function setLimitToCurrentUsage(extra: number) {
  const { currentUsage } = await checkStorageLimit(user.id, 0, ctx.userRepository, ctx.storage, ctx.exportStorage, ctx.repository);
  await ctx.prisma.user.update({ where: { id: user.id }, data: { storageLimit: BigInt(currentUsage + extra) } });
}

const runTask = (hdrId: string) => (queue as any).runTask(hdrId) as Promise<void>;

describe('making a gain map', () => {
  test('stores it when it fits the storage limit', async () => {
    await setLimitToCurrentUsage(10 * 1024 * 1024);
    const { itemId, hdrId } = await claimedHdrItem();

    await runTask(hdrId);

    const row = await ctx.prisma.albumItemHdr.findUniqueOrThrow({ where: { id: hdrId } });
    expect(row.status).toBe('ready');
    expect(await ctx.storage.exists(hdrRawGainMapKey(user.id, itemId))).toBe(true);
    expect(await ctx.storage.exists(hdrOptGainMapKey(user.id, itemId))).toBe(true);
  });

  test('fails without writing a file when it would pass the storage limit', async () => {
    const { itemId, hdrId } = await claimedHdrItem();
    await setLimitToCurrentUsage(1);

    await runTask(hdrId);

    const row = await ctx.prisma.albumItemHdr.findUniqueOrThrow({ where: { id: hdrId } });
    expect(row.status).toBe('failed');
    expect(row.error).toMatch(/Storage quota exceeded/);
    expect(row.gainMapKey).toBeNull();
    expect(await ctx.storage.exists(hdrRawGainMapKey(user.id, itemId))).toBe(false);
    expect(await ctx.storage.exists(hdrOptGainMapKey(user.id, itemId))).toBe(false);
  });
});
