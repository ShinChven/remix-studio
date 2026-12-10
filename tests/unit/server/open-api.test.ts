import { describe, expect, test } from 'vitest';
import { bearerChallenge, hasAnyScope, readBearerToken, requestBaseUrl, type BearerPrincipal } from '../../../server/auth/bearer';
import { formatScopes, OPEN_API_SCOPES, parseScopeParam, scopesFromStored, SCOPES, sortScopes, type Scope } from '../../../server/auth/scopes';
import { buildOpenApiDocument } from '../../../server/open-api/openapi';
import { decodeCursor, encodeCursor, pageWhere } from '../../../server/open-api/pagination';
import { albumFileKind } from '../../../server/open-api/router';
import {
  AlbumItemSchema,
  CreateLibraryBodySchema,
  CreateUploadBodySchema,
  ItemListQuerySchema,
  LibraryItemSchema,
} from '../../../server/open-api/schemas';
import {
  albumMediaKind,
  mediaFiles,
  mimeTypeForKey,
  serializeAlbumItem,
  serializeLibrary,
  serializeLibraryItem,
  type Signer,
} from '../../../server/open-api/serialize';
import { checkRateLimit, rateLimitRetryAfter } from '../../../server/utils/rate-limiter';
import type { S3Storage } from '../../../server/storage/s3-storage';

function signer(publicUrls = false): Signer {
  const storage = { getPresignedUrl: async (key: string) => `https://files.example.test/${key}?sig=1` } as unknown as S3Storage;
  return { storage, publicUrls };
}

function principal(scopes: Scope[]): BearerPrincipal {
  return { userId: 'u1', scopes: new Set(scopes), kind: 'pat', tokenId: 't1', clientId: null };
}

describe('scopes', () => {
  test('an empty or missing scope means mcp:tools', () => {
    expect(parseScopeParam(undefined)).toEqual({ ok: true, scopes: ['mcp:tools'] });
    expect(parseScopeParam('')).toEqual({ ok: true, scopes: ['mcp:tools'] });
    expect(parseScopeParam('   ')).toEqual({ ok: true, scopes: ['mcp:tools'] });
  });

  test('known scopes come back in canonical order without repeats', () => {
    expect(parseScopeParam('album:write library:read album:write')).toEqual({ ok: true, scopes: ['library:read', 'album:write'] });
  });

  test('any unknown scope fails the whole request', () => {
    expect(parseScopeParam('library:read post:read post:read')).toEqual({ ok: false, unknown: ['post:read'] });
    expect(parseScopeParam('LIBRARY:READ')).toEqual({ ok: false, unknown: ['LIBRARY:READ'] });
  });

  test('stored scopes default to mcp:tools and drop unknown values', () => {
    expect([...scopesFromStored(null)]).toEqual(['mcp:tools']);
    expect([...scopesFromStored('')]).toEqual(['mcp:tools']);
    expect([...scopesFromStored('library:read bogus album:read')]).toEqual(['library:read', 'album:read']);
  });

  test('formatting is canonical and the open API never accepts mcp:tools', () => {
    expect(formatScopes(['album:read', 'mcp:tools', 'library:write'])).toBe('mcp:tools library:write album:read');
    expect(sortScopes(SCOPES)).toEqual([...SCOPES]);
    expect(OPEN_API_SCOPES).not.toContain('mcp:tools');
  });
});

