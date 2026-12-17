// An agent's album-to-campaign run through the MCP tools: look over an album,
// try a watermark, turn chosen images into multi-media posts, and export them
// as watermarked Ultra HDR. Runs against the real database and S3 server.
import sharp from 'sharp';
import yauzl from 'yauzl';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { createAssistantToolDefinitions, type AssistantToolDefinition } from '../../server/mcp/tool-definitions';
import { createTestApp, uid, type TestApp, type TestUser } from '../support/test-app';

// CI does not build the native Ultra HDR programs, so the gain map is a fixed
// grey stand-in at half size and packaging hands back what it was given.
const engine = vi.hoisted(() => ({
  packageUltraHdrBuffer: null as any,
}));
vi.mock('../../server/services/ultra-hdr/engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../server/services/ultra-hdr/engine')>();
  const sharpModule = (await import('sharp')).default;
  const { vi: vitest } = await import('vitest');
  engine.packageUltraHdrBuffer = vitest.fn(async (base: Buffer) => base);
  return {
    ...actual,
    generateGainMapFromBuffer: async (source: Buffer) => {
      const meta = await sharpModule(source).metadata();
      const gainMapBuffer = await sharpModule({
        create: { width: Math.round(meta.width! / 2), height: Math.round(meta.height! / 2), channels: 3, background: { r: 210, g: 210, b: 210 } },
      }).toColourspace('b-w').jpeg({ quality: 100 }).toBuffer();
      return { gainMapBuffer, metadata: { version: '1.0', maxContentBoost: 4 } };
    },
    packageUltraHdrBuffer: (...args: unknown[]) => engine.packageUltraHdrBuffer(...args),
  };
});

let ctx: TestApp;
let user: TestUser;
let tools: Map<string, AssistantToolDefinition>;
let projectId: string;
let campaignId: string;
const itemIds: string[] = [];

const ONE_OFF = { text: 'AGENT MARK', position: 'center' as const, fontSize: 72, opacity: 1, color: '#ff0000' };

async function call(name: string, input: Record<string, unknown>) {
  const tool = tools.get(name);
  if (!tool) throw new Error(`No tool ${name}`);
  // Fill zod defaults the way the MCP transport does.
  const { z } = await import('zod');
  const parsed = z.object(tool.inputSchema).parse(input);
  const result = await tool.handler(user.id, parsed);
  return { ...result, json: JSON.parse(result.text) };
}

/** Pixel stats of a region. sharp's stats() reads the input, not the pipeline, so the crop is made first. */
async function regionStats(buffer: Buffer, region: { left: number; top: number; width: number; height: number }) {
  return sharp(await sharp(buffer).extract(region).toBuffer()).stats();
}

function readZipEntries(buffer: Buffer): Promise<Map<string, Buffer>> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (error, zip) => {
      if (error || !zip) return reject(error);
      const entries = new Map<string, Buffer>();
      zip.on('entry', (entry: yauzl.Entry) => {
        zip.openReadStream(entry, (streamError, stream) => {
          if (streamError || !stream) return reject(streamError);
          const chunks: Buffer[] = [];
          stream.on('data', (chunk: Buffer) => chunks.push(chunk));
          stream.on('end', () => {
            entries.set(entry.fileName, Buffer.concat(chunks));
            zip.readEntry();
          });
        });
      });
      zip.on('end', () => resolve(entries));
      zip.on('error', reject);
      zip.readEntry();
    });
  });
}

