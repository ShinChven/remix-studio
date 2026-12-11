// Removing album originals: which items qualify, what each row and file becomes,
// and every stored reference that follows the kept copy.
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createTestApp, uid, type TestApp, type TestClient, type TestUser } from '../support/test-app';

let ctx: TestApp;
let user: TestUser;
let api: TestClient;

beforeAll(async () => {
  ctx = await createTestApp();
  user = await ctx.createUser();
  api = ctx.client(user);
});
afterAll(async () => { await ctx?.close(); });

async function image(format: 'png' | 'jpeg', options: { alpha?: number; seed?: number } = {}): Promise<Buffer> {
  const { alpha, seed = 0 } = options;
  const base = sharp({
    create: {
      width: 96,
      height: 64,
      channels: alpha === undefined ? 3 : 4,
      background: alpha === undefined ? { r: 20 + seed, g: 120, b: 60 } : { r: 20 + seed, g: 120, b: 60, alpha },
    },
  });
  return format === 'png' ? base.png().toBuffer() : base.jpeg({ quality: 100 }).toBuffer();
}

async function createProject() {
  const id = uid('proj');
  await ctx.prisma.project.create({ data: { id, userId: user.id, name: `Purge ${id.slice(-4)}`, type: 'image' } });
  return id;
}

/** One stored image item: its original, optionally its optimized copy, and a thumbnail. */
async function seedImage(projectId: string, name: string, raw: Buffer, ext: 'png' | 'jpg', options: { opt?: Buffer | null; jobStatus?: string } = {}) {
  const dir = `${user.id}/${projectId}`;
  const keys = { raw: `${dir}/${name}.${ext}`, opt: `${dir}/${name}.opt.jpg`, thumb: `${dir}/${name}.thumb.jpg` };
  const opt = options.opt === undefined ? await image('jpeg', { seed: name.length }) : options.opt;
  await ctx.storage.save(keys.raw, raw, ext === 'png' ? 'image/png' : 'image/jpeg');
  if (opt) await ctx.storage.save(keys.opt, opt, 'image/jpeg');
  await ctx.storage.save(keys.thumb, Buffer.from(`thumb:${name}`), 'image/jpeg');
  const job = await ctx.prisma.job.create({
    data: {
      projectId, userId: user.id, prompt: name, status: options.jobStatus ?? 'completed',
      imageUrl: keys.raw, thumbnailUrl: keys.thumb, optimizedUrl: opt ? keys.opt : null,
      size: BigInt(raw.length), optimizedSize: opt ? BigInt(opt.length) : null,
    },
  });
  const item = await ctx.prisma.albumItem.create({
    data: {
      projectId, userId: user.id, jobId: job.id, prompt: name, format: ext === 'png' ? 'png' : 'jpeg', quality: '4K',
      imageUrl: keys.raw, thumbnailUrl: keys.thumb, optimizedUrl: opt ? keys.opt : null,
      size: BigInt(raw.length), optimizedSize: opt ? BigInt(opt.length) : null, thumbnailSize: BigInt(10),
    },
  });
  return { keys, raw, opt, job, item };
}

async function seedAlbum(projectId: string) {
  const opaque = await seedImage(projectId, 'opaque', await image('png', { alpha: 1 }), 'png');
  const jpeg = await seedImage(projectId, 'photo', await image('jpeg', { seed: 5 }), 'jpg');
  const transparent = await seedImage(projectId, 'cutout', await image('png', { alpha: 0.4 }), 'png');
  const drafted = await seedImage(projectId, 'drafted', await image('png', { seed: 9 }), 'png');
  const legacy = await seedImage(projectId, 'legacy', await image('png', { seed: 30 }), 'png', { opt: null });

  const dir = `${user.id}/${projectId}`;
  await ctx.storage.save(`${dir}/clip.mp4`, Buffer.from('video'), 'video/mp4');
  const video = await ctx.prisma.albumItem.create({
    data: { projectId, userId: user.id, prompt: 'clip', format: 'mp4', imageUrl: `${dir}/clip.mp4`, size: BigInt(5) },
  });
  // A text result that was made from the opaque image.
  const text = await ctx.prisma.albumItem.create({
    data: { projectId, userId: user.id, prompt: 'describe', textContent: 'words', imageContexts: [opaque.keys.raw] },
  });

  // A draft still reads one original; a finished job and the workflow read another.
  const draft = await ctx.prisma.job.create({
    data: { projectId, userId: user.id, prompt: 'next', status: 'draft', imageContexts: [drafted.keys.raw] },
  });
  const consumer = await ctx.prisma.job.create({
    data: {
      projectId, userId: user.id, prompt: 'remix', status: 'completed',
      imageContexts: [opaque.keys.raw],
      workflowSnapshot: [{ id: 'step', type: 'image', value: opaque.keys.raw, optimizedUrl: opaque.keys.opt, order: 0 }],
    },
  });
  const workflow = await ctx.prisma.workflowItem.create({
    data: { projectId, type: 'image', value: opaque.keys.raw, optimizedUrl: opaque.keys.opt, thumbnailUrl: opaque.keys.thumb, order: 0 },
  });
  return { opaque, jpeg, transparent, drafted, legacy, video, text, draft, consumer, workflow };
}

