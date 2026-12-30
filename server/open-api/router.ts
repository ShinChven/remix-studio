import crypto from 'crypto';
import { albumFormatForKey, albumUploadKind } from '../services/album-upload';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import type { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { bearerChallenge, hasAnyScope, requestBaseUrl, resolveBearer, type BearerPrincipal } from '../auth/bearer';
import { OPEN_API_SCOPES, sortScopes, type Scope } from '../auth/scopes';
import type { UserRepository } from '../auth/user-repository';
import type { IRepository } from '../db/repository';
import type { LiveEventPublisher } from '../live/user-live-hub';
import type { ProjectEventPublisher } from '../live/project-live-hub';
import { createAppUrlBuilder } from '../mcp/app-urls';
import {
  copyStagedFiles,
  createStagedUpload,
  newMediaBaseKey,
  resolveReadyStagedUploads,
  StagedUploadError,
  type ReadyStagedUpload,
} from '../services/staged-uploads';
import type { S3Storage } from '../storage/s3-storage';
import { checkStorageLimit } from '../utils/storage-check';
import { checkRateLimit, getClientAddress, isKnownClientAddress, rateLimitRetryAfter } from '../utils/rate-limiter';
import { buildOpenApiDocument } from './openapi';
import { decodeCursor, encodeCursor, pageWhere } from './pagination';
import {
  AlbumListQuerySchema,
  CreateAlbumBodySchema,
  CreateAlbumFileItemBodySchema,
  CreateAlbumTextItemBodySchema,
  CreateLibraryBodySchema,
  CreateLibraryFileItemBodySchema,
  CreateLibraryTextItemBodySchema,
  CreateUploadBodySchema,
  ItemListQuerySchema,
  LibraryListQuerySchema,
  VariantSchema,
  type ErrorCode,
  type Upload,
} from './schemas';
import {
  mediaFiles,
  serializeAlbum,
  serializeAlbumItem,
  serializeLibrary,
  serializeLibraryItem,
  type Signer,
} from './serialize';

/**
 * The external API at /api/open: libraries and project albums for programs a
 * user has connected, authorized by an OAuth access token or a personal access
 * token carrying the library:* and album:* scopes. It reads, creates and adds;
 * it never changes or deletes what exists.
 */

export interface OpenApiDependencies {
  prisma: PrismaClient;
  repository: IRepository;
  userRepository: UserRepository;
  storage: S3Storage;
  exportStorage: S3Storage;
  projectEvents?: ProjectEventPublisher;
  liveEvents?: LiveEventPublisher;
}

type Variables = { principal: BearerPrincipal };
type OpenContext = Context<{ Variables: Variables }>;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** Per-token request budgets. Reads are generous; writes and uploads are not. */
export const OPEN_API_LIMITS = {
  read: { maxAttempts: 600, windowMs: MINUTE },
  write: { maxAttempts: 120, windowMs: MINUTE },
  create: { maxAttempts: 30, windowMs: HOUR },
  upload: { maxAttempts: 120, windowMs: 10 * MINUTE },
  /** Requests with a bad token, per client address, before the address is turned away. */
  authFailures: { maxAttempts: 30, windowMs: 10 * MINUTE },
} as const;

const JSON_BODY_LIMIT_BYTES = 256 * 1024;

function resourceMetadataUrl(req: Request): string {
  return `${requestBaseUrl(req)}/.well-known/oauth-protected-resource/api/open`;
}

function apiError(c: Context, status: 400 | 401 | 403 | 404 | 409 | 413 | 415 | 429 | 500, code: ErrorCode, message: string) {
  c.header('Cache-Control', 'no-store');
  return c.json({ error: { code, message } }, status);
}

function zodMessage(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((issue) => (issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message))
    .join('; ');
}

/** Query parameters, with repeated ones (tag=a&tag=b) kept as lists. */
function readQuery(c: Context, repeated: string[] = []): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(c.req.query())) out[key] = value;
  for (const key of repeated) {
    const values = c.req.queries(key);
    if (values) out[key] = values;
  }
  return out;
}

async function readJson(c: Context): Promise<{ ok: true; value: unknown } | { ok: false; message: string }> {
  if (!(c.req.header('content-type') ?? '').toLowerCase().includes('application/json')) {
    return { ok: false, message: 'Send a JSON body with Content-Type: application/json.' };
  }
  try {
    return { ok: true, value: await c.req.json() };
  } catch {
    return { ok: false, message: 'The request body is not valid JSON.' };
  }
}