beforeAll(async () => {
  ctx = await createTestApp();
  user = await ctx.createUser();
  ctx.toolDeps.exportManager.startWorkerLoop();
  tools = new Map(createAssistantToolDefinitions(ctx.toolDeps).map((tool) => [tool.name, tool]));

  projectId = uid('proj');
  await ctx.prisma.project.create({ data: { id: projectId, userId: user.id, name: 'Agent album', type: 'image' } });
  const colours = [{ r: 30, g: 60, b: 120 }, { r: 120, g: 160, b: 60 }, { r: 90, g: 40, b: 40 }];
  for (const [index, background] of colours.entries()) {
    const id = uid('item');
    const raw = await sharp({ create: { width: 1200, height: 800, channels: 3, background } }).jpeg({ quality: 95 }).toBuffer();
    const opt = await sharp(raw).resize(600, 400).jpeg().toBuffer();
    const thumb = await sharp(raw).resize(300, 200).jpeg().toBuffer();
    const base = `${user.id}/${projectId}/${id}`;
    await Promise.all([
      ctx.storage.save(`${base}.jpg`, raw, 'image/jpeg'),
      ctx.storage.save(`${base}.opt.jpg`, opt, 'image/jpeg'),
      ctx.storage.save(`${base}.thumb.jpg`, thumb, 'image/jpeg'),
    ]);
    await ctx.prisma.albumItem.create({
      data: {
        id, projectId, userId: user.id, prompt: `colour ${index + 1}`, format: 'jpeg', aspectRatio: '3:2',
        imageUrl: `${base}.jpg`, optimizedUrl: `${base}.opt.jpg`, thumbnailUrl: `${base}.thumb.jpg`,
        size: raw.length, optimizedSize: opt.length, thumbnailSize: thumb.length, createdAt: new Date(Date.now() + index),
      } as any,
    });
    itemIds.push(id);
  }

  campaignId = uid('camp');
  await ctx.prisma.campaign.create({ data: { id: campaignId, userId: user.id, name: 'Agent campaign' } as any });
}, 120_000);

afterAll(async () => {
  await ctx?.close();
});

describe('looking and previewing', () => {
  test('get_watermark_settings reports no saved watermark yet', async () => {
    const { json } = await call('get_watermark_settings', {});
    expect(json.saved.enabled).toBe(false);
  });

  test('view_album_items returns one numbered contact sheet for the album', async () => {
    const result = await call('view_album_items', { project_id: projectId });
    expect(result.images).toHaveLength(1);
    expect(result.json.sheets[0].items.map((item: any) => item.number)).toEqual([1, 2, 3]);
    expect(new Set(result.json.sheets[0].items.map((item: any) => item.itemId))).toEqual(new Set(itemIds));
  });

  test('view_album_items "full" shows chosen items on their own, in order', async () => {
    const result = await call('view_album_items', { project_id: projectId, item_ids: [itemIds[2], itemIds[0]], layout: 'full' });
    expect(result.images).toHaveLength(2);
    expect(result.json.items.map((item: any) => item.itemId)).toEqual([itemIds[2], itemIds[0]]);
  });

  test('preview_watermark draws one-off settings and saves nothing', async () => {
    const before = await ctx.prisma.postWatermarkSetting.count({ where: { userId: user.id } });
    const result = await call('preview_watermark', { projectId, items: [{ itemId: itemIds[0] }], watermarkSettings: ONE_OFF });
    expect(result.isError).toBeFalsy();
    expect(result.images).toHaveLength(1);
    expect(result.json.previews[0]).toMatchObject({ imageIndex: 1, width: 1200, height: 800 });

    const preview = Buffer.from(result.images![0].base64, 'base64');
    const centre = await regionStats(preview, { left: 412, top: 322, width: 200, height: 36 });
    expect(centre.channels[0].max).toBeGreaterThan(200); // red text over a blue image
    expect(await ctx.prisma.postWatermarkSetting.count({ where: { userId: user.id } })).toBe(before);
  });

  test('preview_watermark with no saved watermark says so', async () => {
    const result = await call('preview_watermark', { projectId, items: [{ itemId: itemIds[0] }] });
    expect(result.isError).toBe(true);
  });
});

