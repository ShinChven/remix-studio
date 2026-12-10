// The external API at /api/open, called the way a connected program calls it:
// with a bearer token whose scopes decide what it may do.
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { AlbumItemSchema, AlbumSchema, LibraryItemSchema, LibrarySchema, UploadSchema } from '../../server/open-api/schemas';
import { createTestApp, type TestApp, type TestUser } from '../support/test-app';

let ctx: TestApp;
let owner: TestUser;
let stranger: TestUser;
let fullToken: string;
let png: Buffer;

beforeAll(async () => {
  ctx = await createTestApp();
  owner = await ctx.createUser();
  stranger = await ctx.createUser();
  fullToken = await pat(owner, ['library:read', 'library:write', 'album:read', 'album:write']);
  png = await sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 200, g: 40, b: 90 } } }).png().toBuffer();
});

afterAll(async () => { await ctx?.close(); });

async function pat(user: TestUser, scopes: string[]): Promise<string> {
  const res = await ctx.client(user).post('/api/oauth/tokens', { name: `t-${scopes.join(',')}-${Math.random()}`, scopes });
  expect(res.status).toBe(201);
  return res.body.token;
}

type Res = { status: number; headers: Headers; body: any };

async function call(token: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res> {
  const init: RequestInit = { method, headers: { ...headers } };
  if (token) (init.headers as Record<string, string>).Authorization = `Bearer ${token}`;
  if (body !== undefined) {
    (init.headers as Record<string, string>)['Content-Type'] ??= 'application/json';
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const res = await ctx.app.request(path, init);
  const text = await res.text();
  let parsed: any = text;
  try { parsed = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  return { status: res.status, headers: res.headers, body: parsed };
}

const get = (token: string | null, path: string) => call(token, 'GET', path);
const post = (token: string | null, path: string, body: unknown) => call(token, 'POST', path, body);

function expectError(res: Res, status: number, code: string) {
  expect(res.status).toBe(status);
  expect(res.body).toEqual({ error: { code, message: expect.any(String) } });
}

/** Declare, PUT and return a ready upload id. */
async function uploadPng(token = fullToken, bytes = png): Promise<string> {
  const created = await post(token, '/api/open/uploads', { filename: 'swatch.png', mimeType: 'image/png', size: bytes.length });
  expect(created.status).toBe(201);
  expect(UploadSchema.parse(created.body)).toEqual(created.body);
  expect(created.body.status).toBe('awaiting_upload');
  const url = new URL(created.body.uploadUrl);
  const put = await ctx.app.request(`${url.pathname}${url.search}`, { method: 'PUT', body: new Uint8Array(bytes), headers: { 'Content-Type': 'image/png' } });
  expect(put.status).toBe(200);
  const after = await get(token, `/api/open/uploads/${created.body.id}`);
  expect(after.body).toMatchObject({ status: 'ready', kind: 'image', mimeType: 'image/png', uploadUrl: null });
  return created.body.id;
}

describe('public endpoints', () => {
  test('the OpenAPI document and the index need no token', async () => {
    const doc = await get(null, '/api/open/openapi.json');
    expect(doc.status).toBe(200);
    expect(doc.body.openapi).toBe('3.1.0');
    expect(doc.body.servers[0].url).toBe('http://localhost/api/open');
    const index = await get(null, '/api/open');
    expect(index.body).toEqual({
      openapi: 'http://localhost/api/open/openapi.json',
      resourceMetadata: 'http://localhost/.well-known/oauth-protected-resource/api/open',
    });
  });

  test('a preflight from any origin is answered', async () => {
    const res = await ctx.app.request('/api/open/libraries', {
      method: 'OPTIONS',
      headers: { Origin: 'https://elsewhere.example', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization, content-type' },
    });
    expect(res.status).toBeLessThan(300);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('access-control-allow-methods')).toContain('POST');
    expect(res.headers.get('access-control-allow-headers')?.toLowerCase()).toContain('authorization');
  });
});

describe('authentication', () => {
  test('no token: 401 with a challenge pointing at the API metadata', async () => {
    const res = await get(null, '/api/open/libraries');
    expectError(res, 401, 'unauthorized');
    const challenge = res.headers.get('www-authenticate')!;
    expect(challenge).toContain('resource_metadata="http://localhost/.well-known/oauth-protected-resource/api/open"');
    expect(challenge).toContain('scope="library:read library:write album:read album:write"');
    expect(challenge).not.toContain('error=');
  });

  test('a bad token: 401 invalid_token', async () => {
    const res = await get('pat_not-a-real-token', '/api/open/libraries');
    expectError(res, 401, 'unauthorized');
    expect(res.headers.get('www-authenticate')).toContain('error="invalid_token"');
  });

  test('an MCP-only token cannot use the API', async () => {
    const mcpOnly = await pat(owner, ['mcp:tools']);
    const res = await get(mcpOnly, '/api/open/libraries');
    expectError(res, 403, 'insufficient_scope');
    expect(res.headers.get('www-authenticate')).toContain('error="insufficient_scope"');
  });

  test('a revoked token stops working', async () => {
    const api = ctx.client(owner);
    const created = await api.post('/api/oauth/tokens', { name: 'Revoke me', scopes: ['library:read'] });
    expect((await get(created.body.token, '/api/open/libraries')).status).toBe(200);
    const listed = await api.get('/api/oauth/tokens');
    const id = listed.body.find((t: { name: string }) => t.name === 'Revoke me').id;
    expect((await api.delete(`/api/oauth/tokens/${id}`)).status).toBe(200);
    expectError(await get(created.body.token, '/api/open/libraries'), 401, 'unauthorized');
  });

  test('each route checks its own scope', async () => {
    const libraryReader = await pat(owner, ['library:read']);
    expect((await get(libraryReader, '/api/open/libraries')).status).toBe(200);
    const denied = await get(libraryReader, '/api/open/albums');
    expectError(denied, 403, 'insufficient_scope');
    expect(denied.headers.get('www-authenticate')).toContain('scope="album:read"');
    expectError(await post(libraryReader, '/api/open/libraries', { name: 'x', type: 'text' }), 403, 'insufficient_scope');
    expectError(await post(libraryReader, '/api/open/uploads', { filename: 'a.png', mimeType: 'image/png', size: 10 }), 403, 'insufficient_scope');

    const albumWriter = await pat(owner, ['album:write']);
    expectError(await get(albumWriter, '/api/open/albums'), 403, 'insufficient_scope');
    expect((await post(albumWriter, '/api/open/uploads', { filename: 'a.png', mimeType: 'image/png', size: 10 })).status).toBe(201);

    expect((await get(libraryReader, '/api/open/token')).body).toEqual({ scopes: ['library:read'], tokenType: 'personal' });
  });

  test('responses are not cached, and unknown paths are JSON 404s', async () => {
    const res = await get(fullToken, '/api/open/libraries');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expectError(await get(fullToken, '/api/open/campaigns'), 404, 'not_found');
    expectError(await get(fullToken, '/api/open/posts'), 404, 'not_found');
  });
});

describe('libraries', () => {
  test('create, read and list with the strict shapes', async () => {
    const created = await post(fullToken, '/api/open/libraries', { name: 'Prompts', description: 'For tests', type: 'text' });
    expect(created.status).toBe(201);
    expect(LibrarySchema.parse(created.body)).toEqual(created.body);
    expect(created.body).toMatchObject({ name: 'Prompts', description: 'For tests', type: 'text', itemCount: 0 });

    const read = await get(fullToken, `/api/open/libraries/${created.body.id}`);
    expect(read.body).toEqual(created.body);

    const list = await get(fullToken, '/api/open/libraries?type=text&limit=100');
    expect(list.body.data.map((l: { id: string }) => l.id)).toContain(created.body.id);
    expect(list.body.data.every((l: { type: string }) => l.type === 'text')).toBe(true);

    const noDescription = await post(fullToken, '/api/open/libraries', { name: 'Bare', type: 'image' });
    expect(noDescription.body.description).toBeNull();
  });

  test('bad bodies and queries are 400 invalid_request', async () => {
    expectError(await post(fullToken, '/api/open/libraries', { name: 'x', type: 'campaign' }), 400, 'invalid_request');
    expectError(await post(fullToken, '/api/open/libraries', { name: 'x', type: 'text', userId: owner.id }), 400, 'invalid_request');
    expectError(await post(fullToken, '/api/open/libraries', { type: 'text' }), 400, 'invalid_request');
    expectError(await call(fullToken, 'POST', '/api/open/libraries', 'name=x', { 'Content-Type': 'text/plain' }), 400, 'invalid_request');
    const broken = await call(fullToken, 'POST', '/api/open/libraries', '{"name":', {});
    expectError(broken, 400, 'invalid_request');
    expect(broken.body.error.message).toBe('The request body is not valid JSON.');
    const plain = await call(fullToken, 'POST', '/api/open/libraries', '{}', { 'Content-Type': 'text/plain' });
    expect(plain.body.error.message).toContain('Content-Type: application/json');
    expectError(await get(fullToken, '/api/open/libraries?limit=500'), 400, 'invalid_request');
    expectError(await get(fullToken, '/api/open/libraries?order=sideways'), 400, 'invalid_request');
    expectError(await get(fullToken, '/api/open/libraries?cursor=garbage'), 400, 'invalid_request');
    expectError(await get(fullToken, '/api/open/libraries?createdAfter=yesterday'), 400, 'invalid_request');
  });

  test('a body over the limit is 413', async () => {
    const created = await post(fullToken, '/api/open/libraries', { name: 'Big', type: 'text' });
    const huge = await post(fullToken, `/api/open/libraries/${created.body.id}/items`, { text: 'x'.repeat(300 * 1024) });
    expectError(huge, 413, 'payload_too_large');
  });

  test('text items: add, tag filter, pagination and date bounds', async () => {
    const lib = (await post(fullToken, '/api/open/libraries', { name: 'Paged', type: 'text' })).body;
    const ids: string[] = [];
    for (const [i, tags] of [['a'], ['a', 'b'], ['b'], []].entries()) {
      const item = await post(fullToken, `/api/open/libraries/${lib.id}/items`, { text: `prompt ${i}`, title: `T${i}`, tags });
      expect(item.status).toBe(201);
      expect(LibraryItemSchema.parse(item.body)).toEqual(item.body);
      expect(item.body).toMatchObject({ kind: 'text', text: `prompt ${i}`, title: `T${i}`, tags, libraryId: lib.id });
      ids.push(item.body.id);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    expectError(await post(fullToken, `/api/open/libraries/${lib.id}/items`, { uploadId: 'x' }), 400, 'invalid_request');
    expect((await get(fullToken, `/api/open/libraries/${lib.id}`)).body.itemCount).toBe(4);

    // Newest first by default, two per page.
    const first = await get(fullToken, `/api/open/libraries/${lib.id}/items?limit=2`);
    expect(first.body.data.map((i: { id: string }) => i.id)).toEqual([ids[3], ids[2]]);
    expect(first.body.nextCursor).toEqual(expect.any(String));
    const second = await get(fullToken, `/api/open/libraries/${lib.id}/items?limit=2&cursor=${first.body.nextCursor}`);
    expect(second.body.data.map((i: { id: string }) => i.id)).toEqual([ids[1], ids[0]]);
    expect(second.body.nextCursor).toBeNull();

    // Oldest first.
    const asc = await get(fullToken, `/api/open/libraries/${lib.id}/items?order=asc&limit=3`);
    expect(asc.body.data.map((i: { id: string }) => i.id)).toEqual(ids.slice(0, 3));
    const ascNext = await get(fullToken, `/api/open/libraries/${lib.id}/items?order=asc&limit=3&cursor=${asc.body.nextCursor}`);
    expect(ascNext.body.data.map((i: { id: string }) => i.id)).toEqual([ids[3]]);

    // Syncing by date: everything after a known item.
    const second0 = (await get(fullToken, `/api/open/libraries/${lib.id}/items/${ids[1]}`)).body;
    const since = await get(fullToken, `/api/open/libraries/${lib.id}/items?order=asc&createdAfter=${encodeURIComponent(second0.createdAt)}`);
    expect(since.body.data.map((i: { id: string }) => i.id)).toEqual([ids[2], ids[3]]);
    const before = await get(fullToken, `/api/open/libraries/${lib.id}/items?createdBefore=${encodeURIComponent(second0.createdAt)}`);
    expect(before.body.data.map((i: { id: string }) => i.id)).toEqual([ids[0]]);

    // Tags: every one named must be present.
    const tagA = await get(fullToken, `/api/open/libraries/${lib.id}/items?tag=a&order=asc`);
    expect(tagA.body.data.map((i: { id: string }) => i.id)).toEqual([ids[0], ids[1]]);
    const tagAB = await get(fullToken, `/api/open/libraries/${lib.id}/items?tag=a&tag=b`);
    expect(tagAB.body.data.map((i: { id: string }) => i.id)).toEqual([ids[1]]);

    // Text items have no files.
    expectError(await get(fullToken, `/api/open/libraries/${lib.id}/items/${ids[0]}/files/raw`), 404, 'not_found');
  });

  test('image items: upload, add, read files, and the kind must match', async () => {
    const lib = (await post(fullToken, '/api/open/libraries', { name: 'Swatches', type: 'image' })).body;
    const uploadId = await uploadPng();

    const item = await post(fullToken, `/api/open/libraries/${lib.id}/items`, { uploadId, tags: ['swatch'] });
    expect(item.status).toBe(201);
    expect(LibraryItemSchema.parse(item.body)).toEqual(item.body);
    expect(item.body).toMatchObject({ kind: 'image', title: 'swatch.png', size: png.length, tags: ['swatch'] });
    expect(item.body.files.raw.mimeType).toBe('image/png');
    expect(item.body.files.opt).toMatchObject({ mimeType: 'image/jpeg' });
    expect(item.body.files.thumb).toMatchObject({ mimeType: 'image/jpeg' });
    expect(item.body.files.raw.expiresAt).toEqual(expect.any(String));
    expect(item.body).not.toHaveProperty('content');

    // The raw file is the original bytes; the variants are JPEGs whatever their key says.
    const raw = await fetch(item.body.files.raw.url);
    expect(Buffer.from(await raw.arrayBuffer()).equals(png)).toBe(true);
    for (const variant of ['opt', 'thumb'] as const) {
      const bytes = Buffer.from(await (await fetch(item.body.files[variant].url)).arrayBuffer());
      expect(bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))).toBe(true);
    }

    // The files endpoint redirects to a fresh URL.
    for (const variant of ['raw', 'opt', 'thumb']) {
      const redirect = await ctx.app.request(`/api/open/libraries/${lib.id}/items/${item.body.id}/files/${variant}`, { headers: { Authorization: `Bearer ${fullToken}` } });
      expect(redirect.status).toBe(302);
      const fetched = await fetch(redirect.headers.get('location')!);
      expect(fetched.status).toBe(200);
    }
    expectError(await get(fullToken, `/api/open/libraries/${lib.id}/items/${item.body.id}/files/original`), 404, 'not_found');

    // An upload can be added again until it expires; each add is its own copy.
    const again = await post(fullToken, `/api/open/libraries/${lib.id}/items`, { uploadId });
    expect(again.status).toBe(201);
    expect(again.body.id).not.toBe(item.body.id);
    const keys = await ctx.prisma.libraryItem.findMany({ where: { id: { in: [item.body.id, again.body.id] } }, select: { content: true } });
    expect(new Set(keys.map((k) => k.content)).size).toBe(2);

    // An upload that has not received its bytes cannot be added.
    const pending = await post(fullToken, '/api/open/uploads', { filename: 'later.png', mimeType: 'image/png', size: png.length });
    expectError(await post(fullToken, `/api/open/libraries/${lib.id}/items`, { uploadId: pending.body.id }), 409, 'conflict');
    expectError(await post(fullToken, `/api/open/libraries/${lib.id}/items`, { uploadId: '00000000-0000-0000-0000-000000000000' }), 404, 'not_found');

    // An image cannot go in an audio library, and text cannot go in an image library.
    const audio = (await post(fullToken, '/api/open/libraries', { name: 'Sounds', type: 'audio' })).body;
    expectError(await post(fullToken, `/api/open/libraries/${audio.id}/items`, { uploadId: await uploadPng() }), 415, 'unsupported_media_type');
    expectError(await post(fullToken, `/api/open/libraries/${lib.id}/items`, { text: 'hi' }), 400, 'invalid_request');
  });

  test('a file that lies about its type is refused at the PUT', async () => {
    const created = await post(fullToken, '/api/open/uploads', { filename: 'fake.png', mimeType: 'image/png', size: 11 });
    const url = new URL(created.body.uploadUrl);
    const put = await ctx.app.request(`${url.pathname}${url.search}`, { method: 'PUT', body: new TextEncoder().encode('hello world') });
    expect(put.status).toBe(415);
    expect((await get(fullToken, `/api/open/uploads/${created.body.id}`)).body.status).toBe('failed');
    expectError(await post(fullToken, '/api/open/uploads', { filename: 'notes.txt', mimeType: 'text/plain', size: 10 }), 415, 'unsupported_media_type');
  });
});

describe('albums', () => {
  test('create projects of the plain kinds only', async () => {
    const created = await post(fullToken, '/api/open/albums', { name: 'Imported', type: 'image' });
    expect(created.status).toBe(201);
    expect(AlbumSchema.parse(created.body)).toEqual(created.body);
    expect(created.body).toMatchObject({ name: 'Imported', type: 'image', status: 'active', itemCount: 0, description: null });
    const project = await ctx.prisma.project.findUnique({ where: { id: created.body.id } });
    expect(project).toMatchObject({ userId: owner.id, type: 'image', status: 'active' });

    expectError(await post(fullToken, '/api/open/albums', { name: 'x', type: 'comfyui' }), 400, 'invalid_request');
    const list = await get(fullToken, '/api/open/albums?type=image&status=active&limit=100');
    expect(list.body.data.map((a: { id: string }) => a.id)).toContain(created.body.id);
    expect((await get(fullToken, '/api/open/albums?status=archived&limit=100')).body.data.map((a: { id: string }) => a.id)).not.toContain(created.body.id);
  });

  test('image album: add a file and read it back', async () => {
    const album = (await post(fullToken, '/api/open/albums', { name: 'Pictures', type: 'image' })).body;
    const item = await post(fullToken, `/api/open/albums/${album.id}/items`, { uploadId: await uploadPng(), prompt: 'a pink swatch', tags: ['x'] });
    expect(item.status).toBe(201);
    expect(AlbumItemSchema.parse(item.body)).toEqual(item.body);
    expect(item.body).toMatchObject({ kind: 'image', albumId: album.id, prompt: 'a pink swatch', tags: ['x'], size: png.length });

    const row = await ctx.prisma.albumItem.findUnique({ where: { id: item.body.id } });
    expect(row).toMatchObject({ projectId: album.id, userId: owner.id, format: 'png' });
    expect(row!.thumbnailUrl).toBeTruthy();
    expect(row!.optimizedUrl).toBeTruthy();

    const listed = await get(fullToken, `/api/open/albums/${album.id}/items?tag=x`);
    expect(listed.body.data.map((i: { id: string }) => i.id)).toEqual([item.body.id]);
    expect((await get(fullToken, `/api/open/albums/${album.id}`)).body.itemCount).toBe(1);
    const redirect = await ctx.app.request(`/api/open/albums/${album.id}/items/${item.body.id}/files/thumb`, { headers: { Authorization: `Bearer ${fullToken}` } });
    expect(redirect.status).toBe(302);

    expectError(await post(fullToken, `/api/open/albums/${album.id}/items`, { text: 'no' }), 400, 'invalid_request');
  });

  test('text album takes text; a video album refuses an image', async () => {
    const textAlbum = (await post(fullToken, '/api/open/albums', { name: 'Words', type: 'text' })).body;
    const item = await post(fullToken, `/api/open/albums/${textAlbum.id}/items`, { text: 'Once upon a time', prompt: 'a story' });
    expect(item.status).toBe(201);
    expect(item.body).toMatchObject({ kind: 'text', text: 'Once upon a time', prompt: 'a story', tags: [] });
    expect(AlbumItemSchema.parse(item.body)).toEqual(item.body);
    expectError(await get(fullToken, `/api/open/albums/${textAlbum.id}/items/${item.body.id}/files/raw`), 404, 'not_found');

    const videoAlbum = (await post(fullToken, '/api/open/albums', { name: 'Clips', type: 'video' })).body;
    expectError(await post(fullToken, `/api/open/albums/${videoAlbum.id}/items`, { uploadId: await uploadPng() }), 415, 'unsupported_media_type');
  });
});

describe('ownership', () => {
  test("another user's libraries, albums, items and uploads are 404", async () => {
    const lib = (await post(fullToken, '/api/open/libraries', { name: 'Mine', type: 'text' })).body;
    const libItem = (await post(fullToken, `/api/open/libraries/${lib.id}/items`, { text: 'secret' })).body;
    const album = (await post(fullToken, '/api/open/albums', { name: 'Mine', type: 'text' })).body;
    const albumItem = (await post(fullToken, `/api/open/albums/${album.id}/items`, { text: 'secret' })).body;
    const uploadId = await uploadPng();

    const theirs = await pat(stranger, ['library:read', 'library:write', 'album:read', 'album:write']);
    for (const path of [
      `/api/open/libraries/${lib.id}`,
      `/api/open/libraries/${lib.id}/items`,
      `/api/open/libraries/${lib.id}/items/${libItem.id}`,
      `/api/open/albums/${album.id}`,
      `/api/open/albums/${album.id}/items`,
      `/api/open/albums/${album.id}/items/${albumItem.id}`,
      `/api/open/uploads/${uploadId}`,
    ]) {
      expectError(await get(theirs, path), 404, 'not_found');
    }
    expectError(await post(theirs, `/api/open/libraries/${lib.id}/items`, { text: 'intrude' }), 404, 'not_found');
    expectError(await post(theirs, `/api/open/albums/${album.id}/items`, { text: 'intrude' }), 404, 'not_found');

    // Their own lists do not include ours, and they cannot spend our upload.
    expect((await get(theirs, '/api/open/libraries?limit=100')).body.data.map((l: { id: string }) => l.id)).not.toContain(lib.id);
    const theirLib = (await post(theirs, '/api/open/libraries', { name: 'Theirs', type: 'image' })).body;
    expectError(await post(theirs, `/api/open/libraries/${theirLib.id}/items`, { uploadId }), 404, 'not_found');

    // An item id from one library does not resolve through another.
    const other = (await post(fullToken, '/api/open/libraries', { name: 'Other', type: 'text' })).body;
    expectError(await get(fullToken, `/api/open/libraries/${other.id}/items/${libItem.id}`), 404, 'not_found');
  });
});

describe('rate limits', () => {
  test('creating libraries is capped per token, with Retry-After', async () => {
    const token = await pat(owner, ['library:write']);
    for (let i = 0; i < 30; i += 1) {
      expect((await post(token, '/api/open/libraries', { name: `Burst ${i}`, type: 'text' })).status).toBe(201);
    }
    const limited = await post(token, '/api/open/libraries', { name: 'One too many', type: 'text' });
    expectError(limited, 429, 'rate_limited');
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);

    // Another token has its own budget.
    const fresh = await pat(owner, ['library:write']);
    expect((await post(fresh, '/api/open/libraries', { name: 'Fresh', type: 'text' })).status).toBe(201);
  });
});

describe('tool catalog surfaces', () => {
  test('the MCP list includes MCP-only tools and marks where each tool runs', async () => {
    const api = ctx.client(owner);
    const assistant = await api.get('/api/assistant/tools');
    const mcp = await api.get('/api/assistant/tools?surface=mcp');
    expect(assistant.status).toBe(200);
    expect(mcp.status).toBe(200);
    const assistantTools = assistant.body.tools;
    const mcpTools = mcp.body.tools;
    const assistantNames = new Set(assistantTools.map((t: { name: string }) => t.name));
    const upload = mcpTools.find((t: { name: string }) => t.name === 'create_upload');
    expect(upload).toBeTruthy();
    expect(upload.surfaces).toEqual(['mcp']);
    expect(upload.locked).toBe(false);
    expect(assistantNames.has('create_upload')).toBe(false);
    expect(mcpTools.length).toBeGreaterThan(assistantNames.size - 1);
    for (const tool of mcpTools) {
      expect(tool.tokens).toBeGreaterThan(0);
      expect(tool.surfaces).toContain('mcp');
      expect(tool.surfaces.includes('assistant')).toBe(assistantNames.has(tool.name));
    }
    for (const tool of assistantTools) expect(tool.surfaces).toContain('assistant');
  });
});
