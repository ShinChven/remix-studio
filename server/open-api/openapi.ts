import { z } from 'zod';
import { OPEN_API_SCOPES, SCOPE_DESCRIPTIONS } from '../auth/scopes';
import {
  AlbumListQuerySchema,
  ItemListQuerySchema,
  LibraryListQuerySchema,
  openApiRegistry,
  VariantSchema,
} from './schemas';

/**
 * The OpenAPI 3.1 document for /api/open, built from the zod schemas the
 * routes validate and answer with, so the two cannot drift apart.
 */

const ref = (id: string) => ({ $ref: `#/components/schemas/${id}` });

/** Drop JSON Schema bookkeeping, and the long regex zod adds to date-time strings, which `format` already states. */
function tidy(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(tidy);
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  const isDateTime = (value as Record<string, unknown>).format === 'date-time';
  for (const [key, inner] of Object.entries(value)) {
    if (key === '$schema' || key === '$id' || (isDateTime && key === 'pattern')) continue;
    out[key] = tidy(inner);
  }
  return out;
}

function stripMeta(schema: Record<string, unknown>): Record<string, unknown> {
  return tidy(schema) as Record<string, unknown>;
}

let componentSchemas: Record<string, unknown> | null = null;
function components(): Record<string, unknown> {
  if (!componentSchemas) {
    const generated = z.toJSONSchema(openApiRegistry, {
      target: 'draft-2020-12',
      uri: (id) => `#/components/schemas/${id}`,
      unrepresentable: 'any',
    }) as { schemas: Record<string, Record<string, unknown>> };
    componentSchemas = Object.fromEntries(Object.entries(generated.schemas).map(([id, schema]) => [id, stripMeta(schema)]));
  }
  return componentSchemas;
}

/** Query parameters from an object schema, as the client sends them. */
function queryParameters(schema: z.ZodObject): unknown[] {
  return Object.entries(schema.shape).map(([name, field]) => {
    const json = stripMeta(z.toJSONSchema(field as z.ZodType, { io: 'input', target: 'draft-2020-12', unrepresentable: 'any' }) as Record<string, unknown>);
    const { description, ...rest } = json;
    const isList = rest.type === 'array';
    return {
      name,
      in: 'query',
      required: false,
      ...(description ? { description } : {}),
      schema: rest,
      ...(isList ? { style: 'form', explode: true } : {}),
    };
  });
}

const pathParam = (name: string, description: string) => ({ name, in: 'path', required: true, description, schema: { type: 'string' } });

const errorResponse = (description: string) => ({ description, content: { 'application/json': { schema: ref('Error') } } });

const commonErrors = {
  '401': errorResponse('No token, or the token is unknown, revoked or expired'),
  '403': errorResponse('The token lacks the scope this request needs (insufficient_scope), or the storage quota is used up (quota_exceeded)'),
  '429': errorResponse('Too many requests; see the Retry-After header'),
};

const json = (schemaId: string, description: string) => ({ description, content: { 'application/json': { schema: ref(schemaId) } } });

function operation(options: {
  id: string;
  summary: string;
  description?: string;
  scopes: string[];
  tag: string;
  parameters?: unknown[];
  body?: string;
  responses: Record<string, unknown>;
}) {
  return {
    operationId: options.id,
    summary: options.summary,
    ...(options.description ? { description: options.description } : {}),
    tags: [options.tag],
    security: options.scopes.map((scope) => ({ bearer: [scope] })),
    ...(options.parameters ? { parameters: options.parameters } : {}),
    ...(options.body ? { requestBody: { required: true, content: { 'application/json': { schema: ref(options.body) } } } } : {}),
    responses: { ...options.responses, ...commonErrors },
  };
}

const fileRedirect = (scope: string, tag: string, id: string, parent: string) => ({
  get: operation({
    id,
    summary: 'Download one file of an item',
    description: 'Redirects (302) to a fresh download URL for the variant. Use it when a URL from an earlier response has expired.',
    scopes: [scope],
    tag,
    parameters: [pathParam(parent, `The ${tag === 'Libraries' ? 'library' : 'album'} id`), pathParam('itemId', 'The item id'), { name: 'variant', in: 'path', required: true, schema: stripMeta(z.toJSONSchema(VariantSchema) as Record<string, unknown>) }],
    responses: { '302': { description: 'Redirect to the file' }, '404': errorResponse('No such item, or it has no file of this variant') },
  }),
});

