# Upgrading

When pulling new changes, **always run database migrations before restarting the server**:

```bash
npx prisma migrate deploy
```

In Docker deployments, the application container runs `prisma migrate deploy` automatically on startup before launching the server.

## Pinning Versions

- For default-branch tracking, use the `latest` image tag.
- For stable production deployments, pin `REMIX_STUDIO_IMAGE` to a release tag such as `ghcr.io/shinchven/remix-studio:2.3.0`, or to `:2.3` to take patch releases automatically.

See [Docker Deployment](/guide/docker-deployment) for image-tag details.

## Compatibility Notes

- Normal upgrades do not automatically invalidate every current session. Individual security migrations or releases can change token/session behavior; read the release notes between your current and target versions.
- Reference URLs can use HTTP or HTTPS, but server-side provider and media fetches reject unsafe private/internal network targets.
- Database migrations are forward operations. Restore the pre-upgrade database and matching object-storage snapshot if a rollback requires an older schema.

## Version Notes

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
