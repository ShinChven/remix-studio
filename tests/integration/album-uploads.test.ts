// Adding files from the user's own device to a project's album.
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import ffmpegPath from 'ffmpeg-static';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { heifConvertAvailable } from '../../server/services/heif-convert';
import { createTestApp, uid, type TestApp, type TestUser } from '../support/test-app';

// The native gain map encoder is not built in CI; the queue only has to accept the item.
vi.mock('../../server/services/ultra-hdr/engine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../server/services/ultra-hdr/engine')>()),
  generateGainMapFromBuffer: async () => ({ gainMapBuffer: Buffer.alloc(1024, 1), metadata: {} }),
}));

let ctx: TestApp;
let owner: TestUser;
let stranger: TestUser;

beforeAll(async () => {
  ctx = await createTestApp();
  owner = await ctx.createUser();
  stranger = await ctx.createUser();
});
afterAll(async () => { await ctx?.close(); });

async function project(type: string, extra: Record<string, unknown> = {}) {
  const id = uid('proj');
  await ctx.prisma.project.create({ data: { id, userId: owner.id, name: `Uploads ${type}`, type, ...extra } });
  return id;
}

async function upload(user: TestUser, projectId: string, bytes: Buffer, name: string, type: string) {
  const form = new FormData();
  form.append('file', new File([new Uint8Array(bytes)], name, { type }));
  const res = await ctx.app.request(`/api/projects/${projectId}/album/uploads`, { method: 'POST', body: form, headers: { Cookie: user.cookie } });
  return { status: res.status, body: await res.json() };
}

const albumItem = (id: string) => ctx.prisma.albumItem.findUniqueOrThrow({ where: { id } });

/** A one-second silent WAV. */
function wav(): Buffer {
  const samples = 8000;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + samples, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(8000, 24);
  header.writeUInt32LE(8000, 28);
  header.writeUInt16LE(1, 32);
  header.writeUInt16LE(8, 34);
  header.write('data', 36);
  header.writeUInt32LE(samples, 40);
  return Buffer.concat([header, Buffer.alloc(samples, 128)]);
}

async function mp4(): Promise<Buffer> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'album-upload-'));
  const out = path.join(dir, 'clip.mp4');
  try {
    await promisify(execFile)(ffmpegPath as unknown as string, ['-f', 'lavfi', '-i', 'color=c=red:s=64x36:d=1', '-pix_fmt', 'yuv420p', '-y', out]);
    return await fs.readFile(out);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

describe('uploading to an album', () => {
  test('an image becomes an album item with its thumbnail and optimized copy', async () => {
    const projectId = await project('image');
    const png = await sharp({ create: { width: 160, height: 90, channels: 3, background: '#2a6' } }).png().toBuffer();

    const res = await upload(owner, projectId, png, 'meadow.png', 'image/png');
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ id: expect.any(String), kind: 'image' });

    const item = await albumItem(res.body.id);
    expect(item).toMatchObject({ projectId, userId: owner.id, jobId: null, prompt: null, format: 'png', aspectRatio: '16:9', size: BigInt(png.length) });
    expect(item.imageUrl).toBe(`${owner.id}/${projectId}/meadow.png`);
    expect(item.thumbnailUrl).toBe(`${owner.id}/${projectId}/meadow.thumb.png`);
    expect(item.optimizedUrl).toBe(`${owner.id}/${projectId}/meadow.opt.png`);
    expect(Number(item.thumbnailSize)).toBeGreaterThan(0);
    expect(Number(item.optimizedSize)).toBeGreaterThan(0);
    expect(await ctx.storage.getSize(item.imageUrl!)).toBe(png.length);

    const listed = await ctx.client(owner).get(`/api/projects/${projectId}/album?page=1&pageSize=50`);
    expect(listed.status).toBe(200);
    expect(JSON.stringify(listed.body)).toContain(res.body.id);
  });

  test('a second file with a name the album has is numbered, not overwritten', async () => {
    const projectId = await project('image');
    const first = await sharp({ create: { width: 20, height: 20, channels: 3, background: '#111' } }).jpeg().toBuffer();
    const second = await sharp({ create: { width: 20, height: 20, channels: 3, background: '#eee' } }).jpeg().toBuffer();

    const a = await upload(owner, projectId, first, 'IMG_0042.JPG', 'image/jpeg');
    const b = await upload(owner, projectId, second, 'img_0042.jpg', 'image/jpeg');
    expect([a.status, b.status]).toEqual([201, 201]);
    expect((await albumItem(a.body.id)).imageUrl).toBe(`${owner.id}/${projectId}/IMG_0042.jpg`);
    expect((await albumItem(b.body.id)).imageUrl).toBe(`${owner.id}/${projectId}/img_0042_2.jpg`);
    expect(await ctx.storage.read(`${owner.id}/${projectId}/IMG_0042.jpg`)).toEqual(first);
  });

  test('a sideways camera photo is stored upright', async () => {
    const projectId = await project('image');
    const sideways = await sharp({ create: { width: 120, height: 90, channels: 3, background: '#a52' } }).withMetadata({ orientation: 6 }).jpeg().toBuffer();

    const res = await upload(owner, projectId, sideways, 'IMG_0001.JPG', 'image/jpeg');
    expect(res.status).toBe(201);
    const item = await albumItem(res.body.id);
    expect(item).toMatchObject({ format: 'jpeg', aspectRatio: '3:4' });
    const stored = await sharp(await ctx.storage.read(item.imageUrl!)).metadata();
    expect(stored).toMatchObject({ width: 90, height: 120 });
    expect(stored.orientation ?? 1).toBe(1);
  });

  test('an image goes to the Ultra HDR queue when the project makes gain maps for new images', async () => {
    const projectId = await project('image', { hdrEnabled: true, hdrDefaultParams: { stops: 3 } });
    const jpeg = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#ddd' } }).jpeg().toBuffer();

    const res = await upload(owner, projectId, jpeg, 'sky.jpg', 'image/jpeg');
    expect(res.status).toBe(201);
    await vi.waitFor(async () => {
      const hdr = await ctx.prisma.albumItemHdr.findUnique({ where: { albumItemId: res.body.id } });
      expect(hdr).toMatchObject({ projectId, userId: owner.id, stops: 3 });
    });
  });

  test('without Ultra HDR on, an image is not queued', async () => {
    const projectId = await project('image');
    const jpeg = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#111' } }).jpeg().toBuffer();
    const res = await upload(owner, projectId, jpeg, 'night.jpg', 'image/jpeg');
    expect(res.status).toBe(201);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await ctx.prisma.albumItemHdr.findUnique({ where: { albumItemId: res.body.id } })).toBeNull();
  });

  test('audio is stored as it is, with no image copies', async () => {
    const projectId = await project('audio');
    const res = await upload(owner, projectId, wav(), 'tone.wav', 'audio/wav');
    expect(res.status).toBe(201);
    expect(res.body.kind).toBe('audio');
    const item = await albumItem(res.body.id);
    expect(item).toMatchObject({ format: 'wav', thumbnailUrl: null, optimizedUrl: null });
    expect(item.imageUrl).toMatch(/\.wav$/);
  });

  test('a video gets its first frame as thumbnail, its duration and its ratio', async () => {
    const projectId = await project('video');
    const clip = await mp4();
    const res = await upload(owner, projectId, clip, 'clip.mp4', 'video/mp4');
    expect(res.status).toBe(201);
    expect(res.body.kind).toBe('video');
    const item = await albumItem(res.body.id);
    expect(item).toMatchObject({ format: 'mp4', aspectRatio: '16:9', duration: 1 });
    expect(item.thumbnailUrl).toMatch(/\.thumb\.jpg$/);
  }, 30_000);
});