export function buildOpenApiDocument(baseUrl: string) {
  const libraryId = pathParam('libraryId', 'The library id');
  const albumId = pathParam('albumId', 'The album id; an album is the result collection of one project');
  const itemId = pathParam('itemId', 'The item id');

  return {
    openapi: '3.1.0',
    info: {
      title: 'Remix Studio Open API',
      version: '1',
      description: [
        'Read and add to the libraries and project albums of the Remix Studio account that authorized the token.',
        '',
        'Authorization: an OAuth 2.1 access token (authorization code with PKCE; the server metadata is at /.well-known/oauth-authorization-server) or a personal access token created on the Connected apps page, sent as `Authorization: Bearer <token>`.',
        '',
        'Lists are paged by cursor, newest first by default. To sync, keep the newest createdAt you have seen and ask for createdAfter it with order=asc.',
        '',
        'The API only adds: fields and endpoints are never renamed, retyped or removed. Nothing here edits or deletes existing records.',
      ].join('\n'),
    },
    servers: [{ url: `${baseUrl}/api/open` }],
    tags: [{ name: 'Libraries' }, { name: 'Albums' }, { name: 'Uploads' }, { name: 'Token' }],
    components: {
      securitySchemes: {
        bearer: {
          type: 'oauth2',
          description: 'OAuth 2.1 access token, or a personal access token used as a bearer token.',
          flows: {
            authorizationCode: {
              authorizationUrl: `${baseUrl}/authorize`,
              tokenUrl: `${baseUrl}/token`,
              refreshUrl: `${baseUrl}/token`,
              scopes: Object.fromEntries(OPEN_API_SCOPES.map((scope) => [scope, SCOPE_DESCRIPTIONS[scope]])),
            },
          },
        },
      },
      schemas: components(),
    },
    paths: {
      '/token': {
        get: operation({ id: 'getToken', summary: 'What the token in use may do', scopes: [...OPEN_API_SCOPES], tag: 'Token', responses: { '200': json('TokenInfo', 'The token\'s scopes') } }),
      },
      '/libraries': {
        get: operation({ id: 'listLibraries', summary: 'List libraries', scopes: ['library:read'], tag: 'Libraries', parameters: queryParameters(LibraryListQuerySchema), responses: { '200': json('LibraryPage', 'One page of libraries'), '400': errorResponse('A query parameter is invalid') } }),
        post: operation({ id: 'createLibrary', summary: 'Create a library', scopes: ['library:write'], tag: 'Libraries', body: 'CreateLibrary', responses: { '201': json('Library', 'The new library'), '400': errorResponse('The body is invalid') } }),
      },
      '/libraries/{libraryId}': {
        get: operation({ id: 'getLibrary', summary: 'Get a library', scopes: ['library:read'], tag: 'Libraries', parameters: [libraryId], responses: { '200': json('Library', 'The library'), '404': errorResponse('No such library') } }),
      },
      '/libraries/{libraryId}/items': {
        get: operation({ id: 'listLibraryItems', summary: 'List the items of a library', scopes: ['library:read'], tag: 'Libraries', parameters: [libraryId, ...queryParameters(ItemListQuerySchema)], responses: { '200': json('LibraryItemPage', 'One page of items'), '400': errorResponse('A query parameter is invalid'), '404': errorResponse('No such library') } }),
        post: operation({
          id: 'createLibraryItem',
          summary: 'Add an item to a library',
          description: 'A text library takes { text, title?, tags? }. An image, video or audio library takes { uploadId, title?, tags? }, where the upload is ready and of the library\'s type.',
          scopes: ['library:write'],
          tag: 'Libraries',
          parameters: [libraryId],
          body: 'CreateLibraryItem',
          responses: { '201': json('LibraryItem', 'The new item'), '400': errorResponse('The body is invalid'), '404': errorResponse('No such library or upload'), '409': errorResponse('The upload is not ready'), '415': errorResponse('The upload is not of the library\'s type') },
        }),
      },
      '/libraries/{libraryId}/items/{itemId}': {
        get: operation({ id: 'getLibraryItem', summary: 'Get a library item', scopes: ['library:read'], tag: 'Libraries', parameters: [libraryId, itemId], responses: { '200': json('LibraryItem', 'The item'), '404': errorResponse('No such library or item') } }),
      },
      '/libraries/{libraryId}/items/{itemId}/files/{variant}': fileRedirect('library:read', 'Libraries', 'getLibraryItemFile', 'libraryId'),
      '/albums': {
        get: operation({ id: 'listAlbums', summary: 'List albums', description: 'Every project has one album holding its results.', scopes: ['album:read'], tag: 'Albums', parameters: queryParameters(AlbumListQuerySchema), responses: { '200': json('AlbumPage', 'One page of albums'), '400': errorResponse('A query parameter is invalid') } }),
        post: operation({ id: 'createAlbum', summary: 'Create an album', description: 'Creates an empty project of the given type, whose album files can then be added to.', scopes: ['album:write'], tag: 'Albums', body: 'CreateAlbum', responses: { '201': json('Album', 'The new album'), '400': errorResponse('The body is invalid') } }),
      },
      '/albums/{albumId}': {
        get: operation({ id: 'getAlbum', summary: 'Get an album', scopes: ['album:read'], tag: 'Albums', parameters: [albumId], responses: { '200': json('Album', 'The album'), '404': errorResponse('No such album') } }),
      },
      '/albums/{albumId}/items': {
        get: operation({ id: 'listAlbumItems', summary: 'List the items of an album', scopes: ['album:read'], tag: 'Albums', parameters: [albumId, ...queryParameters(ItemListQuerySchema)], responses: { '200': json('AlbumItemPage', 'One page of items'), '400': errorResponse('A query parameter is invalid'), '404': errorResponse('No such album') } }),
        post: operation({
          id: 'createAlbumItem',
          summary: 'Add an item to an album',
          description: 'A text album takes { text, prompt?, tags? }. Other albums take { uploadId, prompt?, tags? }: image albums take images, video albums videos, audio albums audio.',
          scopes: ['album:write'],
          tag: 'Albums',
          parameters: [albumId],
          body: 'CreateAlbumItem',
          responses: { '201': json('AlbumItem', 'The new item'), '400': errorResponse('The body is invalid'), '404': errorResponse('No such album or upload'), '409': errorResponse('The upload is not ready'), '415': errorResponse('The upload is not the kind of file the album holds') },
        }),
      },
      '/albums/{albumId}/items/{itemId}': {
        get: operation({ id: 'getAlbumItem', summary: 'Get an album item', scopes: ['album:read'], tag: 'Albums', parameters: [albumId, itemId], responses: { '200': json('AlbumItem', 'The item'), '404': errorResponse('No such album or item') } }),
      },
      '/albums/{albumId}/items/{itemId}/files/{variant}': fileRedirect('album:read', 'Albums', 'getAlbumItemFile', 'albumId'),
      '/uploads': {
        post: operation({
          id: 'createUpload',
          summary: 'Start a file upload',
          description: 'Declares one file and returns an uploadUrl. PUT the raw bytes to it (not multipart) within 15 minutes; the URL works once. When the upload\'s status is ready, pass its id to a library or album item request. Supported: images (PNG, JPEG, WebP, GIF) up to 50 MB, videos (MP4, MOV, WebM, MKV) up to 200 MB, audio (MP3, AAC, M4A, WAV, OGG, WebM) up to 50 MB. The bytes are checked against the declared type.',
          scopes: ['library:write', 'album:write'],
          tag: 'Uploads',
          body: 'CreateUpload',
          responses: { '201': json('Upload', 'The upload, with its uploadUrl'), '400': errorResponse('The body is invalid'), '413': errorResponse('The file is larger than its type allows'), '415': errorResponse('The file type is not supported') },
        }),
      },
      '/uploads/{uploadId}': {
        get: operation({ id: 'getUpload', summary: 'Check an upload', scopes: ['library:write', 'album:write'], tag: 'Uploads', parameters: [pathParam('uploadId', 'The upload id')], responses: { '200': json('Upload', 'The upload; uploadUrl is always null here'), '404': errorResponse('No such upload') } }),
      },
    },
  };
}
