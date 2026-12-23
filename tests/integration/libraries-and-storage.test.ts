// Libraries, their items, image uploads, and the S3 storage behind them.
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { MOCK_PNG_BASE64 } from '../support/mock-provider.mjs';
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

describe('libraries', () => {
  test('create, list, rename and delete a text library with its prompts', async () => {
    const id = uid('lib');
    expect((await api.post('/api/libraries', { id, name: 'Prompts', type: 'text' })).status).toBe(201);
    expect((await api.post('/api/libraries', { id: uid('lib'), name: '' , type: 'text' })).status).toBe(400);

    const itemId = uid('item');
    expect((await api.post(`/api/libraries/${id}/items`, { id: itemId, content: 'a misty forest', tags: ['nature'] })).status).toBe(201);
    expect((await api.post(`/api/libraries/${id}/items/batch`, [
      { id: uid('item'), content: 'a city at night' },
      { id: uid('item'), content: 'a quiet beach' },
    ])).status).toBe(201);

    const items = await api.get(`/api/libraries/${id}/items?limit=10`);
    expect(items.status).toBe(200);
    expect(items.text).toContain('a misty forest');
    expect(items.text).toContain('a quiet beach');

    const search = await api.get(`/api/libraries/${id}/items?q=beach`);
    expect(search.text).toContain('a quiet beach');
    expect(search.text).not.toContain('a misty forest');

    expect((await api.put(`/api/libraries/${id}/items/${itemId}`, { content: 'a misty pine forest' })).status).toBe(200);
    expect((await ctx.prisma.libraryItem.findUnique({ where: { id: itemId } }))?.content).toBe('a misty pine forest');

    expect((await api.put(`/api/libraries/${id}`, { name: 'Renamed' })).status).toBe(200);
    expect((await api.get('/api/libraries')).text).toContain('Renamed');

    expect((await api.delete(`/api/libraries/${id}/items/${itemId}`)).status).toBe(200);
    expect(await ctx.prisma.libraryItem.findUnique({ where: { id: itemId } })).toBeNull();

    expect((await api.delete(`/api/libraries/${id}`)).status).toBe(200);
    expect(await ctx.prisma.library.findUnique({ where: { id } })).toBeNull();
    expect(await ctx.prisma.libraryItem.count({ where: { libraryId: id } })).toBe(0);
  });

  test('a library that does not exist is a 404', async () => {
    expect((await api.get(`/api/libraries/${uid('missing')}`)).status).toBe(404);
  });
});

describe('image upload', () => {
  test('stores the original, a thumbnail and an optimized copy under the user', async () => {
    const res = await api.post('/api/images', { base64: `data:image/png;base64,${MOCK_PNG_BASE64}`, projectId: 'uploads' });
    expect(res.status).toBe(200);
    for (const key of [res.body.key, res.body.thumbnailKey, res.body.optimizedKey]) {
      expect(key.startsWith(`${user.id}/`)).toBe(true);
      expect(await ctx.storage.exists(key)).toBe(true);
    }
    const original = await sharp(await ctx.storage.read(res.body.key)).metadata();
    expect([original.width, original.height]).toEqual([64, 64]);
  });

  test('a project id cannot steer the upload outside the user folder', async () => {
    const res = await api.post('/api/images', { base64: MOCK_PNG_BASE64, projectId: '../../someone-else' });
    expect(res.status).toBe(200);
    expect(res.body.key.startsWith(`${user.id}/`)).toBe(true);
    expect(res.body.key).not.toContain('..');
  });

  test('missing image data is a 400', async () => {
    expect((await api.post('/api/images', { projectId: 'p' })).status).toBe(400);
  });
});