function libraryItemSelect() {
  return {
    id: true,
    libraryId: true,
    content: true,
    title: true,
    tags: true,
    thumbnailUrl: true,
    optimizedUrl: true,
    size: true,
    createdAt: true,
    updatedAt: true,
  } satisfies Prisma.LibraryItemSelect;
}

function albumItemSelect() {
  return {
    id: true,
    projectId: true,
    prompt: true,
    textContent: true,
    imageUrl: true,
    thumbnailUrl: true,
    optimizedUrl: true,
    format: true,
    size: true,
    aspectRatio: true,
    resolution: true,
    duration: true,
    tags: true,
    rawPurgedAt: true,
    createdAt: true,
  } satisfies Prisma.AlbumItemSelect;
}

function normalizedTags(tags: string[] | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags ?? []) {
    const tag = raw.trim();
    if (!tag || seen.has(tag.toLowerCase())) continue;
    seen.add(tag.toLowerCase());
    out.push(tag);
  }
  return out;
}

/**
 * The one kind of file an album takes. The app shows an album's items by its
 * project's type, so a file of any other kind would not display. A workflow or
 * Civitai project makes video when its format is mp4, stills otherwise.
 */
export function albumFileKind(project: { type: string; format: string | null }): 'image' | 'video' | 'audio' {
  return albumUploadKind(project) ?? 'image';
}

function describeUpload(upload: {
  id: string;
  status: string;
  filename: string;
  kind: string | null;
  mimeType: string | null;
  declaredMimeType: string;
  size: bigint | null;
  declaredSize: bigint;
  tokenExpiresAt: Date | null;
  expiresAt: Date;
  error: string | null;
}, uploadUrl: string | null): Upload {
  const kind = upload.kind === 'image' || upload.kind === 'video' || upload.kind === 'audio' ? upload.kind : null;
  return {
    id: upload.id,
    status: upload.status as Upload['status'],
    filename: upload.filename,
    kind,
    mimeType: upload.mimeType ?? upload.declaredMimeType,
    size: Number(upload.size ?? upload.declaredSize),
    uploadUrl,
    uploadUrlExpiresAt: upload.status === 'awaiting_upload' && upload.tokenExpiresAt ? upload.tokenExpiresAt.toISOString() : null,
    expiresAt: upload.expiresAt.toISOString(),
    error: upload.error ?? null,
  };
}

