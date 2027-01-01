# Architecture

The web editor runs in your browser. The Studio server stores your work and schedules generation. A computer running [Remix Runner](/integrations/runner) can be on another network.

## How the Pieces Fit Together

<figure class="studio-flow" aria-label="From editing to a saved result">
  <div class="studio-path">
    <div><strong>Web editor</strong><span>Compose with libraries and direct inputs</span></div>
    <div><strong>Assistant or MCP client</strong><span>Optional access to the project through tools</span></div>
  </div>
  <div class="studio-stage"><strong>Studio · Project → Drafts → Queue</strong><span>PostgreSQL keeps settings, job records and status</span></div>
  <div class="studio-path">
    <div><strong>Hosted provider</strong><span>Studio submits the selected job</span></div>
    <div><strong>Remix Runner</strong><span>Runner requests work and stores models and cached inputs locally</span></div>
  </div>
  <div class="studio-stage"><strong>Studio · Done and Album</strong><span>Studio stores media in object storage and records the result</span></div>
  <figcaption>Separate access · Open API ↔ Libraries and albums, limited by token scopes</figcaption>
</figure>

Follow the [lighthouse postcard](/guide/first-project) from the editor to the album.

1. **Compose.** The web editor saves the workflow. The [Assistant](/concepts/assistant) and [MCP clients](/integrations/mcp) can also edit it through shared tools with their own [approval rules](/concepts/assistant#confirmation-and-approval-modes). Studio resolves the chosen inputs and saves four drafts.
2. **Dispatch.** Start one draft. Studio queues a job with its saved provider and model. For a hosted model, Studio sends the request and waits for a reply or polls for completion. For Runner, an authorized machine requests work and claims a compatible job. [ComfyUI](/concepts/comfyui) and [Civitai](/concepts/civitai) projects have their own setup.
3. **Generate.** A Runner receives the prompt and fetches any reference files. Model weights and the [reference cache](/concepts/storage#files-on-a-runner) live on that machine. It reports progress and uploads the output to Studio.
4. **Save.** Studio processes the image and stores its files in [object storage](/concepts/storage). PostgreSQL holds the album entry and job record. **Done** shows the completed job. **Album** opens the image. Live updates let other tabs follow along.

A script with [Open API](/integrations/open-api) access can read or add library and album content within its scopes. Uploading an image this way adds it directly, without a generation job. For project and queue automation, see [MCP](/integrations/mcp).

## Stack at a Glance

| Layer | Technology |
| :--- | :--- |
| Multi-Agent Orchestration | Coordinator + parallel specialist agents, shared blackboard, step tracker, `ask_user`, batch completion watcher, and shared MCP tool registry |
| Interactive MCP Views | Self-contained sandboxed HTML views (`src/mcp-apps` → `dist/mcp-apps`) rendered via `ui://` resources in-app and in MCP clients |
| Frontend | React 19 + Vite + React Router (rebuilt Material 3 Expressive UI at `/`) |
| Server | Hono on Node.js |
| Database | PostgreSQL via Prisma |
| Storage | S3-compatible object storage (AWS S3, MinIO, Cloudflare R2, GCS, Alibaba OSS) |
| Media tooling | Sharp plus video processing dependencies (ffmpeg/ffprobe) |
| Live updates | WebSockets (`ws`): a per-project job feed and a per-user change feed at `/api/live` |
| Notifications | Web Push with the server's own VAPID key pair (`web-push`) |
| Media sharing | TV mode (a standalone esbuild bundle for TV browsers), WebDAV at `/dav/`, and an optional DLNA/UPnP server |
| Auth | Email/password, Google sign-in, JWT sessions, admin roles, 2FA (TOTP), and passkeys (WebAuthn) |

## Subsystem Reference

| Subsystem | What it does | Page |
| :--- | :--- | :--- |
| Libraries | Reusable text/image/video/audio inputs | [Libraries](/concepts/libraries) |
| Projects & Albums | Compose workflows; hold generated media; remix images; run ComfyUI and Civitai projects | [Projects](/concepts/projects) |
| Workflow engine | Expand inputs into permutations or shuffle samples | [Workflows](/concepts/workflows) |
| Multi-Agent Assistant | Single-agent turns, `/agents` multi-agent teams, step tracking, and inline MCP Apps | [Multi-Agent Assistant](/concepts/assistant) |
| Providers | AI backends with encrypted credentials | [Providers](/concepts/providers) |
| Queue | Recoverable, provider-grouped job execution; tracked batches; ComfyUI scheduling and detached polling | [Queue](/concepts/queue) |
| Remix Runner | Open image and video models on your own computer or a Colab GPU | [Remix Runner](/integrations/runner) |
| Exports & Delivery | ZIP archives and external delivery | [Exports](/concepts/exports) |
| Storage | S3-compatible buckets and usage tracking | [Storage](/concepts/storage) |
| Campaigns | Social posts, scheduling, and channels | [Campaigns](/concepts/campaigns) |
| Selling | Publish export packages to Gumroad | [Selling Exports](/concepts/selling-exports) |
| MCP & MCP Apps | Account-scoped automation and `ui://` views over HTTP | [MCP & MCP Apps](/integrations/mcp) |
| Media sharing | Read-only album access for TVs, file managers and media apps | [TV, WebDAV & DLNA](/integrations/tv-and-devices) |
| Live updates | Pages refetch what another tab, the assistant or an MCP client changed | [Live Updates](/concepts/projects#live-updates) |

## Repository Structure

```text
remix-studio/
├── agent/             # Design notes for AI agents and developers
├── chrome-extension/  # Browser importer extension
├── docker/            # Compose templates, env examples, backup/restore scripts
├── docs/              # Operational guides (also published here)
├── docs-site/         # This documentation site (VitePress)
├── prisma/            # Prisma schema and migrations
├── public/            # Static assets
├── scripts/           # MCP Apps build, TV-mode build, LG webOS packaging, checks
├── server/            # API, auth, storage, queue, generators, MCP + MCP Apps, multi-agent assistant, live feeds
├── src/
│   ├── m3/            # Material 3 Expressive component kit & dynamic color system
│   ├── v2/            # Rebuilt Material 3 Expressive studio application served at /
│   ├── mcp-apps/      # Sandboxed interactive MCP App views (ui://remix-studio/*)
│   └── tv/            # Standalone TV mode interface
├── webos/             # LG webOS app wrapper for TV mode
├── server.ts          # Server entry point
├── docker-compose.yml       # Local services, and the app behind the `app` profile
└── docker-compose.dlna.yml  # Host-network override for DLNA
```