describe('album raw purge', () => {
  test('previews what would go, then keeps each image as one JPEG and repoints everything at it', async () => {
    const projectId = await createProject();
    const seed = await seedAlbum(projectId);

    const preview = await api.post(`/api/projects/${projectId}/album/purge-raw/preview`, { all: true });
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({
      eligible: 4,
      skipped: { in_use: 1, not_image: 2 },
      exportInProgress: false,
      latestBundle: null,
    });
    expect(preview.body.savedBytes).toBe(
      seed.opaque.raw.length + seed.jpeg.raw.length + seed.transparent.raw.length + seed.legacy.raw.length,
    );

    // A finished bundle that reached Drive shows up; a running export blocks the purge.
    const bundle = await ctx.prisma.exportTask.create({
      data: { userId: user.id, projectId, status: 'completed', data: { sourceType: 'project-bundle' } },
    });
    await ctx.prisma.deliveryTask.create({ data: { userId: user.id, exportTaskId: bundle.id, destination: 'drive', status: 'completed' } });
    const running = await ctx.prisma.exportTask.create({ data: { userId: user.id, projectId, status: 'processing' } });
    const blockedPreview = await api.post(`/api/projects/${projectId}/album/purge-raw/preview`, { all: true });
    expect(blockedPreview.body).toMatchObject({ exportInProgress: true, latestBundle: { savedToDrive: true } });
    const blocked = await api.post(`/api/projects/${projectId}/album/purge-raw`, { all: true });
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('export_in_progress');
    expect(await ctx.storage.exists(seed.opaque.keys.raw)).toBe(true);
    await ctx.prisma.exportTask.delete({ where: { id: running.id } });

    const res = await api.post(`/api/projects/${projectId}/album/purge-raw`, { all: true });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ purged: 3, failed: 0, skipped: { in_use: 1, not_image: 2, transparent: 1 } });

    // PNG original: becomes <name>.jpg holding the optimized bytes.
    const dir = `${user.id}/${projectId}`;
    const opaqueJpg = `${dir}/opaque.jpg`;
    const opaque = await ctx.prisma.albumItem.findUniqueOrThrow({ where: { id: seed.opaque.item.id } });
    expect(opaque).toMatchObject({ imageUrl: opaqueJpg, optimizedUrl: null, optimizedSize: null, format: 'jpeg', thumbnailUrl: seed.opaque.keys.thumb });
    expect(Number(opaque.size)).toBe(seed.opaque.opt!.length);
    expect(opaque.rawPurgedAt).not.toBeNull();
    expect((await ctx.storage.read(opaqueJpg)).equals(seed.opaque.opt!)).toBe(true);
    expect(await ctx.storage.exists(seed.opaque.keys.raw)).toBe(false);
    expect(await ctx.storage.exists(seed.opaque.keys.opt)).toBe(false);
    expect(await ctx.storage.exists(seed.opaque.keys.thumb)).toBe(true);
    expect(await ctx.prisma.job.findUniqueOrThrow({ where: { id: seed.opaque.job.id } })).toMatchObject({ imageUrl: opaqueJpg, optimizedUrl: opaqueJpg });

    // Everything that named the old PNG or its optimized copy now names the JPEG.
    const consumer = await ctx.prisma.job.findUniqueOrThrow({ where: { id: seed.consumer.id } });
    expect(consumer.imageContexts).toEqual([opaqueJpg]);
    expect((consumer.workflowSnapshot as any[])[0]).toMatchObject({ value: opaqueJpg, optimizedUrl: opaqueJpg });
    expect(await ctx.prisma.workflowItem.findUniqueOrThrow({ where: { id: seed.workflow.id } }))
      .toMatchObject({ value: opaqueJpg, optimizedUrl: opaqueJpg, thumbnailUrl: seed.opaque.keys.thumb });
    expect((await ctx.prisma.albumItem.findUniqueOrThrow({ where: { id: seed.text.id } })).imageContexts).toEqual([opaqueJpg]);

    // JPEG original: the optimized copy takes its place under the same key.
    const jpeg = await ctx.prisma.albumItem.findUniqueOrThrow({ where: { id: seed.jpeg.item.id } });
    expect(jpeg).toMatchObject({ imageUrl: seed.jpeg.keys.raw, optimizedUrl: null });
    expect((await ctx.storage.read(seed.jpeg.keys.raw)).equals(seed.jpeg.opt!)).toBe(true);
    expect(await ctx.storage.exists(seed.jpeg.keys.opt)).toBe(false);

    // No optimized copy on record: one is made from the original.
    const legacyJpg = `${dir}/legacy.jpg`;
    const legacy = await ctx.prisma.albumItem.findUniqueOrThrow({ where: { id: seed.legacy.item.id } });
    expect(legacy).toMatchObject({ imageUrl: legacyJpg, format: 'jpeg' });
    const legacyBytes = await ctx.storage.read(legacyJpg);
    expect(Number(legacy.size)).toBe(legacyBytes.length);
    expect((await sharp(legacyBytes).metadata()).format).toBe('jpeg');
    expect(await ctx.storage.exists(seed.legacy.keys.raw)).toBe(false);

    // Kept: the transparent PNG and the one a draft reads.
    for (const kept of [seed.transparent, seed.drafted]) {
      const row = await ctx.prisma.albumItem.findUniqueOrThrow({ where: { id: kept.item.id } });
      expect(row).toMatchObject({ imageUrl: kept.keys.raw, optimizedUrl: kept.keys.opt, rawPurgedAt: null });
      expect(await ctx.storage.exists(kept.keys.raw)).toBe(true);
      expect(await ctx.storage.exists(kept.keys.opt)).toBe(true);
    }
    expect((await ctx.prisma.job.findUniqueOrThrow({ where: { id: seed.draft.id } })).imageContexts).toEqual([seed.drafted.keys.raw]);

    expect(res.body.savedBytes).toBe(seed.opaque.raw.length + seed.jpeg.raw.length + seed.legacy.raw.length - legacyBytes.length);

    // The album and the open API both say so.
    const page = await api.get(`/api/projects/${projectId}/album?limit=50`);
    const listed = page.body.items.find((item: any) => item.id === seed.opaque.item.id);
    expect(listed.rawPurgedAt).toEqual(expect.any(Number));

    // A second run finds nothing left to do.
    const again = await api.post(`/api/projects/${projectId}/album/purge-raw`, { all: true });
    expect(again.body).toMatchObject({ purged: 0, skipped: { already_purged: 3 } });
  });

  test('purges only the chosen items, leaves a JPEG name that is taken, and survives a trash round trip', async () => {
    const projectId = await createProject();
    const chosen = await seedImage(projectId, 'chosen', await image('png', { seed: 1 }), 'png');
    const other = await seedImage(projectId, 'other', await image('png', { seed: 2 }), 'png');
    const taken = await seedImage(projectId, 'taken', await image('png', { seed: 3 }), 'png');
    await ctx.storage.save(`${user.id}/${projectId}/taken.jpg`, Buffer.from('someone else'), 'image/jpeg');

    const res = await api.post(`/api/projects/${projectId}/album/purge-raw`, { itemIds: [chosen.item.id, taken.item.id] });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ purged: 1, skipped: { name_taken: 1 } });
    expect((await ctx.prisma.albumItem.findUniqueOrThrow({ where: { id: other.item.id } })).rawPurgedAt).toBeNull();
    expect((await ctx.prisma.albumItem.findUniqueOrThrow({ where: { id: taken.item.id } })).imageUrl).toBe(taken.keys.raw);
    expect((await ctx.storage.read(`${user.id}/${projectId}/taken.jpg`)).toString()).toBe('someone else');

    const missing = await api.post(`/api/projects/${projectId}/album/purge-raw`, { itemIds: ['nope'] });
    expect(missing.status).toBe(404);

    await ctx.repository.moveToTrash(user.id, projectId, chosen.item.id);
    expect((await ctx.prisma.trashItem.findUniqueOrThrow({ where: { id: chosen.item.id } })).rawPurgedAt).not.toBeNull();
    await ctx.repository.restoreTrashItem(user.id, chosen.item.id);
    expect((await ctx.prisma.albumItem.findUniqueOrThrow({ where: { id: chosen.item.id } })).rawPurgedAt).not.toBeNull();
  });
});