export function createOpenApiRouter(deps: OpenApiDependencies) {
  const { prisma, repository, userRepository, storage, exportStorage, projectEvents, liveEvents } = deps;
  const router = new Hono<{ Variables: Variables }>();
  const signer: Signer = { storage, publicUrls: storage.servesPublicUrls };

  // Bearer tokens only, never cookies, so any origin may call it.
  router.use('/api/open/*', cors({
    origin: '*',
    allowHeaders: ['Authorization', 'Content-Type', 'Accept'],
    allowMethods: ['GET', 'POST', 'OPTIONS'],
    exposeHeaders: ['WWW-Authenticate', 'Retry-After'],
  }));
  router.use('/api/open', cors({ origin: '*', allowMethods: ['GET', 'OPTIONS'] }));

  // The document describing the API is public.
  router.get('/api/open/openapi.json', (c) => {
    c.header('Cache-Control', 'public, max-age=300');
    return c.json(buildOpenApiDocument(requestBaseUrl(c.req.raw)));
  });

  router.get('/api/open', (c) => c.json({
    openapi: `${requestBaseUrl(c.req.raw)}/api/open/openapi.json`,
    resourceMetadata: resourceMetadataUrl(c.req.raw),
  }));

  // ─── Authentication ───
  router.use('/api/open/*', async (c, next) => {
    if (c.req.method === 'OPTIONS') return next();

    const address = getClientAddress(c.req.raw);
    const failureKey = { bucket: 'open-api-auth-failures', keyParts: [address] };
    const knownAddress = isKnownClientAddress(address);
    if (knownAddress) {
      const retryAfter = rateLimitRetryAfter({ ...failureKey, maxAttempts: OPEN_API_LIMITS.authFailures.maxAttempts });
      if (retryAfter > 0) {
        c.header('Retry-After', String(retryAfter));
        return apiError(c, 429, 'rate_limited', 'Too many requests with an invalid token. Try again later.');
      }
    }

    const principal = await resolveBearer(prisma, c.req.header('authorization'));
    const scope = OPEN_API_SCOPES.join(' ');
    if (!principal) {
      if (knownAddress) checkRateLimit({ ...failureKey, ...OPEN_API_LIMITS.authFailures });
      const hasToken = !!c.req.header('authorization');
      c.header('WWW-Authenticate', bearerChallenge({
        resourceMetadataUrl: resourceMetadataUrl(c.req.raw),
        scope,
        ...(hasToken ? { error: 'invalid_token' as const, errorDescription: 'The token is unknown, revoked or expired.' } : {}),
      }));
      return apiError(c, 401, 'unauthorized', hasToken ? 'The access token is unknown, revoked or expired.' : 'Send an access token in the Authorization header: Bearer <token>.');
    }
    if (!hasAnyScope(principal, OPEN_API_SCOPES)) {
      c.header('WWW-Authenticate', bearerChallenge({
        resourceMetadataUrl: resourceMetadataUrl(c.req.raw),
        scope,
        error: 'insufficient_scope',
        errorDescription: 'This token has none of the scopes this API accepts.',
      }));
      return apiError(c, 403, 'insufficient_scope', `This token cannot use the API. It needs one of: ${scope}.`);
    }
    c.set('principal', principal);
    c.header('Cache-Control', 'no-store');
    return next();
  });

  router.use('/api/open/*', bodyLimit({
    maxSize: JSON_BODY_LIMIT_BYTES,
    onError: (c) => apiError(c, 413, 'payload_too_large', `Request bodies are limited to ${JSON_BODY_LIMIT_BYTES / 1024} KB. Upload files with POST /api/open/uploads.`),
  }));

  /** Check the token holds one of the scopes and has budget left in the bucket. Returns a response to send, or null. */
  function guard(c: OpenContext, scopes: Scope[], bucket: keyof Omit<typeof OPEN_API_LIMITS, 'authFailures'>) {
    const principal = c.get('principal');
    if (!hasAnyScope(principal, scopes)) {
      c.header('WWW-Authenticate', bearerChallenge({
        resourceMetadataUrl: resourceMetadataUrl(c.req.raw),
        scope: scopes.join(' '),
        error: 'insufficient_scope',
        errorDescription: `This request needs the ${scopes.join(' or ')} scope.`,
      }));
      return apiError(c, 403, 'insufficient_scope', `This request needs the ${scopes.join(' or ')} scope.`);
    }
    const limit = OPEN_API_LIMITS[bucket];
    const key = { bucket: `open-api-${bucket}`, keyParts: [principal.kind, principal.tokenId] };
    if (!checkRateLimit({ ...key, ...limit })) {
      c.header('Retry-After', String(rateLimitRetryAfter({ ...key, maxAttempts: limit.maxAttempts }) || Math.ceil(limit.windowMs / 1000)));
      return apiError(c, 429, 'rate_limited', 'Too many requests for this token. Wait and try again.');
    }
    return null;
  }

  function parseList<T extends z.ZodType>(c: OpenContext, schema: T, repeated: string[] = []) {
    const parsed = schema.safeParse(readQuery(c, repeated));
    if (!parsed.success) return { response: apiError(c, 400, 'invalid_request', zodMessage(parsed.error)) } as const;
    return { query: parsed.data as z.infer<T> } as const;
  }

  function cursorOf(c: OpenContext, raw: string | undefined) {
    if (!raw) return { cursor: null } as const;
    const cursor = decodeCursor(raw);
    if (!cursor) return { response: apiError(c, 400, 'invalid_request', 'cursor is not one this API returned.') } as const;
    return { cursor } as const;
  }

  function createdRange(query: { createdAfter?: string; createdBefore?: string }) {
    if (!query.createdAfter && !query.createdBefore) return {};
    return {
      createdAt: {
        ...(query.createdAfter ? { gt: new Date(query.createdAfter) } : {}),
        ...(query.createdBefore ? { lt: new Date(query.createdBefore) } : {}),
      },
    };
  }

  /**
   * Which of the user's libraries and albums a token reaches. One that also
   * drives the MCP tools belongs to an AI agent, so what the user blocked for
   * agents is not found here either.
   */
  const libraryScope = ({ userId, scopes }: BearerPrincipal) => ({ userId, ...(scopes.has('mcp:tools') ? { agentBlocked: false } : {}) });
  const albumScope = ({ userId, scopes }: BearerPrincipal) => ({ userId, deletedAt: null, ...(scopes.has('mcp:tools') ? { albumAgentBlocked: false, agentBlocked: false } : {}) });

  async function ownedLibrary(principal: BearerPrincipal, libraryId: string) {
    return prisma.library.findFirst({ where: { id: libraryId, ...libraryScope(principal) }, select: { id: true, type: true, name: true } });
  }

  async function ownedProject(principal: BearerPrincipal, projectId: string) {
    return prisma.project.findFirst({ where: { id: projectId, ...albumScope(principal) }, select: { id: true, type: true, name: true, format: true } });
  }

  async function quotaProblem(userId: string, bytes: number): Promise<string | null> {
    if (bytes <= 0) return null;
    const { allowed, currentUsage, limit } = await checkStorageLimit(userId, bytes, userRepository, storage, exportStorage, repository);
    if (allowed) return null;
    const mb = (value: number) => `${(value / (1024 * 1024)).toFixed(1)} MB`;
    return `Storage limit exceeded. Remaining: ${mb(Math.max(0, limit - currentUsage))}. Required: ~${mb(bytes)}.`;
  }

  /** The one ready upload named, or a response explaining why it cannot be used. */
  async function readyUpload(c: OpenContext, userId: string, uploadId: string): Promise<{ upload: ReadyStagedUpload } | { response: Response }> {
    try {
      const [upload] = await resolveReadyStagedUploads(prisma, userId, [uploadId]);
      return { upload };
    } catch (error) {
      if (error instanceof StagedUploadError) {
        const notFound = /: not found/.test(error.message);
        return { response: notFound ? apiError(c, 404, 'not_found', `Upload "${uploadId}" not found.`) : apiError(c, 409, 'conflict', error.message) };
      }
      throw error;
    }
  }

  // ─── Token ───

  router.get('/api/open/token', (c) => {
    const principal = c.get('principal');
    return c.json({ scopes: sortScopes(principal.scopes), tokenType: principal.kind === 'pat' ? 'personal' : 'oauth' });
  });

  // ─── Libraries ───

  router.get('/api/open/libraries', async (c) => {
    const blocked = guard(c, ['library:read'], 'read');
    if (blocked) return blocked;
    const list = parseList(c, LibraryListQuerySchema);
    if ('response' in list) return list.response;
    const { query } = list;
    const cursor = cursorOf(c, query.cursor);
    if ('response' in cursor) return cursor.response;

    const rows = await prisma.library.findMany({
      where: {
        AND: [
          libraryScope(c.get('principal')),
          query.type ? { type: query.type } : {},
          createdRange(query),
          pageWhere(cursor.cursor, query.order),
        ],
      },
      orderBy: [{ createdAt: query.order }, { id: query.order }],
      take: query.limit + 1,
      select: { id: true, name: true, description: true, type: true, createdAt: true, updatedAt: true, _count: { select: { items: true } } },
    });
    const page = rows.slice(0, query.limit);
    return c.json({
      data: page.map(serializeLibrary),
      nextCursor: rows.length > query.limit ? encodeCursor(page[page.length - 1]) : null,
    });
  });

  router.post('/api/open/libraries', async (c) => {
    const blocked = guard(c, ['library:write'], 'create');
    if (blocked) return blocked;
    const body = await readJson(c);
    if (body.ok === false) return apiError(c, 400, 'invalid_request', body.message);
    const parsed = CreateLibraryBodySchema.safeParse(body.value);
    if (!parsed.success) return apiError(c, 400, 'invalid_request', zodMessage(parsed.error));

    const userId = c.get('principal').userId;
    const id = crypto.randomUUID();
    await repository.createLibrary(userId, {
      id,
      name: parsed.data.name,
      description: parsed.data.description || undefined,
      type: parsed.data.type,
    });
    liveEvents?.publishChange(userId, { resource: 'library', action: 'created', id });
    const row = await prisma.library.findFirstOrThrow({
      where: { id, userId },
      select: { id: true, name: true, description: true, type: true, createdAt: true, updatedAt: true, _count: { select: { items: true } } },
    });
    return c.json(serializeLibrary(row), 201);
  });

  router.get('/api/open/libraries/:libraryId', async (c) => {
    const blocked = guard(c, ['library:read'], 'read');
    if (blocked) return blocked;
    const row = await prisma.library.findFirst({
      where: { id: c.req.param('libraryId'), ...libraryScope(c.get('principal')) },
      select: { id: true, name: true, description: true, type: true, createdAt: true, updatedAt: true, _count: { select: { items: true } } },
    });
    if (!row) return apiError(c, 404, 'not_found', 'Library not found.');
    return c.json(serializeLibrary(row));
  });

  router.get('/api/open/libraries/:libraryId/items', async (c) => {
    const blocked = guard(c, ['library:read'], 'read');
    if (blocked) return blocked;
    const list = parseList(c, ItemListQuerySchema, ['tag']);
    if ('response' in list) return list.response;
    const { query } = list;
    const cursor = cursorOf(c, query.cursor);
    if ('response' in cursor) return cursor.response;

    const library = await ownedLibrary(c.get('principal'), c.req.param('libraryId'));
    if (!library) return apiError(c, 404, 'not_found', 'Library not found.');

    const tags = normalizedTags(query.tag);
    const rows = await prisma.libraryItem.findMany({
      where: {
        AND: [
          { libraryId: library.id },
          tags.length ? { tags: { array_contains: tags } } : {},
          createdRange(query),
          pageWhere(cursor.cursor, query.order),
        ],
      },
      orderBy: [{ createdAt: query.order }, { id: query.order }],
      take: query.limit + 1,
      select: libraryItemSelect(),
    });
    const page = rows.slice(0, query.limit);
    return c.json({
      data: await Promise.all(page.map((row) => serializeLibraryItem(signer, library.type, row))),
      nextCursor: rows.length > query.limit ? encodeCursor(page[page.length - 1]) : null,
    });
  });

  router.post('/api/open/libraries/:libraryId/items', async (c) => {
    const blocked = guard(c, ['library:write'], 'write');
    if (blocked) return blocked;
    const userId = c.get('principal').userId;
    const library = await ownedLibrary(c.get('principal'), c.req.param('libraryId'));
    if (!library) return apiError(c, 404, 'not_found', 'Library not found.');

    const body = await readJson(c);
    if (body.ok === false) return apiError(c, 400, 'invalid_request', body.message);
    const id = crypto.randomUUID();

    if (library.type === 'text') {
      const parsed = CreateLibraryTextItemBodySchema.safeParse(body.value);
      if (!parsed.success) return apiError(c, 400, 'invalid_request', `A text library takes { text, title?, tags? }. ${zodMessage(parsed.error)}`);
      await repository.createLibraryItem(userId, library.id, {
        id,
        content: parsed.data.text,
        title: parsed.data.title || undefined,
        tags: normalizedTags(parsed.data.tags),
      });
    } else {
      const parsed = CreateLibraryFileItemBodySchema.safeParse(body.value);
      if (!parsed.success) return apiError(c, 400, 'invalid_request', `A ${library.type} library takes { uploadId, title?, tags? }. ${zodMessage(parsed.error)}`);
      const ready = await readyUpload(c, userId, parsed.data.uploadId);
      if ('response' in ready) return ready.response;
      const { upload } = ready;
      if (upload.kind !== library.type) {
        return apiError(c, 415, 'unsupported_media_type', `This library holds ${library.type} files; the upload is ${upload.kind}.`);
      }
      const quota = await quotaProblem(userId, Number(upload.storedSize));
      if (quota) return apiError(c, 403, 'quota_exceeded', quota);
      const copied = await copyStagedFiles(storage, upload, newMediaBaseKey(userId, library.id));
      await repository.createLibraryItem(userId, library.id, {
        id,
        content: copied.key,
        title: parsed.data.title || upload.filename,
        tags: normalizedTags(parsed.data.tags),
        thumbnailUrl: copied.thumbnailKey,
        optimizedUrl: copied.optimizedKey,
        size: Number(upload.size),
      });
    }
    liveEvents?.publishChange(userId, { resource: 'library', action: 'updated', id: library.id });

    const row = await prisma.libraryItem.findFirstOrThrow({ where: { id, libraryId: library.id }, select: libraryItemSelect() });
    return c.json(await serializeLibraryItem(signer, library.type, row), 201);
  });

  router.get('/api/open/libraries/:libraryId/items/:itemId', async (c) => {
    const blocked = guard(c, ['library:read'], 'read');
    if (blocked) return blocked;
    const library = await ownedLibrary(c.get('principal'), c.req.param('libraryId'));
    if (!library) return apiError(c, 404, 'not_found', 'Library not found.');
    const row = await prisma.libraryItem.findFirst({ where: { id: c.req.param('itemId'), libraryId: library.id }, select: libraryItemSelect() });
    if (!row) return apiError(c, 404, 'not_found', 'Library item not found.');
    return c.json(await serializeLibraryItem(signer, library.type, row));
  });

  router.get('/api/open/libraries/:libraryId/items/:itemId/files/:variant', async (c) => {
    const blocked = guard(c, ['library:read'], 'read');
    if (blocked) return blocked;
    const variant = VariantSchema.safeParse(c.req.param('variant'));
    if (!variant.success) return apiError(c, 404, 'not_found', 'The file variant is raw, opt or thumb.');
    const library = await ownedLibrary(c.get('principal'), c.req.param('libraryId'));
    if (!library) return apiError(c, 404, 'not_found', 'Library not found.');
    if (library.type === 'text') return apiError(c, 404, 'not_found', 'Text library items have no files.');
    const row = await prisma.libraryItem.findFirst({ where: { id: c.req.param('itemId'), libraryId: library.id }, select: libraryItemSelect() });
    if (!row) return apiError(c, 404, 'not_found', 'Library item not found.');
    const files = await mediaFiles(signer, library.type as 'image' | 'video' | 'audio', { raw: row.content, opt: row.optimizedUrl, thumb: row.thumbnailUrl });
    const file = files[variant.data];
    if (!file) return apiError(c, 404, 'not_found', `This item has no ${variant.data} file.`);
    return c.redirect(file.url, 302);
  });

  // ─── Albums ───

  const albumSelect = { id: true, name: true, description: true, type: true, status: true, createdAt: true, _count: { select: { albumItems: true } } } as const;

  router.get('/api/open/albums', async (c) => {
    const blocked = guard(c, ['album:read'], 'read');
    if (blocked) return blocked;
    const list = parseList(c, AlbumListQuerySchema);
    if ('response' in list) return list.response;
    const { query } = list;
    const cursor = cursorOf(c, query.cursor);
    if ('response' in cursor) return cursor.response;

    const rows = await prisma.project.findMany({
      where: {
        AND: [
          albumScope(c.get('principal')),
          query.type ? { type: query.type } : {},
          query.status ? { status: query.status } : {},
          createdRange(query),
          pageWhere(cursor.cursor, query.order),
        ],
      },
      orderBy: [{ createdAt: query.order }, { id: query.order }],
      take: query.limit + 1,
      select: albumSelect,
    });
    const page = rows.slice(0, query.limit);
    return c.json({
      data: page.map(serializeAlbum),
      nextCursor: rows.length > query.limit ? encodeCursor(page[page.length - 1]) : null,
    });
  });

  router.post('/api/open/albums', async (c) => {
    const blocked = guard(c, ['album:write'], 'create');
    if (blocked) return blocked;
    const body = await readJson(c);
    if (body.ok === false) return apiError(c, 400, 'invalid_request', body.message);
    const parsed = CreateAlbumBodySchema.safeParse(body.value);
    if (!parsed.success) return apiError(c, 400, 'invalid_request', zodMessage(parsed.error));

    const userId = c.get('principal').userId;
    const id = crypto.randomUUID();
    await repository.createProject(userId, {
      id,
      name: parsed.data.name,
      description: parsed.data.description || undefined,
      type: parsed.data.type,
      status: 'active',
      createdAt: Date.now(),
      workflow: [],
      jobs: [],
      album: [],
    });
    projectEvents?.notifyProjectChanged({ userId, projectId: id, reason: 'project.created' });
    const row = await prisma.project.findFirstOrThrow({ where: { id, userId }, select: albumSelect });
    return c.json(serializeAlbum(row), 201);
  });

  router.get('/api/open/albums/:albumId', async (c) => {
    const blocked = guard(c, ['album:read'], 'read');
    if (blocked) return blocked;
    const row = await prisma.project.findFirst({ where: { id: c.req.param('albumId'), ...albumScope(c.get('principal')) }, select: albumSelect });
    if (!row) return apiError(c, 404, 'not_found', 'Album not found.');
    return c.json(serializeAlbum(row));
  });

  router.get('/api/open/albums/:albumId/items', async (c) => {
    const blocked = guard(c, ['album:read'], 'read');
    if (blocked) return blocked;
    const list = parseList(c, ItemListQuerySchema, ['tag']);
    if ('response' in list) return list.response;
    const { query } = list;
    const cursor = cursorOf(c, query.cursor);
    if ('response' in cursor) return cursor.response;

    const userId = c.get('principal').userId;
    const project = await ownedProject(c.get('principal'), c.req.param('albumId'));
    if (!project) return apiError(c, 404, 'not_found', 'Album not found.');

    const tags = normalizedTags(query.tag);
    const rows = await prisma.albumItem.findMany({
      where: {
        AND: [
          { projectId: project.id, userId },
          tags.length ? { tags: { array_contains: tags } } : {},
          createdRange(query),
          pageWhere(cursor.cursor, query.order),
        ],
      },
      orderBy: [{ createdAt: query.order }, { id: query.order }],
      take: query.limit + 1,
      select: albumItemSelect(),
    });
    const page = rows.slice(0, query.limit);
    return c.json({
      data: await Promise.all(page.map((row) => serializeAlbumItem(signer, project.type, row))),
      nextCursor: rows.length > query.limit ? encodeCursor(page[page.length - 1]) : null,
    });
  });

  router.post('/api/open/albums/:albumId/items', async (c) => {
    const blocked = guard(c, ['album:write'], 'write');
    if (blocked) return blocked;
    const userId = c.get('principal').userId;
    const project = await ownedProject(c.get('principal'), c.req.param('albumId'));
    if (!project) return apiError(c, 404, 'not_found', 'Album not found.');

    const body = await readJson(c);
    if (body.ok === false) return apiError(c, 400, 'invalid_request', body.message);
    const id = crypto.randomUUID();

    if (project.type === 'text') {
      const parsed = CreateAlbumTextItemBodySchema.safeParse(body.value);
      if (!parsed.success) return apiError(c, 400, 'invalid_request', `A text album takes { text, prompt?, tags? }. ${zodMessage(parsed.error)}`);
      await prisma.albumItem.create({
        data: {
          id,
          projectId: project.id,
          userId,
          prompt: parsed.data.prompt ?? null,
          textContent: parsed.data.text,
          tags: normalizedTags(parsed.data.tags),
          imageUrl: '',
        },
      });
    } else {
      const parsed = CreateAlbumFileItemBodySchema.safeParse(body.value);
      if (!parsed.success) return apiError(c, 400, 'invalid_request', `A ${project.type} album takes { uploadId, prompt?, tags? }. ${zodMessage(parsed.error)}`);
      const ready = await readyUpload(c, userId, parsed.data.uploadId);
      if ('response' in ready) return ready.response;
      const { upload } = ready;
      const accepted = albumFileKind(project);
      if (upload.kind !== accepted) {
        return apiError(c, 415, 'unsupported_media_type', `This album holds ${accepted} files; the upload is ${upload.kind}.`);
      }
      const quota = await quotaProblem(userId, Number(upload.storedSize));
      if (quota) return apiError(c, 403, 'quota_exceeded', quota);
      const copied = await copyStagedFiles(storage, upload, newMediaBaseKey(userId, project.id));
      const [optimizedSize, thumbnailSize] = await Promise.all([
        copied.optimizedKey ? storage.getSize(copied.optimizedKey).catch(() => undefined) : undefined,
        copied.thumbnailKey ? storage.getSize(copied.thumbnailKey).catch(() => undefined) : undefined,
      ]);
      await prisma.albumItem.create({
        data: {
          id,
          projectId: project.id,
          userId,
          prompt: parsed.data.prompt ?? null,
          tags: normalizedTags(parsed.data.tags),
          imageUrl: copied.key,
          thumbnailUrl: copied.thumbnailKey ?? null,
          optimizedUrl: copied.optimizedKey ?? null,
          format: albumFormatForKey(copied.key),
          size: BigInt(Number(upload.size)),
          optimizedSize: optimizedSize != null ? BigInt(optimizedSize) : null,
          thumbnailSize: thumbnailSize != null ? BigInt(thumbnailSize) : null,
        },
      });
    }
    projectEvents?.notifyProjectChanged({ userId, projectId: project.id, reason: 'album.changed', itemId: id });
    liveEvents?.publishChange(userId, { resource: 'project', action: 'updated', id: project.id });

    const row = await prisma.albumItem.findFirstOrThrow({ where: { id, projectId: project.id, userId }, select: albumItemSelect() });
    return c.json(await serializeAlbumItem(signer, project.type, row), 201);
  });

  router.get('/api/open/albums/:albumId/items/:itemId', async (c) => {
    const blocked = guard(c, ['album:read'], 'read');
    if (blocked) return blocked;
    const userId = c.get('principal').userId;
    const project = await ownedProject(c.get('principal'), c.req.param('albumId'));
    if (!project) return apiError(c, 404, 'not_found', 'Album not found.');
    const row = await prisma.albumItem.findFirst({ where: { id: c.req.param('itemId'), projectId: project.id, userId }, select: albumItemSelect() });
    if (!row) return apiError(c, 404, 'not_found', 'Album item not found.');
    return c.json(await serializeAlbumItem(signer, project.type, row));
  });

  router.get('/api/open/albums/:albumId/items/:itemId/files/:variant', async (c) => {
    const blocked = guard(c, ['album:read'], 'read');
    if (blocked) return blocked;
    const variant = VariantSchema.safeParse(c.req.param('variant'));
    if (!variant.success) return apiError(c, 404, 'not_found', 'The file variant is raw, opt or thumb.');
    const userId = c.get('principal').userId;
    const project = await ownedProject(c.get('principal'), c.req.param('albumId'));
    if (!project) return apiError(c, 404, 'not_found', 'Album not found.');
    const row = await prisma.albumItem.findFirst({ where: { id: c.req.param('itemId'), projectId: project.id, userId }, select: albumItemSelect() });
    if (!row) return apiError(c, 404, 'not_found', 'Album item not found.');
    const item = await serializeAlbumItem(signer, project.type, row);
    if (item.kind === 'text') return apiError(c, 404, 'not_found', 'Text album items have no files.');
    const file = item.files[variant.data];
    if (!file) return apiError(c, 404, 'not_found', `This item has no ${variant.data} file.`);
    return c.redirect(file.url, 302);
  });

  // ─── Uploads ───

  router.post('/api/open/uploads', async (c) => {
    const blocked = guard(c, ['library:write', 'album:write'], 'upload');
    if (blocked) return blocked;
    const body = await readJson(c);
    if (body.ok === false) return apiError(c, 400, 'invalid_request', body.message);
    const parsed = CreateUploadBodySchema.safeParse(body.value);
    if (!parsed.success) return apiError(c, 400, 'invalid_request', zodMessage(parsed.error));

    const userId = c.get('principal').userId;
    try {
      const { upload, token } = await createStagedUpload({ prisma, storage, exportStorage, repository, userRepository }, userId, parsed.data);
      const uploadUrl = createAppUrlBuilder(requestBaseUrl(c.req.raw)).stagedUpload(upload.id, token);
      return c.json(describeUpload(upload, uploadUrl), 201);
    } catch (error) {
      if (error instanceof StagedUploadError) {
        if (error.status === 413) return apiError(c, 413, 'payload_too_large', error.message);
        if (error.status === 415) return apiError(c, 415, 'unsupported_media_type', error.message);
        if (error.status === 403) return apiError(c, 403, 'quota_exceeded', error.message);
        return apiError(c, 400, 'invalid_request', error.message);
      }
      throw error;
    }
  });

  router.get('/api/open/uploads/:uploadId', async (c) => {
    const blocked = guard(c, ['library:write', 'album:write'], 'read');
    if (blocked) return blocked;
    const upload = await prisma.stagedUpload.findFirst({ where: { id: c.req.param('uploadId'), userId: c.get('principal').userId } });
    if (!upload) return apiError(c, 404, 'not_found', 'Upload not found.');
    return c.json(describeUpload(upload, null));
  });

  router.all('/api/open/*', (c) => apiError(c, 404, 'not_found', 'No such endpoint. See /api/open/openapi.json.'));

  router.onError((error, c) => {
    console.error(`[${c.req.method} ${c.req.path}]`, error);
    return apiError(c, 500, 'server_error', 'Something went wrong on the server.');
  });

  return router;
}