describe('bearer helpers', () => {
  test('reads only a well-formed bearer header', () => {
    expect(readBearerToken('Bearer abc.def')).toBe('abc.def');
    expect(readBearerToken('bearer   pat_x  ')).toBe('pat_x');
    expect(readBearerToken('Basic abc')).toBeNull();
    expect(readBearerToken('Bearer a b')).toBeNull();
    expect(readBearerToken('Bearer')).toBeNull();
    expect(readBearerToken(undefined)).toBeNull();
  });

  test('builds the challenge with error, scope and resource metadata', () => {
    expect(bearerChallenge({ resourceMetadataUrl: 'https://x.test/.well-known/oauth-protected-resource', scope: 'mcp:tools' }))
      .toBe('Bearer realm="remix-studio", scope="mcp:tools", resource_metadata="https://x.test/.well-known/oauth-protected-resource"');
    expect(bearerChallenge({ resourceMetadataUrl: 'm', scope: 'library:read', error: 'insufficient_scope', errorDescription: 'needs "x"' }))
      .toBe('Bearer realm="remix-studio", error="insufficient_scope", error_description="needs x", scope="library:read", resource_metadata="m"');
  });

  test('scope checks and base URL', () => {
    expect(hasAnyScope(principal(['mcp:tools']), OPEN_API_SCOPES)).toBe(false);
    expect(hasAnyScope(principal(['album:read']), OPEN_API_SCOPES)).toBe(true);
    expect(requestBaseUrl(new Request('http://internal:3000/api/open'))).toBe('http://internal:3000');
    expect(requestBaseUrl(new Request('http://internal:3000/api/open', { headers: { 'x-forwarded-proto': 'HTTPS', 'x-forwarded-host': 'studio.example.test' } })))
      .toBe('https://studio.example.test');
  });
});

describe('pagination', () => {
  test('a cursor round-trips', () => {
    const row = { createdAt: new Date('2026-12-01T09:30:00.000Z'), id: 'item-1' };
    expect(decodeCursor(encodeCursor(row))).toEqual(row);
  });

  test('cursors this API did not make are rejected', () => {
    expect(decodeCursor('not-base64-json')).toBeNull();
    expect(decodeCursor(Buffer.from(JSON.stringify(['nope', 'x'])).toString('base64url'))).toBeNull();
    expect(decodeCursor(Buffer.from(JSON.stringify(['2026-01-01T00:00:00Z', ''])).toString('base64url'))).toBeNull();
    expect(decodeCursor(Buffer.from(JSON.stringify({ a: 1 })).toString('base64url'))).toBeNull();
  });

  test('the next page starts after the cursor in either order', () => {
    const cursor = { createdAt: new Date('2026-12-01T00:00:00Z'), id: 'm' };
    expect(pageWhere(null, 'desc')).toEqual({});
    expect(pageWhere(cursor, 'desc')).toEqual({ OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: 'm' } }] });
    expect(pageWhere(cursor, 'asc')).toEqual({ OR: [{ createdAt: { gt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { gt: 'm' } }] });
  });
});

describe('album file kinds', () => {
  test('an album takes the one kind its project shows', () => {
    expect(albumFileKind({ type: 'image', format: null })).toBe('image');
    expect(albumFileKind({ type: 'video', format: null })).toBe('video');
    expect(albumFileKind({ type: 'audio', format: 'mp3' })).toBe('audio');
    expect(albumFileKind({ type: 'comfyui', format: 'png' })).toBe('image');
    expect(albumFileKind({ type: 'comfyui', format: 'mp4' })).toBe('video');
    expect(albumFileKind({ type: 'civitai', format: null })).toBe('image');
  });

  test('a stored file is read by its own extension', () => {
    expect(albumMediaKind('a/b.mp4', null, 'comfyui')).toBe('video');
    expect(albumMediaKind('a/b.webm', null, 'audio')).toBe('audio');
    expect(albumMediaKind('a/b.webm', null, 'video')).toBe('video');
    expect(albumMediaKind('a/b.png', 'png', 'image')).toBe('image');
    expect(albumMediaKind('a/b', null, 'audio')).toBe('audio');
  });

  test('mime types follow the extension, then the kind', () => {
    expect(mimeTypeForKey('x/y.JPG', 'image')).toBe('image/jpeg');
    expect(mimeTypeForKey('x/y.webm', 'audio')).toBe('audio/webm');
    expect(mimeTypeForKey('x/y.webm', 'video')).toBe('video/webm');
    expect(mimeTypeForKey('x/y', 'video')).toBe('video/mp4');
  });
});