const portraitHeic = () => fs.readFile(path.join(__dirname, '../fixtures/portrait.heic'));

describe.skipIf(!(await heifConvertAvailable()))('uploading an iPhone HEIC photo', () => {
  test('stores it as an upright JPEG named after the photo, with its metadata', async () => {
    const projectId = await project('image');
    const res = await upload(owner, projectId, await portraitHeic(), 'IMG_7001.HEIC', 'image/heic');
    expect(res.status).toBe(201);

    const item = await albumItem(res.body.id);
    expect(item).toMatchObject({ format: 'jpeg', aspectRatio: '2:3' });
    expect(item.imageUrl).toBe(`${owner.id}/${projectId}/IMG_7001.jpg`);
    const stored = await sharp(await ctx.storage.read(item.imageUrl!)).metadata();
    expect(stored).toMatchObject({ format: 'jpeg', width: 64, height: 96 });
    expect(stored.orientation ?? 1).toBe(1);
    expect(stored.icc?.length).toBeGreaterThan(0);
    expect(stored.exif?.toString('latin1')).toContain('iPhone 16 Pro');
    expect(item.thumbnailUrl).toBe(`${owner.id}/${projectId}/IMG_7001.thumb.jpg`);
  });

  test('a video album refuses it', async () => {
    const projectId = await project('video');
    const res = await upload(owner, projectId, await portraitHeic(), 'IMG_7001.HEIC', 'image/heic');
    expect(res.status).toBe(415);
    expect(res.body.error).toContain('IMG_7001.HEIC');
  });
});

describe('what an album refuses', () => {
  test('a file of another kind than the album holds', async () => {
    const projectId = await project('image');
    const res = await upload(owner, projectId, wav(), 'tone.wav', 'audio/wav');
    expect(res.status).toBe(415);
    expect(res.body.error).toContain('tone.wav');
    expect(await ctx.prisma.albumItem.count({ where: { projectId } })).toBe(0);
  });

  test('bytes that are no media, whatever their declared type', async () => {
    const projectId = await project('image');
    const res = await upload(owner, projectId, Buffer.from('just some text, not a picture'), 'fake.png', 'image/png');
    expect(res.status).toBe(415);
  });

  test('any file, in a text album', async () => {
    const projectId = await project('text');
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#000' } }).png().toBuffer();
    expect((await upload(owner, projectId, png, 'a.png', 'image/png')).status).toBe(400);
  });

  test("another user's project", async () => {
    const projectId = await project('image');
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#000' } }).png().toBuffer();
    expect((await upload(stranger, projectId, png, 'a.png', 'image/png')).status).toBe(404);
    expect(await ctx.prisma.albumItem.count({ where: { projectId } })).toBe(0);
  });

  test('a file past the storage limit', async () => {
    const projectId = await project('image');
    await ctx.prisma.user.update({ where: { id: owner.id }, data: { storageLimit: BigInt(1) } });
    try {
      const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#f0f' } }).png().toBuffer();
      const res = await upload(owner, projectId, png, 'big.png', 'image/png');
      expect(res.status).toBe(403);
      expect(res.body.error).toMatch(/Storage limit exceeded/);
    } finally {
      await ctx.prisma.user.update({ where: { id: owner.id }, data: { storageLimit: BigInt(5368709120) } });
    }
  });
});