describe('creating posts', () => {
  test('create_posts_from_album_items makes multi-media drafts with the watermark drawn in', async () => {
    const result = await call('create_posts_from_album_items', {
      campaignId,
      projectId,
      watermarkSettings: ONE_OFF,
      posts: [
        { text: 'three of them', media: itemIds.map((itemId) => ({ itemId })) },
        { text: 'just one', aiGenerated: false, media: [{ itemId: itemIds[1] }] },
      ],
      wait_seconds: 60,
    });
    expect(result.isError).toBeFalsy();
    expect(result.json).toMatchObject({ status: 'completed', created: 2, failed: 0 });

    const [first, second] = result.json.posts;
    const media = await ctx.prisma.postMedia.findMany({ where: { postId: first.postId }, orderBy: { position: 'asc' } });
    expect(media.map((m) => [m.position, m.status, m.type])).toEqual([[0, 'ready', 'image'], [1, 'ready', 'image'], [2, 'ready', 'image']]);
    expect(media.every((m) => m.sourceUrl.startsWith(`campaigns/${campaignId}/posts/${first.postId}/media/`))).toBe(true);
    expect(first.watermarked).toBe(3);

    const stored = await ctx.storage.read(media[0].sourceUrl);
    const centre = await regionStats(stored, { left: 450, top: 370, width: 300, height: 60 });
    expect(centre.channels[0].max).toBeGreaterThan(200);

    const post2 = await ctx.prisma.post.findUnique({ where: { id: second.postId } });
    expect(post2).toMatchObject({ textContent: 'just one', aiGenerated: false, status: 'draft' });
  });

  test('an unknown item fails the call before anything is made', async () => {
    const before = await ctx.prisma.post.count({ where: { campaignId } });
    const result = await call('create_posts_from_album_items', {
      campaignId, projectId, posts: [{ media: [{ itemId: itemIds[0] }, { itemId: 'no-such-item' }] }],
    });
    expect(result.isError).toBe(true);
    expect(await ctx.prisma.post.count({ where: { campaignId } })).toBe(before);
  });

  test('add_media_to_post appends an album item, ready at once', async () => {
    const post = await ctx.prisma.post.findFirst({ where: { campaignId, textContent: 'just one' } });
    const result = await call('add_media_to_post', { postId: post!.id, source: { projectId, itemId: itemIds[2] }, watermark: 'none' });
    expect(result.isError).toBeFalsy();
    expect(result.json).toMatchObject({ status: 'ready', position: 1, watermarked: false });
  });

  test('the web batch create still makes one post per item on the same queue', async () => {
    const client = ctx.client(user);
    const started = await client.post(`/api/campaigns/${campaignId}/posts/batch-create`, {
      items: [{ kind: 'import', itemId: 'web-1', source: { kind: 'album', projectId, itemId: itemIds[0] }, content: 'from the web' }],
    });
    expect(started.status).toBe(202);
    let batch = started.body;
    for (let i = 0; i < 50 && batch.status !== 'completed' && batch.status !== 'failed'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      batch = (await client.get(`/api/campaigns/${campaignId}/posts/batch-create/${started.body.batchId}`)).body;
    }
    expect(batch.status).toBe('completed');
    expect(batch.results[0]).toMatchObject({ ok: true, itemId: 'web-1' });
    expect(batch.results[0].postId).toBeTruthy();
  });
});

describe('exporting', () => {
  test('export_album_hdr with a watermark packages a marked base and a marked gain map', async () => {
    engine.packageUltraHdrBuffer.mockClear();
    const result = await call('export_album_hdr', { projectId, itemIds: [itemIds[0], itemIds[1]], watermarkSettings: ONE_OFF });
    expect(result.isError).toBeFalsy();
    expect(result.json.watermarked).toBe(true);

    let task = await ctx.toolDeps.exportManager.getTask(user.id, result.json.taskId);
    for (let i = 0; i < 100 && task && task.status !== 'completed' && task.status !== 'failed'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      task = await ctx.toolDeps.exportManager.getTask(user.id, result.json.taskId);
    }
    expect(task?.status).toBe('completed');

    expect(engine.packageUltraHdrBuffer).toHaveBeenCalledTimes(2);
    for (const [base, gainMap] of engine.packageUltraHdrBuffer.mock.calls as [Buffer, Buffer][]) {
      const baseCentre = await regionStats(base, { left: 450, top: 370, width: 300, height: 60 });
      expect(baseCentre.channels[0].max).toBeGreaterThan(200);
      const gainMeta = await sharp(gainMap).metadata();
      expect([gainMeta.width, gainMeta.height]).toEqual([600, 400]);
      const gainCentre = await regionStats(gainMap, { left: 225, top: 185, width: 150, height: 30 });
      const gainCorner = await regionStats(gainMap, { left: 0, top: 0, width: 60, height: 60 });
      expect(gainCentre.channels[0].min).toBeLessThan(40);
      expect(gainCorner.channels[0].mean).toBeGreaterThan(200);
    }

    const zip = await readZipEntries(await ctx.exportStorage.read(task!.s3Key!));
    expect([...zip.keys()].filter((name) => name.endsWith('.jpg'))).toHaveLength(2);
  });
});
