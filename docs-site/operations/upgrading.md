# Upgrading

When pulling new changes, **always run database migrations before restarting the server**:

```bash
npx prisma migrate deploy
```

In Docker deployments, the application container runs `prisma migrate deploy` automatically on startup before launching the server.

## Pinning Versions

- For default-branch tracking, use the `latest` image tag.
- For stable production deployments, pin `REMIX_STUDIO_IMAGE` to a release tag such as `ghcr.io/shinchven/remix-studio:2.11.0`, or to `:2.11` to take patch releases automatically.

See [Docker Deployment](/guide/docker-deployment) for image-tag details.

## Compatibility Notes

- Normal upgrades do not automatically invalidate every current session. Individual security migrations or releases can change token/session behavior; read the release notes between your current and target versions.
- Reference URLs can use HTTP or HTTPS, but server-side provider and media fetches reject unsafe private/internal network targets.
- Database migrations are forward operations. Restore the pre-upgrade database and matching object-storage snapshot if a rollback requires an older schema.

## Version Notes

### 2.11.0

Eight migrations apply on startup. They add tables and columns and do not remove any. Follow the [upgrade procedure](#recommended-upgrade-procedure-docker).

| Migration | Effect to verify |
| --- | --- |
| `20261226120000_add_drive_project_import` | The project import screen can browse connected drives |
| `20261229100603_add_remix_runner` | Runner registrations, settings and tasks are available |
| `20261229111032_add_album_image_dimensions` | Image results can report actual dimensions |
| `20261230090000_add_agent_access_block` | Libraries, campaigns and project albums have agent visibility settings |
| `20261230100000_add_project_agent_block` | A whole project can be hidden separately from its album |
| `20261230110000_add_runner_authorization` | Runner authorization links and access expiry are available |
| `20261230120000_add_single_frame` | Projects using a start and end frame model offer **Use a single image as** |
| `20261231100000_add_runner_loras` | Workflows of runner models that take LoRAs offer **LoRA** in the add menu |

Notes for upgrading from 2.10.x:

- **Default Ultra HDR look**: **SoftHDR** replaces **Cinema natural** as the default. To keep the earlier look, choose **Cinema natural** in [Ultra HDR Studio](/concepts/ultra-hdr#built-in-presets) before generating.
- **Project bundles**: Import a bundle that holds Ultra HDR gain maps on 2.11.0 or later to keep them.
- **Agent visibility**: Nothing is hidden from AI agents until you [turn it on](/concepts/assistant#hiding-libraries-projects-and-campaigns).

Review [what's new](/whats-new#_2-11-0-—-run-models-on-your-own-machines). A project bundle alone cannot restore the database and connected services.

### 2.10.0

Three migrations apply on startup:

- `20261220120000_add_project_groups` — adds `ProjectGroup` and nullable `Project.groupId` (`onDelete: SetNull`).
- `20261220130000_add_project_notes` — adds `ProjectNote` for per-project Markdown notes.
- `20261223120000_add_assistant_instructions_memory` — adds `AssistantMemory` and two `AssistantSetting` columns. Assistant settings require this migration before they can be read.

Notes for upgrading from 2.9.x:

- **Queue Monitor API**: `GET /api/queue-status` now returns only the first 25 jobs per project or provider; fetch subsequent pages via `GET /api/queue-status/jobs`. Counts still cover every job.
- **Account-scoped storage & OAuth**: Approving an OAuth app now requires a complete, current session, authorization codes are single-use, and library/workflow/job/post/bundle writes refuse files owned by another account (`403 foreign_file`).
- **Project Assets replaces Manage Orphans**: Legacy `/project/:id/orphans` redirects to `/project/:id/assets?tab=unused`.

### 2.9.0

One migration applies on startup:

- `20261219120000_add_project_deleted_at` — adds `Project.deletedAt` so deleted projects move to the Recycle Bin instead of being deleted immediately.

### 2.8.0

No migrations. Open Original serves packaged Ultra HDR JPEGs on HDR-capable screens, album upload moved into the Album overflow menu, and duplicated projects keep their Ultra HDR settings.

### 2.7.0

One migration applies on startup:

- `20261217180000_add_post_tags` — adds campaign post tags.

### 2.6.0

One migration applies on startup:

- `20261217120000_add_post_ai_generated` — adds the post AI-generated disclosure flag.

Notes for upgrading from 2.5.x:

- Optional new channel env vars: `DEVIANTART_CLIENT_ID` / `DEVIANTART_CLIENT_SECRET` for DeviantArt and `INSTAGRAM_APP_ID` / `INSTAGRAM_APP_SECRET` for Instagram.

### 2.5.1

One migration applies on startup:

- `20261216120000_add_job_hdr_snapshot` — records the project's Ultra HDR settings on jobs when queued.
- The Docker image adds `libheif-examples` (`heif-convert`) for converting uploaded iPhone HEIC photos to JPEG.

### 2.5.0

Six migrations apply on startup:

- `20261210120000_add_oauth_token_last_used` — records when OAuth tokens were last used.
- `20261211120000_add_album_raw_purged_at` — tracks albums whose originals were purged to keep optimized copies only.
- `20261213020000_add_ultra_hdr` — adds `AlbumItemHdr` for Ultra HDR settings and gain map metadata.
- `20261213030000_add_trash_item_hdr` — keeps Ultra HDR settings on trashed items for restore.
- `20261213120000_add_ultra_hdr_presets` — adds user-saved Ultra HDR presets.
- `20261213180000_add_product_attach_to_existing` — supports attaching exports to existing Gumroad products.

Notes for upgrading from 2.4.x:

- Outside Docker, build `native/uhdr-itm/bin/uhdr_itm` and `ultrahdr_app` (or set `UHDR_ITM_BIN` / `UHDR_APP_BIN`) for Ultra HDR generation. See [Ultra HDR](/concepts/ultra-hdr#engine-and-deployment).

### 2.4.0

Two migrations apply on startup:

- `20261208120000_add_assistant_disabled_tools` — stores per-conversation disabled assistant tools.
- `20261208203300_add_provider_model_settings` — adds per-provider model enable/disable settings (`Provider.modelSettings`).

### 2.3.1

No migrations. Adds admin **Orphaned export archives** cleanup, export-project confirmation, immediate abort on deleted exports, and mobile layout fixes.

### 2.3.0

No migrations.

Notes for upgrading from 2.2.x:

- **Node 26**: The Docker image runs on Node 26. When running from source, use Node 26 so the runtime matches the image.

### 2.2.0

No migrations.

Notes for upgrading from 2.1.x:

- **S256 PKCE for public OAuth clients**: MCP clients registered without a secret must send an S256 `code_challenge`, and the `plain` method is refused for every client. Clients with a secret may still sign in without PKCE. A client that signed in without PKCE, or with `plain`, needs to switch to S256.
- **Campaign social accounts**: `POST` and `PUT /api/campaigns` answer 400 when any `socialAccountIds` entry belongs to another user.

### 2.1.0

Three migrations apply on startup:

- `20261129120000_rename_assistant_multi_agent` — renames the multi-agent tables, columns, indexes, and constraints in place; no data is lost.
- `20261129130000_add_assistant_auto_mode` — adds the per-conversation `autoMode` flag (off by default).
- `20261129140000_add_assistant_mode_preferences` — adds account-level Web Search and Auto mode defaults (off by default).

Notes for upgrading from 2.0.x:

- **Renamed API and tool names**: multi-agent routes now live under `/api/assistant/conversations/:id/multi-agent`, the coordinator tool is `get_multi_agent_status`, and lifecycle events are `multi_agent_started` and `multi_agent_completed`. Update any external client or script that used the old names. The legacy slash-command alias is removed; `/agents` still works.
- **Rescale is Remix**: the album **Rescale** action is now **Remix**, and new results carry the `remixed` tag.

### 2.0.0

Four migrations apply on startup:

- `20261127120000_add_assistant_setting` — stores account-level default assistant provider/model preferences.
- `20261128120000` — adds multi-agent runs, agent states, and blackboard entries.
- `20261128130000_add_assistant_skill` — creates the `AssistantSkill` table and migrates existing `"Assistant Skills"` text library items into it (keeping their IDs and timestamps and leaving the original libraries untouched as ordinary text libraries).
- `20261128160000_add_job_batch` — adds tracked `JobBatch` records for `start_jobs` and automatic assistant resume.

Notes for upgrading from 1.x:

- **Single Material 3 Expressive interface**: The classic UI is removed and the Material 3 Expressive UI now serves at `/`. Any saved `/v2/...` bookmarks or login `next` URLs redirect automatically to the matching root path.
- **Text model floor**: Bundled text profiles older than Gemini 3.5, GPT-6, and Claude 5 (plus Gemini 2.5 TTS) are removed. Existing generation projects pinned to removed profiles automatically fall back to current defaults (`gemini-3.8-flash`, `gpt-6.1-terra`, `claude-sonnet-5.5`), while assistant chats prompt you to pick a current model.

### 1.26.0

Two migrations apply on startup: `sourceItems` on `Job`, `AlbumItem` and `TrashItem` with a GIN index (`AlbumItem_sourceItems_idx`) on `AlbumItem` (`20261030120000_add_source_items`), and the `publish` column on `Product` (`20261030130000_add_product_publish`).

- The Material 3 Expressive interface is served under `/v2` alongside the classic interface. Switch between them with **New interface** in the classic sidebar footer or the switch button in the `/v2` rail footer; the choice is stored per browser.
- Creating a Gumroad product with **Publish immediately** turned off now uploads the archive and covers to Gumroad and leaves the Gumroad product unpublished, rather than holding a local-only draft.

### 1.25.0

Eight migrations apply on startup: Civitai album records, the saved tag-match mode of workflow steps, tags on jobs, the auto-tagging settings table, a new export-task column, and new indexes.

- The export migration copies the item list of pending and processing exports into the new `payload` column, then strips it from every export task's `data`, so the first startup takes longer when there are many large exports. Exports in progress carry on after the upgrade.
- The index migration builds composite indexes on `AlbumItem`, `ExportTask`, `TrashItem`, `Post`, `PostExecution` and `DeliveryTask` with a plain `CREATE INDEX`, which blocks writes to each table while its index builds. With a very large album table, upgrade at a quiet time.
- Auto-tagging stays off for each user until they pick a model under **Account → Preferences**.

### 1.24.0

- Browser notifications need no setup: the server generates its VAPID key pair on first use and stores it in the database, with the private key encrypted by `PROVIDER_ENCRYPTION_KEY`. Set `VAPID_SUBJECT` to a contact address you own. To pin the keys instead, see [Configuration](/guide/configuration#web-push-notifications).
- TV mode and WebDAV are available at once; DLNA stays off unless `DLNA_ENABLED` is set and the app runs on the host network. See [TV, WebDAV & DLNA](/integrations/tv-and-devices).
- ComfyUI project passwords are stored with the project and left out of project bundles.

## Keep PROVIDER_ENCRYPTION_KEY Stable

::: danger
Do not change `PROVIDER_ENCRYPTION_KEY` across upgrades unless you are also re-encrypting stored provider credentials. Existing provider API keys are encrypted with this value.

If you previously ran an older version with a longer key value, the app may have been using only the first 64 hex characters — keep that same effective 64-character value when upgrading, or saved credentials may fail to decrypt.
:::

## Recommended Upgrade Procedure (Docker)

1. **Back up the database** first — see [Backup & Restore](/operations/backup-and-restore).
2. Back up the main/export buckets and confirm the encryption key is recoverable.
3. Read every release note between the installed and target versions.
4. Pull the new image (or update `REMIX_STUDIO_IMAGE`).
5. Restart the stack; the container applies migrations on startup.
6. Confirm health at `/healthz` and `/readyz`.
7. Test sign-in, provider decryption, representative media, queue dispatch, and export download.

## Changelog

For a user-facing tour of what changed in each release, see [What's New](/whats-new).

The full technical record is documented by version in the project's `CHANGELOG.md` and on the [GitHub Releases](https://github.com/ShinChven/remix-studio/releases) page.
