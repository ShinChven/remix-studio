# Open API

Remix Studio has a small REST API at `/api/open` for programs that work with a user's libraries and project albums: read them, create new ones, and add text or files to them. It never changes or deletes anything that already exists.

The full contract is an OpenAPI 3.1 document, served without authentication:

```
GET {APP_URL}/api/open/openapi.json
```

Generate a client from it, or read it alongside this page. The path has no version number: the API only grows, adding endpoints, optional parameters and response fields, and never renames or removes them. Clients should ignore fields they do not know.

## Authentication

Every other endpoint takes a bearer token:

```
Authorization: Bearer <token>
```

The token is either an OAuth access token or a personal access token. Both carry scopes, and the API checks them on every request:

| Scope | Allows |
| :--- | :--- |
| `library:read` | List and read libraries, their items and their files |
| `library:write` | Create libraries, add items to them, upload files |
| `album:read` | List and read project albums, their items and their files |
| `album:write` | Create projects, add items to their albums, upload files |
| `mcp:tools` | The [MCP endpoint](/integrations/mcp) only. It gives no access here. |

From 2.11.0, a token that also holds `mcp:tools` belongs to an AI agent, so libraries and albums the user has [hidden from AI agents](/concepts/assistant#hiding-libraries-projects-and-campaigns) are left out of its lists and answer `404`. Tokens without that scope are not affected.

A request whose token lacks the scope it needs gets `403` with `error.code` `insufficient_scope`, and a `WWW-Authenticate` header naming the scope:

```
WWW-Authenticate: Bearer realm="remix-studio", error="insufficient_scope", scope="library:write", resource_metadata="…/.well-known/oauth-protected-resource/api/open"
```

`GET /api/open/token` returns the scopes the current token holds, so a client can check before it starts.

### Personal access tokens

On the **Connected apps** page, open **Access tokens**, choose **New token**, and tick the scopes the program needs. The token is shown once. Personal access tokens suit scripts and programs you run yourself.

### OAuth

A program used by other people should use OAuth 2.1 with PKCE (`S256`). Discovery follows RFC 8414 and RFC 9728:

- `/.well-known/oauth-authorization-server`: the endpoints and every supported scope.
- `/.well-known/oauth-protected-resource/api/open`: this API as a protected resource, with its scopes.

Register with `POST /register` (RFC 7591), or register a client by hand on the **Connected apps** page, under **Authorized apps → OAuth clients you registered**. Then send the user to `/authorize` with a `scope` parameter listing what you need, space-separated:

```
/authorize?response_type=code&client_id=…&redirect_uri=…&code_challenge=…&code_challenge_method=S256&scope=library:read%20album:read
```

The consent page shows the user each scope in plain words. A scope the server does not know is rejected with `error=invalid_scope`. A request with no `scope` asks for `mcp:tools`, which does not work here, so always send one. Exchange the code at `/token`; refresh tokens rotate on every use.

The user sees each authorized app, what it may do and when it last connected under **Connected apps → Authorized apps**, and can revoke it there.

## Conventions

- **JSON.** Request bodies are `application/json`, at most 256 KB. Unknown fields in a body are rejected.
- **Timestamps** are ISO 8601 in UTC.
- **Absent values are `null`**, never missing. A field present in the schema is always present in the response.
- **Errors** share one shape, with a stable `code` and a human-readable `message`:

  ```json
  { "error": { "code": "not_found", "message": "Library not found." } }
  ```

  | Status | `code` |
  | :--- | :--- |
  | 400 | `invalid_request` |
  | 401 | `unauthorized` |
  | 403 | `insufficient_scope`, `quota_exceeded` |
  | 404 | `not_found` |
  | 409 | `conflict` |
  | 413 | `payload_too_large` |
  | 415 | `unsupported_media_type` |
  | 429 | `rate_limited` |
  | 500 | `server_error` |

- **Ownership.** A token acts as the user it belongs to. Another user's library, album, item or upload answers `404`, the same as one that does not exist.

## Read one library

Create a [personal token](#personal-access-tokens) with only `library:read`. Supply the token through your local secret manager as `STUDIO_TOKEN` and set `STUDIO_URL` to your Studio origin without a trailing slash. These requests only read data.

```bash
curl -fsS -H "Authorization: Bearer $STUDIO_TOKEN" "$STUDIO_URL/api/open/token"
curl -fsS -H "Authorization: Bearer $STUDIO_TOKEN" "$STUDIO_URL/api/open/libraries?limit=1"
```

The first response should contain `library:read` in `scopes`. The second returns a `data` array with up to one library and a `nextCursor`. An empty array is valid for a new account. Use the returned ID in the library items endpoint below. A 401 means the credential was rejected. For 403 check the required scope before issuing another token. [Revoke test access](/integrations/connected-apps#disconnect-or-replace-a-credential) when finished.

## Libraries

```
GET  /api/open/libraries
POST /api/open/libraries
GET  /api/open/libraries/{libraryId}
GET  /api/open/libraries/{libraryId}/items
POST /api/open/libraries/{libraryId}/items
GET  /api/open/libraries/{libraryId}/items/{itemId}
GET  /api/open/libraries/{libraryId}/items/{itemId}/files/{variant}
```

A library has a `type`: `text`, `image`, `video` or `audio`, and holds items of that one kind. `GET /api/open/libraries?type=image` lists only image libraries.

Create one with:

```json
{ "name": "Reference poses", "description": "Optional", "type": "image" }
```

## Albums

```
GET  /api/open/albums
POST /api/open/albums
GET  /api/open/albums/{albumId}
GET  /api/open/albums/{albumId}/items
POST /api/open/albums/{albumId}/items
GET  /api/open/albums/{albumId}/items/{itemId}
GET  /api/open/albums/{albumId}/items/{itemId}/files/{variant}
```

An album is a project's album, and `albumId` is the project's id. Its `type` is the project's: `image`, `text`, `video`, `audio`, `comfyui` or `civitai`. Filter with `type` and `status` (`active`, `archived`).

`POST /api/open/albums` creates an empty project to collect items in:

```json
{ "name": "Imported", "type": "image" }
```

Only `image`, `text`, `video` and `audio` projects can be created here.

## Items

Every item has a `kind`: `text`, `image`, `video` or `audio`. Read it first and branch on it; the other fields follow from it.

A text item carries `text`:

```json
{
  "kind": "text",
  "id": "…",
  "libraryId": "…",
  "title": "Lighting notes",
  "tags": ["studio"],
  "text": "Soft key light from the left…",
  "createdAt": "2026-12-01T09:30:00.000Z",
  "updatedAt": "2026-12-01T09:30:00.000Z"
}
```

A media item carries its `size` in bytes and `files`:

```json
{
  "kind": "image",
  "id": "…",
  "libraryId": "…",
  "title": "pose-01.png",
  "tags": [],
  "size": 1843210,
  "files": {
    "raw":   { "url": "https://…", "mimeType": "image/png",  "expiresAt": "2026-12-01T10:30:00.000Z" },
    "opt":   { "url": "https://…", "mimeType": "image/jpeg", "expiresAt": "2026-12-01T10:30:00.000Z" },
    "thumb": { "url": "https://…", "mimeType": "image/jpeg", "expiresAt": "2026-12-01T10:30:00.000Z" }
  },
  "createdAt": "…",
  "updatedAt": "…"
}
```

Album items have `albumId` and `prompt` in place of `libraryId` and `title`, no `updatedAt`, and for media also `aspectRatio`, `resolution` and `duration` (seconds), each `null` when unknown.

### File variants

| Variant | What it is |
| :--- | :--- |
| `raw` | The original file, byte for byte |
| `opt` | A web-sized JPEG of an image, or a JPEG frame of a video. `null` if the server has none. |
| `thumb` | A small JPEG preview. `null` if the server has none. |

Audio items have only `raw`.

File URLs are signed and expire at `expiresAt`, usually after an hour. `expiresAt` is `null` when the server serves files from a public address. Do not store the URLs. Store the item id and ask again, or request

```
GET …/items/{itemId}/files/{variant}
```

which answers `302` to a fresh URL. It answers `404` for a variant the item does not have.

## Listing and syncing

List endpoints return a page:

```json
{ "data": [ … ], "nextCursor": "eyJ…" }
```

| Parameter | Meaning |
| :--- | :--- |
| `limit` | 1 to 100, default 50 |
| `cursor` | The `nextCursor` of the previous page. `null` means there are no more pages. |
| `order` | `desc` (newest first, the default) or `asc` |
| `createdAfter`, `createdBefore` | ISO 8601 bounds on `createdAt`, exclusive |
| `tag` | Item lists only. Repeat it (`tag=a&tag=b`) to require every tag. |

Pages are ordered by `createdAt`, then `id`, so a cursor stays valid while new items arrive. Keep the other parameters the same when you pass a cursor.

There is no change feed. To pick up new items, remember the newest `createdAt` you have and ask for `order=asc&createdAfter=<that time>`. Items are never edited through this API, but the user can edit or delete them in the app, so a client that mirrors content should check again from time to time.

## Uploading files

Files take three steps, so their bytes never travel inside a JSON body.

**1. Declare the file.** Needs `library:write` or `album:write`.

```bash
curl -X POST "$APP_URL/api/open/uploads" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"filename":"pose-01.png","mimeType":"image/png","size":1843210}'
```

The response is an upload with `status` `awaiting_upload`, an `id` and a one-time `uploadUrl`, valid until `uploadUrlExpiresAt` (15 minutes).

**2. Send the bytes** to `uploadUrl` with `PUT`. The URL carries its own token, so send no `Authorization` header:

```bash
curl -T pose-01.png "$UPLOAD_URL"
```

The server checks the size you declared and the file's real type, and makes the `opt` and `thumb` variants. `GET /api/open/uploads/{uploadId}` shows `status` `processing` while it works, then `ready`, or `failed` with an `error`.

**3. Add it** to a library or album:

```bash
curl -X POST "$APP_URL/api/open/libraries/$LIBRARY_ID/items" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"uploadId":"'$UPLOAD_ID'","title":"Pose 1","tags":["pose"]}'
```

An upload can be added to several destinations, each getting its own copy, until it expires 24 hours after it was declared. It counts toward the user's storage until then.

The file's kind must match the destination: an image library takes images, an audio album takes audio. A `comfyui` or `civitai` project takes videos when its output format is MP4 and images otherwise. A mismatch answers `415`. Adding a file that would put the user over their storage limit answers `403` `quota_exceeded`.

### Adding text

Text libraries and text albums take text directly, with no upload:

```json
{ "text": "A portrait lit from one window…", "title": "Optional", "tags": ["portrait"] }
```

An album item uses `prompt` in place of `title`.

## Rate limits

The following defaults apply per token and per running server process.

| Requests | Limit |
| :--- | :--- |
| Reads | 600 a minute |
| Adding items | 120 a minute |
| Creating libraries and albums | 30 an hour |
| Uploads | 120 every 10 minutes |

Over a limit, the API answers `429` `rate_limited` with a `Retry-After` header in seconds. Repeated requests with an invalid token from one address are turned away for a while, also with `429`.

### Configure limits (unreleased)

Server operators can override the [rate limit settings](/guide/configuration#open-api-rate-limits) in the app environment. Each window starts with the first request. Authentication failures are counted per known client IP. All other limits apply independently to each token.

Higher upload rates can increase image processing and storage load for all users. To allow 120 uploads per minute, set only `OPEN_API_UPLOAD_WINDOW_SECONDS=60` in the app environment. Restart the app, or recreate the app container when using the updated Compose file. This resets in-memory counters. Existing clients with a fixed delay still need a shorter delay to use the extra capacity.

During an import, check that upload declarations beyond the first 120 succeed after the first minute. On HTTP 429, wait for `Retry-After` before retrying. Check which endpoint returned the error, since adding items has its own budget. Remove the override and restart or recreate the app to restore the default.

## CORS

The API answers cross-origin requests from any origin. It authenticates only by bearer token and never reads cookies, so a page on another site cannot act with a signed-in user's session. Keep tokens out of code that is served to other people's browsers.