describe('serialization', () => {
  const now = new Date('2026-12-01T09:30:00.000Z');

  test('variants are JPEGs and audio has none', async () => {
    const image = await mediaFiles(signer(), 'image', { raw: 'k/raw.png', opt: 'k/opt.jpg', thumb: null });
    expect(image.raw.mimeType).toBe('image/png');
    expect(image.opt?.mimeType).toBe('image/jpeg');
    expect(image.thumb).toBeNull();
    expect(image.raw.expiresAt).not.toBeNull();

    const audio = await mediaFiles(signer(true), 'audio', { raw: 'k/a.mp3', opt: 'k/opt.jpg', thumb: 'k/t.jpg' });
    expect(audio).toMatchObject({ opt: null, thumb: null, raw: { mimeType: 'audio/mpeg', expiresAt: null } });
  });

  test('a library item is text or media by its library', async () => {
    const row = { id: 'i', libraryId: 'l', content: 'hello', title: null, tags: ['a', 3, 'b'], thumbnailUrl: null, optimizedUrl: null, size: null, createdAt: now, updatedAt: now };
    const text = await serializeLibraryItem(signer(), 'text', row);
    expect(text).toEqual({ id: 'i', libraryId: 'l', title: null, tags: ['a', 'b'], createdAt: now.toISOString(), updatedAt: now.toISOString(), kind: 'text', text: 'hello' });
    expect(LibraryItemSchema.parse(text)).toEqual(text);

    const media = await serializeLibraryItem(signer(), 'video', { ...row, content: 'k/v.mp4', thumbnailUrl: 'k/t.jpg', size: 12n });
    expect(media).toMatchObject({ kind: 'video', size: 12, files: { raw: { mimeType: 'video/mp4' }, opt: null, thumb: { mimeType: 'image/jpeg' } } });
    expect(JSON.stringify(media)).not.toContain('"content"');
    expect(LibraryItemSchema.parse(media)).toEqual(media);
  });

  test('an album item without a file is text', async () => {
    const row = { id: 'i', projectId: 'p', prompt: '', textContent: 'words', imageUrl: '', thumbnailUrl: null, optimizedUrl: null, format: null, size: null, aspectRatio: null, resolution: null, duration: null, tags: null, rawPurgedAt: null, createdAt: now };
    const text = await serializeAlbumItem(signer(), 'text', row);
    expect(text).toMatchObject({ kind: 'text', text: 'words', prompt: null, tags: [], albumId: 'p' });
    expect(AlbumItemSchema.parse(text)).toEqual(text);

    const image = await serializeAlbumItem(signer(), 'comfyui', { ...row, imageUrl: 'k/a.png', format: 'png', aspectRatio: '1:1', size: 5n });
    expect(image).toMatchObject({ kind: 'image', aspectRatio: '1:1', size: 5, duration: null, rawPurged: false });
    expect(AlbumItemSchema.parse(image)).toEqual(image);

    const purged = await serializeAlbumItem(signer(), 'image', { ...row, imageUrl: 'k/a.jpg', format: 'jpeg', size: 3n, rawPurgedAt: now });
    expect(purged).toMatchObject({ kind: 'image', rawPurged: true, files: { raw: { mimeType: 'image/jpeg' }, opt: null } });
    expect(AlbumItemSchema.parse(purged)).toEqual(purged);
  });

  test('a library row becomes the public shape', () => {
    expect(serializeLibrary({ id: 'l', name: 'N', description: null, type: 'weird', createdAt: now, updatedAt: now, _count: { items: 4 } }))
      .toEqual({ id: 'l', name: 'N', description: null, type: 'text', itemCount: 4, createdAt: now.toISOString(), updatedAt: now.toISOString() });
  });
});

