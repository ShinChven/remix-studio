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