describe('copies in a library', () => {
  const png = (color: string) => sharp({ create: { width: 64, height: 64, channels: 3, background: color } }).png().toBuffer();

  /** Whether a stored image is the red or the blue one, to tell files with the same name apart. */
  async function colorOf(key: string) {
    const { channels } = await sharp(await ctx.storage.read(key)).stats();
    return channels[0].mean > channels[2].mean ? 'red' : 'blue';
  }

  async function createLibrary() {
    const id = uid('lib');
    expect((await api.post('/api/libraries', { id, name: id, type: 'image' })).status).toBe(201);
    return id;
  }

  /** A project whose album holds one image called photo.png. */
  async function albumWithPhoto(color: string) {
    const id = uid('project');
    expect((await api.post('/api/projects', { id, name: id, type: 'image' })).status).toBe(201);
    const body = new FormData();
    body.set('file', new File([new Uint8Array(await png(color))], 'photo.png', { type: 'image/png' }));
    const res = await ctx.app.request(`/api/projects/${id}/album/uploads`, { method: 'POST', headers: { Cookie: user.cookie }, body });
    expect(res.status).toBeLessThan(300);
    return id;
  }

  /** A library item with files called photo.png and photo.thumb.png. */
  async function addPhoto(libraryId: string, color: string) {
    const dir = `${user.id}/${uid('source')}`;
    const item = { id: uid('item'), title: 'Photo', content: `${dir}/photo.png`, thumbnailUrl: `${dir}/photo.thumb.png` };
    for (const key of [item.content, item.thumbnailUrl]) await ctx.storage.save(key, await png(color), 'image/png');
    expect((await api.post(`/api/libraries/${libraryId}/items`, item)).status).toBe(201);
    return item.id;
  }

  const itemsOf = (libraryId: string) => ctx.prisma.libraryItem.findMany({ where: { libraryId } });

  /** Each item shows its own picture, in files no other item uses. */
  async function expectRedAndBlue(libraryId: string) {
    const items = await itemsOf(libraryId);
    expect(items).toHaveLength(2);
    expect(new Set(items.map((item) => item.content)).size).toBe(2);
    expect((await Promise.all(items.map((item) => colorOf(item.content)))).sort()).toEqual(['blue', 'red']);
    for (const item of items) {
      expect(item.content.startsWith(`${user.id}/${libraryId}/photo_`)).toBe(true);
      if (item.thumbnailUrl?.endsWith('.thumb.png')) {
        expect(item.thumbnailUrl).toBe(item.content.replace('.png', '.thumb.png'));
        expect(await colorOf(item.thumbnailUrl)).toBe(await colorOf(item.content));
      }
    }
    return items;
  }

  test('album images with the same file name each keep their own file, and their name as title', async () => {
    const libraryId = await createLibrary();
    for (const color of ['#ff0000', '#0000ff']) {
      const projectId = await albumWithPhoto(color);
      const res = await api.post(`/api/projects/${projectId}/album/copy-to-library`, { allAlbumItems: true, destinationLibraryId: libraryId, version: 'raw' });
      expect(res.status).toBeLessThan(300);
    }
    const items = await expectRedAndBlue(libraryId);
    expect(items.map((item) => item.title)).toEqual(['photo.png', 'photo.png']);
  });

  test('images moved out of albums survive emptying the recycle bin', async () => {
    const libraryId = await createLibrary();
    for (const color of ['#ff0000', '#0000ff']) {
      const projectId = await albumWithPhoto(color);
      const itemIds = (await ctx.prisma.albumItem.findMany({ where: { projectId } })).map((item) => item.id);
      const res = await api.post(`/api/projects/${projectId}/album/copy-to-library`, { itemIds, destinationLibraryId: libraryId, version: 'raw', move: true });
      expect(res.body.movedItems).toBe(1);
    }
    expect((await api.delete('/api/trash/empty')).status).toBe(200);
    await expectRedAndBlue(libraryId);
  });

  test('items with the same file name copied together each keep their own file', async () => {
    const source = await createLibrary();
    const destination = await createLibrary();
    const itemIds = [await addPhoto(source, '#ff0000'), await addPhoto(source, '#0000ff')];
    expect((await api.post(`/api/libraries/${source}/items/copy`, { itemIds, destinationLibraryId: destination })).status).toBe(201);
    await expectRedAndBlue(destination);

    // Copying them on again does not make the names longer.
    const again = await createLibrary();
    const copies = (await itemsOf(destination)).map((item) => item.id);
    expect((await api.post(`/api/libraries/${destination}/items/copy`, { itemIds: copies, destinationLibraryId: again })).status).toBe(201);
    for (const item of await expectRedAndBlue(again)) expect(item.content).toMatch(/\/photo_[0-9a-f]{12}\.png$/);
  });

  test('a duplicated library keeps every file', async () => {
    const source = await createLibrary();
    await addPhoto(source, '#ff0000');
    await addPhoto(source, '#0000ff');
    const res = await api.post(`/api/libraries/${source}/duplicate`, { name: 'Copy' });
    expect(res.status).toBe(201);
    await expectRedAndBlue(res.body.id);
  });
});

describe('S3 storage', () => {
  test('save, read, size, exists, copy, rename and delete', async () => {
    const prefix = `storage-test/${uid('dir')}`;
    const key = `${prefix}/a.txt`;
    await ctx.storage.save(key, Buffer.from('hello'), 'text/plain');
    expect((await ctx.storage.read(key)).toString()).toBe('hello');
    expect(await ctx.storage.getSize(key)).toBe(5);
    expect(await ctx.storage.exists(key)).toBe(true);

    await ctx.storage.copy(key, `${prefix}/b.txt`);
    expect((await ctx.storage.listObjects(`${prefix}/`)).sort()).toEqual([`${prefix}/a.txt`, `${prefix}/b.txt`]);

    const moved = `storage-test/${uid('moved')}`;
    await ctx.storage.rename(`${prefix}/`, `${moved}/`);
    expect(await ctx.storage.exists(key)).toBe(false);
    expect((await ctx.storage.read(`${moved}/a.txt`)).toString()).toBe('hello');

    await ctx.storage.delete(`${moved}/a.txt`);
    expect(await ctx.storage.exists(`${moved}/a.txt`)).toBe(false);
  });

  test('a presigned URL serves the object', async () => {
    const key = `storage-test/${uid('signed')}.txt`;
    await ctx.storage.save(key, Buffer.from('signed body'), 'text/plain');
    const url = await ctx.storage.getPresignedUrl(key);
    const res = await fetch(url);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('signed body');
  });
});