describe('request schemas', () => {
  test('list queries coerce and bound their values', () => {
    expect(ItemListQuerySchema.parse({})).toMatchObject({ limit: 50, order: 'desc' });
    expect(ItemListQuerySchema.parse({ limit: '100', tag: ['a'] })).toMatchObject({ limit: 100, tag: ['a'] });
    expect(ItemListQuerySchema.safeParse({ limit: '101' }).success).toBe(false);
    expect(ItemListQuerySchema.safeParse({ limit: '0' }).success).toBe(false);
    expect(ItemListQuerySchema.safeParse({ createdAfter: 'yesterday' }).success).toBe(false);
    expect(ItemListQuerySchema.safeParse({ createdAfter: '2026-12-01T00:00:00+08:00' }).success).toBe(true);
  });

  test('bodies are strict', () => {
    expect(CreateLibraryBodySchema.safeParse({ name: 'x', type: 'image' }).success).toBe(true);
    expect(CreateLibraryBodySchema.safeParse({ name: 'x', type: 'image', userId: 'someone' }).success).toBe(false);
    expect(CreateLibraryBodySchema.safeParse({ name: '', type: 'image' }).success).toBe(false);
    expect(CreateLibraryBodySchema.safeParse({ name: 'x', type: 'campaign' }).success).toBe(false);
    expect(CreateUploadBodySchema.safeParse({ filename: 'a.png', mimeType: 'image/png', size: 10 }).success).toBe(true);
    expect(CreateUploadBodySchema.safeParse({ filename: 'a.png', mimeType: 'image/png', size: -1 }).success).toBe(false);
  });
});

describe('OpenAPI document', () => {
  const doc = buildOpenApiDocument('https://studio.example.test') as {
    openapi: string;
    servers: Array<{ url: string }>;
    paths: Record<string, Record<string, unknown>>;
    components: { schemas: Record<string, unknown>; securitySchemes: Record<string, { flows: { authorizationCode: { scopes: Record<string, string> } } }> };
  };

  test('describes every route under /api/open and nothing about campaigns or posts', () => {
    expect(doc.openapi).toBe('3.1.0');
    expect(doc.servers[0].url).toBe('https://studio.example.test/api/open');
    expect(Object.keys(doc.paths)).toEqual(expect.arrayContaining([
      '/token',
      '/libraries',
      '/libraries/{libraryId}/items/{itemId}/files/{variant}',
      '/albums/{albumId}/items',
      '/uploads/{uploadId}',
    ]));
    const text = JSON.stringify(doc);
    expect(text).not.toMatch(/campaign|\/posts/i);
    expect(text).not.toContain('"pattern"');
  });

  test('declares the four open scopes and resolvable references', () => {
    const scopes = Object.keys(doc.components.securitySchemes.bearer.flows.authorizationCode.scopes);
    expect(scopes.sort()).toEqual([...OPEN_API_SCOPES].sort());
    const refs = [...JSON.stringify(doc).matchAll(/"#\/components\/schemas\/([^"]+)"/g)].map((m) => m[1]);
    expect(refs.length).toBeGreaterThan(10);
    for (const ref of refs) expect(doc.components.schemas).toHaveProperty(ref);
  });
});

describe('rateLimitRetryAfter', () => {
  test('reports the wait only once the budget is spent, without counting', () => {
    const key = { bucket: `unit-${Math.random()}`, keyParts: ['k'] };
    expect(rateLimitRetryAfter({ ...key, maxAttempts: 2 })).toBe(0);
    expect(checkRateLimit({ ...key, maxAttempts: 2, windowMs: 60_000 })).toBe(true);
    expect(checkRateLimit({ ...key, maxAttempts: 2, windowMs: 60_000 })).toBe(true);
    const wait = rateLimitRetryAfter({ ...key, maxAttempts: 2 });
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(60);
    expect(rateLimitRetryAfter({ ...key, maxAttempts: 2 })).toBe(wait);
    expect(checkRateLimit({ ...key, maxAttempts: 2, windowMs: 60_000 })).toBe(false);
  });
});
