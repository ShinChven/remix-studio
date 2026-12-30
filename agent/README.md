# Design Docs

This directory contains implementation design notes for AI agents and developers.

Read the relevant file here before changing a subsystem with non-obvious architecture, data flow, or invariants.

These files are internal design references, not end-user documentation.

Suggested entry points:

- `system-overview.md` for a high-level map of the main subsystems
- `image-handling.md` for image upload, storage, and signing behavior
- `storage-analytics.md` for quota and storage analysis behavior
- `queue-architecture-design.md` and `runninghub-polling-strategy.md` for generation queue behavior
- `civitai-projects.md` for the Civitai project type and its generation flow
- `glassmorphism-design-spec.md` for visual and UI design standards
- `media-sharing.md` for TV mode, WebDAV and the DLNA media server
- `mcp-oauth-implementation.md` for OAuth, access tokens and authorizing runners
- `auto-tagging.md` for the vision-model tagging of album and library items

For user-facing changes and releases, follow [update-docs](skills/update-docs/SKILL.md) to maintain the public guides.
