# MCP & MCP Apps

Remix Studio exposes a streamable HTTP **Model Context Protocol (MCP)** endpoint at `/mcp`. It lets an external client work with the same user-scoped libraries, projects, models, generation batches, storage summaries, campaigns, and posts used by the web interface.

The built-in [Multi-Agent Assistant](/concepts/assistant) runs on the same tool registry and renders the same interactive **MCP Apps** views, while differing in authentication and write confirmation.

## Preview your first change

Connect a client using [Connected apps](/integrations/connected-apps). Follow the HTTP examples to [discover tools](/integrations/mcp-http-client#discovering-tools), call `get_current_account` and verify the intended account. Then [preview a new text library](/integrations/mcp-http-client#calling-a-write-tool). Check the proposed name and type. Stop at the preview to leave the account unchanged.

If approved, repeat with identical arguments and the returned confirmation hash. Inspect the result and list libraries to verify exactly one new library. If the response was lost, check the list before retrying. Any change to the proposed arguments needs a fresh preview. The in-app tool picker and Auto mode do not govern this client.

## Capabilities

Available MCP capabilities include:

- Create [libraries](/concepts/libraries) and create text prompts, including **batch prompt creation**.
- **Search** library items across libraries, or browse a single library with pagination and tag filters.
- **Update** a single text prompt's content, title, or tags with `update_prompt`.
- **Delete** one or more items from a library of any type with `delete_library_items` (up to 100 per call). Deleted items go to the Recycle Bin, where they can be restored; their files are removed when the bin is emptied.
- **Manage assistant skills**, the preset prompts inserted from the chat composer: `list_skills` reads or searches them, `create_skill` and `update_skill` write them, and `delete_skill` removes one permanently. Skills are kept apart from libraries.
- **Inspect** storage usage, albums, libraries, library items, and usable model/provider pairings.
- **Browse** the items inside a project album with `get_album_items`, including each item's filename, prompt, tags, `sourceItems` (`{ libraryId, itemId }` pairs of the library items it was drafted from), format, aspect ratio, size, and storage keys, plus a `tagCounts` roll-up of every tag in the album. Filter with `tags` and `tag_match`.
- **Read one item by ID** with `get_album_item` (its full prompt, `sourceItems` and, for a text project, the full generated text, with the project's name and link) or `get_library_item` (the full text, or the storage key of a media item, with the library's name, type and link). Both take the IDs from a reference the user copied with **Copy ID for AI** — see [item references](#item-references).
- **Tag album items** with `tag_album_items` — `add`, `remove`, or `replace` tags on the ids given in `item_ids`, or on every item in the album with `all_items`, optionally narrowed by `filter_tags` and `aspect_ratios`.
- **Rename album items** with `rename_album_items` — rename specific items with `updates`, or batch-replace / prepend / strip filename prefixes across `item_ids` or `all_items` with `old_prefix` and `new_prefix` while keeping storage keys, thumbnails, optimized files, and originating job records in sync.
- **Look over an album** with `view_album_items`: numbered contact sheets of up to 16 thumbnails each, 64 items per call, or up to 6 images on their own for a closer look. The model sees the images and gets a map from each number to its item id.
- **Download** stored files with `get_file_urls`, which converts internal storage keys into temporary presigned URLs (optionally as save-as download links).
- **Upload** image, video and audio files with `create_upload`, then add them to a library (`add_files_to_library`), pin them in a project workflow (`uploadId` on `update_project` / `create_project_with_workflow` items), or post them to a campaign (`create_posts_from_files`, `add_media_to_post`). See [file uploads](#file-uploads).
- **Export** a project album as a .zip with `export_project_album`, or a whole project as a portable bundle with `export_project`. Album exports can carry a watermark; see [watermarks](#watermarks).
- **Write posts** with `create_post` and `update_post`: text, schedule, the AI-generated label (`aiGenerated`) and the post's `tags`. `get_post` and `get_post_text` return them. See [Tags](/concepts/campaigns#tags) for where tags are sent.
- **Turn album images into posts** with `create_posts_from_album_items`: up to 100 draft posts per call, each with text and 1–20 images or videos, watermarked as they are copied in. See [album to campaign](#album-to-campaign).
- **Manage project groups and notes**: `list_project_groups`, `create_project_group`, `update_project_group`, and `delete_project_group` organize projects into groups; `list_project_notes`, `get_project_note`, `create_project_note`, `update_project_note`, `append_project_note`, and `delete_project_note` manage per-project Markdown notes.
- **Manage Ultra HDR**: configure auto-generation and defaults (`update_project_hdr_settings`), inspect album HDR state and brightness stats (`get_album_hdr_items`, `inspect_album_images_for_hdr`), save parameters (`update_album_hdr_params`), queue gain maps (`generate_album_hdr_gainmaps`, returning `enqueued`, `skipped`, and `inFlight` counts), export Ultra HDR ZIPs (`export_album_hdr`), and manage custom presets (`list_hdr_presets`, `create_hdr_preset`, `update_hdr_preset`, `delete_hdr_preset`).
- **Create and update** workflow-backed projects, including [Civitai projects](#civitai-projects).
- **Stage and run generation**: `draft_jobs` builds draft jobs from a project's workflow, `start_jobs` queues all of them or a chosen number and creates a tracked generation batch, `get_generation_batch` checks live batch progress and outputs, and `get_project_job_counts` reports drafts, queue depth, completed runs, and album totals.
- **Monitor the queue** across every project with `get_queue_status`, which returns the counts behind the [queue monitor](/concepts/queue) page — running, queued, failed, and provider slots — with `breakdown` reproducing either tab of that page (`providers` for each provider queue's slots, limit, and depth; `projects` for each project holding jobs), and never the job list itself.
- **Clear failed jobs** with `clear_failed_jobs`, the same action as the queue monitor's clear buttons — scoped to one project (`projectId`), one provider queue (`providerId`), or the whole account when neither is given.

Write and destructive tools are **confirmation-gated**. Before confirming `delete_library_items`, check the library ID, item IDs and count. Clearing failed jobs also requires confirmation.

### Exports

From 2.11.0, bundle exports preserve HDR gain maps and the app and MCP use the same export service. Check the installed server's tool schema before choosing newer options.

`export_project_album` archives the media saved in a project's album — the **entire album by default**, or just the ids passed in `item_ids`. `export_project` archives a whole project (settings, workflow, album metadata, and every media file they reference) as a bundle another Remix Studio installation can import.

Both are queued in the background, exactly like an export started from the web interface:

- The call waits up to `wait_seconds` (default 120, max 600) and returns `downloadUrl` once the archive is ready — a temporary link valid for about 24 hours.
- If the archive is still building when the wait runs out, the response carries `status`, `filesArchived`/`filesTotal`, and a `taskId`. Re-call the same tool with `task_id` to keep waiting; do not start a second export.
- Finished archives appear in the user's exports list and count against their storage quota, so an export can be refused with a storage-limit error.

### Watermarks

The tools that copy or export images take the same two watermark inputs, and draw it with the same code as the web app:

- `watermark`: `"saved"` draws the user's post watermark, the one set on the campaign and export watermark screens; `"none"` draws nothing. Read the saved one with `get_watermark_settings`.
- `watermarkSettings` (`watermark_settings` on `export_project_album`): a watermark for this call only, without changing the saved one — `text`, `position`, `color`, `opacity`, `fontSize` and `padding`. It wins over `watermark`.

| Tool | Default |
| :--- | :--- |
| `create_posts_from_album_items`, `add_media_to_post` | `"saved"` |
| `export_project_album`, `export_album_hdr` | `"none"` |

`preview_watermark` draws a watermark on 1–4 images at full size, exactly as posts and exports will, and returns them scaled to 1024 px so the model can check the position, size and contrast before committing to it. It saves nothing. Videos are never watermarked.

`watermark_image` watermarks a single album or library image (with optional `version` and `maxDimension`) and returns a short-lived direct download URL for `<name>_watermark.jpg` that can be fetched without an `Authorization` header (for example with `curl -L`). Nothing is written to storage and the source item stays unchanged.

`export_album_hdr` with a watermark gives Ultra HDR JPEGs with the watermark drawn on the image and held at no boost on the gain map, so it looks the same on HDR and SDR screens. See [Ultra HDR](/concepts/ultra-hdr#watermarks).

### Album to campaign

A typical run, from "pick the best 20 and post them with my watermark":

1. `view_album_items` to look over the album and choose.
2. `preview_watermark` on one or two of the chosen images.
3. `create_campaign`, or `list_campaigns` for an existing one.
4. `create_posts_from_album_items` with the posts, each listing its media in order. Items may be given as plain ids with the call's `projectId`, or as `{ itemId, projectId }` / `{ itemId, libraryId }`; one item may appear in several posts.
5. `update_post` with `tags` for posts that should carry them: posts are created without tags.
6. `schedule_post` for each draft.

`create_posts_from_album_items` runs in the background on the same queue as the web's batch create. It waits up to `wait_seconds` (default 60, max 300) and returns every post's id, or a `taskId` while it is still running: call it again with just `taskId` to keep waiting. Posts that cannot be made (an item was deleted, or storage ran out) are reported one by one; the rest are still created.

A post may hold more media than one platform takes. When it is published, each channel keeps what it can — X up to 20 images or one video, Threads and Instagram up to 20 items, DeviantArt the first image — so put the image that matters most first.

### File access

Read tools return **storage keys**, not links. To fetch, view, or download a file, pass those keys to `get_file_urls`:

- Accepts up to 50 keys per call, with `expires_in` between 60 and 86400 seconds (default 1 hour) and `download: true` for an attachment (save-as) URL.
- Signs a key only when it is still referenced by media the authenticated user owns — library items, album items, job outputs, project workflow items, or campaign post media. Everything else is returned under `denied` with a reason, and values that are already absolute URLs are rejected as needing no signing.
- Returned URLs are temporary; request new ones rather than reusing expired links. When the deployment sets `S3_PUBLIC_CUSTOM_DOMAIN`, storage returns a direct public URL instead of a signed one.

### File uploads

File bytes never travel inside a tool call. A client that has the file on disk (a shell, a script, a code sandbox) stages it first and attaches it second:

1. **Stage.** `create_upload` takes each file's `filename`, `mimeType` and exact `size` in bytes and returns an `uploadId` and a one-time `uploadUrl`, plus a ready `curl` command. It needs no confirmation, because staging changes nothing the user can see.
2. **Send the bytes.** `PUT` the raw file to the `uploadUrl` — `curl -sS -T hero.png "<uploadUrl>"`. No `Authorization` header and no multipart encoding: the single-use token in the URL is the credential. A successful upload answers `200` with `"status": "ready"`.
3. **Attach.** Pass the `uploadId` to one of the attach tools, which go through the normal [confirmation protocol](#write-confirmation-protocol):

| Destination | Tool | What it creates |
| :--- | :--- | :--- |
| Image, video or audio library | `add_files_to_library` | A library item per file; the title defaults to the file name |
| Project workflow | `update_project`, `create_project_with_workflow` | An `image`, `video` or `audio` item with `uploadId` instead of `value` |
| Campaign | `create_posts_from_files` | One draft post per image or video, with the post watermark applied |
| Existing post | `add_media_to_post` | A post media item, watermarked and ready at once |

Rules the server enforces:

- Supported types are images (PNG, JPEG, WebP, GIF; up to 50 MB), videos (MP4, MOV, WebM, MKV; up to 200 MB) and audio (MP3, AAC, M4A, WAV, OGG, WebM; up to 50 MB) — the same limits as uploads in the web app.
- The type is detected from the file's bytes. A file declared as an image whose contents are audio is refused, and so is a body whose length differs from the declared `size`.
- An `uploadUrl` accepts one `PUT` and expires after 15 minutes. A staged file can be attached any number of times for 24 hours; each attach makes its own copy, then the staged file is deleted.
- Staged files count toward the storage quota until they are deleted, and `create_upload` refuses files that would not fit. `get_storage_usage` reports them under `staging`.
- `get_upload` reports each upload's status: `awaiting_upload`, `processing`, `ready`, or `failed` with an `error`.

These tools are offered to external MCP clients only. The in-app assistant has no way to send file bytes, so it does not see them.

### Civitai projects

`create_project_with_workflow` and `update_project` take type `civitai`. Set `providerId` to a Civitai provider — `list_available_models` lists them under `civitaiAccounts` — leave `modelConfigId` out, and put the shared settings in `civitaiSettings`, including `mediaType: "video"` and `video` (engine, resolution, length…) for a video project. The workflow also takes:

| Item type | Holds |
| :--- | :--- |
| `checkpoint` | Images only; exactly one item, whose `models` lists one or more checkpoints by Civitai link or AIR — one per job |
| `lora` | Any number; each lists one or more LoRAs, LyCORIS, DoRAs or embeddings with their strengths — one per job |
| `negative_text`, `negative_text_library` | Text or a text library that feeds the negative prompt |

Models are resolved with the project's Civitai account and reused as they are when carried forward from `get_project`. `draft_jobs` drafts Civitai combinations like any other.

### Prepare postcards for a Runner

Use the [Coastal postcards workflow](/guide/first-project) with a registered machine. The client needs its own MCP access. A machine's Runner credential only authorizes the worker. For external writes, [preview and confirm each change](#write-confirmation-protocol). The built-in [Assistant example](/concepts/assistant#prepare-postcards-for-a-runner) uses its own approval settings.

1. Call `list_available_models` with `{"category":"image","query":"RemixRunner"}`. Take `providerId` and `modelConfigId` from the same returned entry. Check [which machine can take it](/integrations/runner-jobs#get-a-model-into-the-picker). A listed version can be offline.
2. Use `get_project` and `get_project_job_counts` with the project ID. Verify the two enabled text libraries, two eligible items each, **Shuffle** off and an empty draft list. If needed, use `update_project` to set the provider and model. Only add a [`runner_lora` step](#loras-on-a-remix-runner) if offered. Extra choices [change the count](/concepts/workflows#compare-or-combine-runner-loras).
3. For the original four combinations, call `draft_jobs` with `{"projectId":"YOUR_PROJECT_ID","count":4}`, substituting the actual ID. Stop here. Check the returned project URL and review **Drafts**. Repeating the call adds more drafts.
4. **Only after review**, start one job with `start_jobs` using `{"projectId":"YOUR_PROJECT_ID","count":1}`. This queues the **oldest draft** using its saved provider. Studio breaks ties by job ID, so the oldest draft may differ from the first row you see. Omitting `count` starts **all** drafts. To choose a particular row, use **Run Job** in Studio instead. Eligible Runners receive the prompt and references. Hosted generation or Colab can incur charges.
5. Pass the returned `batchId` to `get_generation_batch`. Check for one successful job and one album result, with three drafts left in the project. On failure inspect [the original job](/integrations/runner-jobs#waiting-for-a-runner) before queuing another.

### LoRAs on a Remix Runner

From 2.11.0, a Remix Runner model that takes LoRAs has `loras` in its `list_available_models` entry: `max`, the most one job can use, and `items` with each LoRA's `key`, `name`, `strength` and `trigger` words. Add one to a workflow with an item of type `runner_lora`, whose `loras` lists one or more by `key`, each with an optional `strength`. One item gives each job one of its LoRAs, and separate items all apply. The Civitai type `lora` does not work here. See [Add a LoRA](/integrations/runner-jobs#add-a-lora).

### ComfyUI projects

[ComfyUI projects](/concepts/comfyui) are set up in the app, since they start from an exported workflow graph; an agent can read them, draft their jobs and start them.

### Item references

**Copy ID for AI** in the app copies a reference that names the item and its parent, because every tool that acts on an item needs both. A project, which has no parent, names only itself:

| Reference | Tools it fills |
| :--- | :--- |
| `project:<projectId>` | `get_project`, `update_project`, `draft_jobs`, `start_jobs`, `get_album_items` and every other tool that takes a project id |
| `library:<libraryId>/item:<itemId>` | `get_library_item`, `update_library_item`, `update_prompt`, `delete_library_items` (`item_ids`) |
| `project:<projectId>/album-item:<itemId>` | `get_album_item`, `tag_album_items`, `rename_album_items`, `export_project_album` (`item_ids`) |
| `campaign:<campaignId>/post:<postId>` | `get_post`, `get_post_text`, `update_post`, `update_post_text`, `add_media_to_post`, `schedule_post` |

The server's instructions describe these shapes to the client, so a user can paste one into the chat and the agent reads or changes exactly that item.

### Live page updates

Open Remix Studio pages show what an MCP client changes without a reload: a library the client creates appears in the libraries list, prompts it adds appear on the library page, a workflow it replaces with `update_project` appears in the open project, and posts it creates or edits appear on the campaign and post pages. Each signed-in browser tab keeps one change feed for its user; see [live updates](/concepts/projects#live-updates).

### Record links

Tools return absolute Remix Studio links next to the raw ids, so a client can show the user where a record lives instead of quoting an id:

- `url` — the library, project, campaign, or post the call is about (`list_libraries` entries, `get_project`, `create_campaign`, `get_post`, …).
- `libraryUrl` / `projectUrl` / `campaignUrl` — the parent record when it is context for something else (`search_library_items` results, `get_album_items`, post tools).

The origin comes from `APP_URL` when it is configured; otherwise the server falls back to the origin of the incoming MCP request (honoring `X-Forwarded-Proto` / `X-Forwarded-Host`). Set `APP_URL` to the browser-visible origin of your deployment so the links are shareable.

### Interactive views (MCP Apps)

Clients that support the [MCP Apps](https://modelcontextprotocol.io/extensions/apps) extension (`io.modelcontextprotocol/ui`) — as well as Remix Studio's built-in [Multi-Agent Assistant](/concepts/assistant#interactive-mcp-apps-in-chat) — render tool results as interactive views inline in the conversation instead of raw JSON:

| Tool | View | What it renders |
|------|------|-----------------|
| `get_album_items`, `get_library_items`, `create_prompt`, `batch_create_prompts` | `media-grid` | Thumbnail grid with tag filters, paging, text cards, and a full-size viewer for images, video, and audio. |
| `get_project`, `create_project_with_workflow`, `update_project`, `draft_jobs`, `get_project_job_counts` | `project-preview` | Project overview with configuration, workflow steps, and draft/queue/album counts. |
| `start_jobs`, `get_generation_batch` | `generation-batch` | Live progress tracker and generated outputs for a batch of jobs started together. |
| `get_queue_status` | `queue-monitor` | Queue totals, slot usage, and per-project or per-provider rows. Refreshes itself while jobs are running or queued. |
| `get_post` | `post-preview` | The post's text, media, schedule, and per-account publishing status. |

Each tool names its view in `_meta.ui.resourceUri` (a `ui://remix-studio/…` resource). Views follow the host's theme and locale, and their links open through the host bridge. Paging, filters, and refresh call the same read-only tools again through the host.

Media in a view loads from presigned storage URLs. The server signs them into the result's `_meta`, which clients pass to the view but keep out of the model's context, and adds the storage origin to the view's content security policy. The browser displaying the view must be able to reach that origin, the same as when the app shows media, so set `S3_PUBLIC_ENDPOINT` when the internal endpoint is not public.

Clients without MCP Apps support ignore the metadata and show the usual text result. The views are built into `dist/mcp-apps` by `npm run build` (or `npm run build:mcp-apps` on its own); a dev server without that build serves a placeholder telling you to run it.

## Authentication

MCP requests require a bearer token obtained through either:

- **OAuth 2.0 authorization code flow**, with PKCE support and refresh tokens.
- A **personal access token (PAT)** created in Remix Studio.

Manage connections on the **Connected apps** page, which also lists every MCP tool and its approximate token cost. PATs are shown only when created, are stored as hashes, can have an expiry, and can be revoked. A token reaches `/mcp` only if it holds the `mcp:tools` scope, which is the default for OAuth clients that ask for no scope; tokens without it get `403 insufficient_scope`. All MCP tools and enforce the authenticated user's ownership in their handlers.

OAuth discovery metadata is available at:

- `/.well-known/oauth-authorization-server`
- `/.well-known/oauth-protected-resource`

The related endpoints are `/register`, `/authorize`, and `/token`. Dynamically registered clients are tied to the account that created them. The server rotates OAuth refresh tokens and detects reuse outside its recovery grace window.

## Client Configuration with a PAT

```json
{
  "mcpServers": {
    "remix-studio": {
      "type": "http",
      "url": "http://localhost:3000/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_MCP_TOKEN"
      }
    }
  }
}
```

Replace the origin with the public `APP_URL` of your deployment. Use HTTPS outside local development because the token grants access to your Remix Studio data.

For clients without MCP support — scripts, `curl`, a language with no MCP SDK — the endpoint can be driven as plain JSON-RPC over HTTP. See [Calling MCP Tools over HTTP](/integrations/mcp-http-client).

## Tool Catalog

The exact schemas are returned by MCP tool discovery. At the current source version, the catalog is:

| Area | Read tools | Write/destructive tools |
| :--- | :--- | :--- |
| Account | `get_current_account` | — |
| Providers & models | `list_providers`, `search_available_models`, `list_available_models` | `create_provider`, `update_provider` |
| Libraries | `list_libraries`, `get_library_items`, `get_library_item`, `search_library_items` | `create_library`, `update_library`, `create_prompt`, `batch_create_prompts`, `update_prompt`, `update_library_item`, `batch_update_library_items`, `delete_library_items` |
| Assistant skills | `list_skills` | `create_skill`, `update_skill`, `delete_skill` |
| Projects & groups | `get_project`, `list_albums`, `get_album_items`, `get_album_item`, `view_album_items`, `list_project_groups`, `get_storage_usage` | `create_project_with_workflow`, `update_project`, `tag_album_items`, `rename_album_items`, `create_project_group`, `update_project_group`, `delete_project_group`, `export_project`, `export_project_album` |
| Project notes | `list_project_notes`, `get_project_note` | `create_project_note`, `update_project_note`, `append_project_note`, `delete_project_note` |
| Ultra HDR | `get_album_hdr_items`, `inspect_album_images_for_hdr`, `list_hdr_presets` | `update_project_hdr_settings`, `update_album_hdr_params`, `generate_album_hdr_gainmaps`, `export_album_hdr`, `create_hdr_preset`, `update_hdr_preset`, `delete_hdr_preset` |
| Jobs | `get_project_job_counts`, `get_generation_batch`, `get_queue_status` | `draft_jobs`, `start_jobs`, `clear_failed_jobs` |
| Files | `get_file_urls`, `get_upload` | `create_upload`, `add_files_to_library`, `create_posts_from_files` |
| Campaigns | `list_social_accounts`, `list_campaigns` | `create_campaign`, `update_campaign` |
| Posts | `list_posts`, `get_post`, `get_post_text`, `get_watermark_settings`, `preview_watermark`, `watermark_image` | `create_post`, `create_posts_from_album_items`, `update_post`, `update_post_text`, `add_media_to_post`, `schedule_post` |

Important boundaries:

- From 2.11.0, libraries, projects, project albums and campaigns the user has [hidden from AI agents](/concepts/assistant#hiding-libraries-projects-and-campaigns) are out of reach. Hidden libraries, projects and campaigns are not listed, `list_albums` marks a hidden album with `albumBlocked`, and a call that names something hidden fails with the code `agent_access_blocked`.
- `get_current_account` reports the account the token resolves to — the same account every other tool reads and writes. It never exposes secrets (no password hash, no token material) and cannot look up other users.
- Prompt creation is for **text libraries**. Deletion accepts up to 100 item IDs in one library of any type.
- `update_library_item` can update text content only for a text library; batch updates change titles/tags only and accept at most 100 items.
- `update_project` replaces the entire workflow when `workflowItems` is supplied. Call `get_project` immediately beforehand and carry forward every step that should remain.
- `draft_jobs` takes its prompts, provider, model, and generation settings from the project itself — set them with `update_project` first. It creates at most 10000 drafts per call; call it again for larger batches.
- `start_jobs` consumes drafts oldest first and runs generation against the saved provider, which may incur charges. Omit `count` to start every draft.
- `clear_failed_jobs` deletes failed job records only — drafts, queued, running, and completed jobs are untouched, and album items already saved survive. A cleared failure can no longer be retried. `projectId` and `providerId` are alternatives, not filters to combine; omitting both clears every failed job in the account. Pending jobs in an affected project are re-enqueued, so a project stalled behind failures resumes on its own.
- `tag_album_items` takes exactly one of `add`, `remove`, or `replace` per call. `replace` discards whatever other tags the items carried, and `replace: []` clears them entirely. Tags are normalised on write — trimmed, de-duplicated case-insensitively, capped at 64 characters each and 30 per item.
- Export tools are confirmation-gated writes because the archive they produce consumes the user's storage quota. Polling with `task_id` goes through the same protocol.
- `tags` on `create_post` and `update_post` replaces the post's tags, and `tags: []` clears them. They are normalised on write: a leading `#` removed, spaces collapsed, de-duplicated case-insensitively, capped at 50 characters each and 30 per post.
- Media added to a post must be an internal storage key already owned by the authenticated user and valid for that campaign, or an `uploadId` from `create_upload`.
- Image, video and audio workflow items may only name storage keys the authenticated user already owns (from `get_project`, `get_library_items` or `get_album_items`). The server fills in the thumbnail and optimized copy of a stored image or video. Use `uploadId` to pin a new file.
- Scheduling requires a valid time, an active channel on the campaign, and ready media.

## Write Confirmation Protocol

External MCP writes use an argument-bound two-call protocol:

1. Call the tool with the desired arguments and without `confirmed: true`.
2. The server returns a preview containing a summary, normalized arguments, and `confirmationHash`; no mutation has occurred.
3. Show that exact action to the user.
4. If approved, call the same tool again with the same arguments plus `confirmed: true` and the returned `confirmationHash`.

The hash binds approval to the tool name and normalized arguments. If any argument changes, the hash is rejected and a new preview is required.

Read-only tools do not need this protocol. External clients cannot use the in-app assistant's per-conversation approved-tools list.

## Workflow Update Safety

Project workflow updates are replacement operations, not patches to one step. A safe client sequence is:

1. Call `get_project`.
2. Start from the newly returned `workflowItems`.
3. Apply the requested edit while preserving order, selected tags, and disabled state.
4. Preview `update_project`.
5. Confirm the exact replacement.

This prevents a long-running conversation from silently dropping workflow edits made elsewhere.

## Inspecting the Server

During local development:

```bash
npm run mcp:inspect
```

The script launches the MCP Inspector against `http://localhost:3000/mcp`. Sign in or provide a token as required by the inspector.

For source-level details, see `server/mcp/tool-definitions.ts` and `server/mcp/tool-confirmation.ts`.
