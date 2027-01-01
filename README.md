# Remix Studio 2.0 — Multi-Agent Multimodal AI Content Generation Studio

[![Latest Release](https://img.shields.io/github/v/release/ShinChven/remix-studio?style=flat-square&color=4f46e5)](https://github.com/ShinChven/remix-studio/releases)
[![Documentation](https://img.shields.io/badge/docs-online-4f46e5?style=flat-square)](https://shinchven.github.io/remix-studio/)
[![Docker Image](https://img.shields.io/badge/docker-ghcr.io-4338ca?logo=docker&style=flat-square)](https://github.com/ShinChven/remix-studio/pkgs/container/remix-studio)
[![MCP](https://img.shields.io/badge/MCP-Apps%20%26%20Tools-6366f1?style=flat-square)](https://shinchven.github.io/remix-studio/integrations/mcp)
[![License: MIT](https://img.shields.io/badge/license-MIT-7c3aed?style=flat-square)](LICENSE)

<p align="center">
  <a href="https://www.youtube.com/watch?v=gPqX6lN5-yM" title="Watch the Remix Studio 2.0 demo on YouTube">
    <img alt="Watch the Remix Studio 2.0 demo on YouTube" src="assets/demo-video.jpg" width="100%">
  </a>
</p>
<p align="center">
  <a href="https://www.youtube.com/watch?v=gPqX6lN5-yM"><img alt="Watch on YouTube" src="https://img.shields.io/badge/Watch%20the%20demo-YouTube-ff0000?style=for-the-badge&logo=youtube&logoColor=white"></a>
</p>

Remix Studio 2.0 is a self-hosted, multi-agent orchestrated AI content generation studio with full multimodal support across text, image, video, and audio. Operate the same live workspace through the rebuilt **Project Studio**, the built-in **Multi-Agent Assistant** with inline **MCP Apps**, or external MCP clients such as Claude and Codex.

One account-scoped tool layer—and five interactive MCP App views—powers both AI control surfaces. Coordinators, parallel specialist agents, and connected MCP agents work directly with libraries, projects, workflows, albums, generation batches, models, storage, campaigns, and posts.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/Screenshot-dark.jpg">
  <img alt="Remix Studio 2.0 AI workspace for multi-agent content generation and campaign operations" src="assets/Screenshot-light.jpg" width="100%">
</picture>

## One Workspace, Three Control Surfaces

| Control surface | Role |
| --- | --- |
| **Project Studio** | Rebuilt web workspace with dynamic theming, `Cmd/Ctrl+K` command palette (including `@` settings search), virtualized queues, and hands-on control over libraries, workflows, results, exports, and campaigns |
| **Multi-Agent Assistant** | Persistent multimodal workspace supporting both single-agent turns and `/agents` coordinator + parallel specialist agent teams, shared blackboard, interactive architecture graph, step tracker, web search grounding, `ask_user` prompts, generation batch auto-resume, and inline MCP Apps |
| **MCP Server & MCP Apps** | The same core tools and five sandboxed `ui://` MCP Apps views (`media-grid`, `queue-monitor`, `post-preview`, `project-preview`, `generation-batch`) exposed over streamable HTTP with OAuth 2.0 + PKCE or personal access tokens |

The assistant can bind projects, libraries, campaigns, and posts as `@` context, work with images and voice input, run reusable skills, inspect segmented context usage, and track multi-step plans. Both agent paths discover live workspace data instead of reasoning over stale prompts: they curate libraries, inspect albums and files, find usable models, assemble project workflows, launch tracked generation batches, and schedule campaign posts.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/architecture-dark.svg">
  <img alt="Remix Studio 2.0 architecture. Project Studio, the assistant and MCP clients share a workspace. Queued jobs run through providers including cloud APIs, ComfyUI, Civitai and Remix Runner." src="assets/architecture-light.svg" width="100%">
</picture>

[Remix Runner](https://github.com/ShinChven/remix-runner) makes the images and videos on your own machines. Runners with the same model share a batch.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/runner-dark.svg">
  <img alt="How Remix Runner works. Jobs wait in the Remix Studio queue. Each runner asks for work, makes the image or video on your machine and uploads the result to the album. Runners with the same model share a batch." src="assets/runner-light.svg" width="100%">
</picture>

## From Intent to Distribution

- **Rebuilt studio interface** — Dynamic themes from a seed color or image palette, `Cmd/Ctrl+K` global search with `@` settings jump, responsive list panes, and image remixing across model-normalized size tiers.
- **Orchestrate multi-agent teams** — Run single-agent turns or launch `/agents` multi-agent teams with built-in presets (*Prompt Batch Shards*, *Campaign Copy & QA*, *Workspace Audit Team*), a flat Agent Side Panel, interactive agent architecture graph, and a live multi-step task tracker.
- **See live results inline with MCP Apps** — Browse media grids, inspect projects, preview campaign posts, monitor queues, and watch tracked generation batches inside sandboxed interactive views directly in chat or in compatible MCP clients.
- **Build reusable knowledge** — Organize prompts, images, video, and audio in typed libraries with titles, tags, search, import/export, browser capture, and mobile sharing, plus dedicated reusable assistant skills.
- **Compose at scale** — Mix fixed inputs with library-backed choices. Run the Cartesian product for exhaustive coverage or use shuffle mode for bounded exploration: 3 subjects × 4 styles × 2 references becomes 24 reviewable drafts.
- **Review before execution** — Remix Studio separates composition from provider calls. Inspect resolved prompts, media contexts, model settings, and workflow snapshots, then queue only the drafts worth running.
- **Run resiliently across providers** — Model profiles drive valid controls for text, image, video, audio, and music workflows. Database-backed jobs, per-provider concurrency, detached polling, restart recovery, tracked generation batches with event-driven assistant auto-resume, and browser push notifications keep pipelines moving.
- **Run models on your own machine** — [Remix Runner](https://shinchven.github.io/remix-studio/integrations/runner) turns your Mac, NVIDIA machine or a Google Colab GPU into a provider for open image and video models, with outgoing connections only and no provider bill per image.
- **Bring your own pipeline** — Batch an API-format ComfyUI workflow on a GPU you host, or generate images and videos with any checkpoint and LoRA on Civitai; every input combines and shuffles like a regular workflow step.
- **Organise results** — Results inherit the tags of the library items they came from, a vision model can tag albums and libraries for you, and **Copy ID for AI** or **Start chat with AI** hands the assistant or an agent the exact item you mean.
- **Ultra HDR for image albums** — Give album images a gain map that lifts highlights on HDR screens and leaves the original untouched everywhere else. Turn it on per project for every new image, or tune each picture in the Ultra HDR studio with side-by-side, split and multi-look comparisons, cinema presets and your own. Download single Ultra HDR JPEGs or export the album as Ultra HDR, with EXIF, colour profile and XMP kept.
- **Turn output into operations** — Keep results in durable albums, reuse prior configurations, remix or quick-watermark images, export archives, release packages to Google Drive, OneDrive, or Gumroad, and schedule campaigns for X, Threads, Instagram, and DeviantArt.
- **Watch it anywhere** — Browse albums on the living-room TV, in a file manager over WebDAV, or in a TV's own media app over DLNA, read-only and per device.

## Human Control Where It Matters

Agent access stays powerful without becoming opaque. Read tools execute directly. In Ask mode, eligible writes pause for review unless already approved. Auto mode can run ordinary writes without another prompt. The in-app Multi-Agent Assistant supports per-conversation tool approvals and scoped specialist agents (`read` or `propose`), while external MCP writes use a two-step preview and confirmation hash bound to the exact arguments. Destructive actions remain explicitly gated.

Every tool enforces user ownership. Provider credentials and connected-service tokens are encrypted at rest, stored files are shared through temporary owned URLs, and the multi-user application includes roles, invite-based registration, storage limits, TOTP 2FA, and passkeys.

## Self-Hosted by Design

Run Remix Studio with PostgreSQL, S3-compatible object storage, and Docker. Bring your own model providers, credentials, storage, social applications, and deployment secrets. Install the web app as a PWA and use it in English, Simplified Chinese, Traditional Chinese, Japanese, Korean, or French.

## Documentation

Find detailed setup, configuration, and operations guidance on the [documentation site](https://shinchven.github.io/remix-studio/).

- [Create your first project](https://shinchven.github.io/remix-studio/guide/first-project) and [navigate Studio](https://shinchven.github.io/remix-studio/guide/studio-navigation)
- [Troubleshooting](https://shinchven.github.io/remix-studio/operations/troubleshooting) and [administration](https://shinchven.github.io/remix-studio/operations/administration)
- [Architecture](https://shinchven.github.io/remix-studio/guide/architecture) and [why Remix Studio is different](https://shinchven.github.io/remix-studio/guide/why-different)
- [Multi-Agent Assistant](https://shinchven.github.io/remix-studio/concepts/assistant) and [MCP & MCP Apps](https://shinchven.github.io/remix-studio/integrations/mcp)
- [Workflows and combinations](https://shinchven.github.io/remix-studio/concepts/workflows) and [supported AI workflows](https://shinchven.github.io/remix-studio/concepts/supported-workflows)
- [Providers and models](https://shinchven.github.io/remix-studio/concepts/providers), [campaigns](https://shinchven.github.io/remix-studio/concepts/campaigns), and [exports](https://shinchven.github.io/remix-studio/concepts/exports)
- [Projects and albums](https://shinchven.github.io/remix-studio/concepts/projects), including ComfyUI, Civitai, remixing, and notifications
- [Ultra HDR](https://shinchven.github.io/remix-studio/concepts/ultra-hdr) gain maps and the HDR studio
- [TV, WebDAV & DLNA](https://shinchven.github.io/remix-studio/integrations/tv-and-devices)
- [Remix Runner](https://shinchven.github.io/remix-studio/integrations/runner) to run models on your own computer
- [Local development](https://shinchven.github.io/remix-studio/guide/local-development) or [Docker deployment](https://shinchven.github.io/remix-studio/guide/docker-deployment)
- [What's new in 2.11.0](https://shinchven.github.io/remix-studio/whats-new)

Contributors can follow the [documentation method](agent/skills/update-docs/SKILL.md) for feature changes and releases.

## Community and License

Report bugs and request features through [GitHub Issues](https://github.com/ShinChven/remix-studio/issues). Released under the [MIT License](LICENSE).
