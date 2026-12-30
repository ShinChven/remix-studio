# Remix Studio documentation update plan

**Status** — Implemented locally. The audit below records the original 39-page baseline. The updated site has 48 pages. Publishing and live service tests remain outside this change.

## Documentation method

Use [update-docs](../agent/skills/update-docs/SKILL.md) and its [source and page map](../agent/skills/update-docs/references/coverage.md). The unit of review is a reader task. For each task, trace the visible label to the behavior that enforces it, demonstrate the smallest useful example, then check a failure and a recovery. Reconcile every place the reader might encounter a conflicting instruction. Run the static checks and try the reader's search terms.

## Implementation review

| Finding | Where to review the result |
| --- | --- |
| Onboarding and orientation | [First project with three example screenshots](../docs-site/guide/first-project.md) and [Studio navigation](../docs-site/guide/studio-navigation.md) |
| Data loss and asset management | [Albums](../docs-site/concepts/albums.md), [Projects](../docs-site/concepts/projects.md) and [administration](../docs-site/operations/administration.md) |
| Agent approvals and account-wide controls | [Assistant](../docs-site/concepts/assistant.md), [Connected apps](../docs-site/integrations/connected-apps.md) and [MCP](../docs-site/integrations/mcp.md) |
| Activation, provider eligibility and examples | [Providers](../docs-site/concepts/providers.md), [Models](../docs-site/concepts/models.md) and [workflow recipes](../docs-site/concepts/supported-workflows.md) |
| Specialist workflows and queues | [ComfyUI](../docs-site/concepts/comfyui.md), [Civitai](../docs-site/concepts/civitai.md) and [Runner jobs](../docs-site/integrations/runner-jobs.md) |
| Distribution, recovery and version boundaries | [Campaigns](../docs-site/concepts/campaigns.md), [Exports](../docs-site/concepts/exports.md), [Troubleshooting](../docs-site/operations/troubleshooting.md) and [Upgrading](../docs-site/operations/upgrading.md) |

Both local and Pages-base builds passed [docs:check](../scripts/check-docs.mjs). All 488 original heading IDs still resolve. The guide map accounts for 49 Studio page modules. The check also compared 18 service families, nine assistant providers, 81 tool names and 51 example environment keys. An isolated test with an unmapped screen and missing provider failed as intended.

Offline Chromium checks covered 15 representative pages at 390 and 1440 pixels. All five search phrases in the acceptance checklist returned the intended guide first. The screenshots use the locally built Studio interface with simulated API responses. These checks do not verify external vendor behavior, live services or third-party consoles. Vite reports a bundle size warning.

## Original audit and proposal

**Goal** — A reader can start with an account, finish a small project, understand what an agent may change, and recover when a job, export or publication fails. Operators and integrators can find the relevant limits without reading release notes.

**Baseline** — Local Studio `2f02ac1`, compared with tag `v2.10.0` (`0a40511`), and Runner `39e84ce`. This is a source review and proposed editorial backlog. It covers the English VitePress site. No running instance, hosted site, third-party console or live provider was tested.

## What the scan found

- [Site navigation](../docs-site/.vitepress/config.ts) covers 37 sidebar articles (9 guide, 14 concepts, 11 integrations, 3 operations), plus [Home](../docs-site/index.md) and [What's New](../docs-site/whats-new.md). Get Started goes to local development. A user who can already sign in has no equivalent walkthrough. The only screenshots in the site are the light and dark views of the same workspace.
- The [app router](../src/v2/App.tsx) and [49 page modules](../src/v2/pages/) expose tasks that span multiple articles, tabs and dialogs. The roughly 5,900-word [Projects & Albums](../docs-site/concepts/projects.md) opens with two specialized engines before basic project management. Important controls are buried in a roughly 15,200-word release history.
- **Coverage is uneven even within one release.** The [provider summary](../docs-site/concepts/models.md) has 15 families. Studio has 18 [service entries](../src/v2/components/providers/providerMeta.ts). Azure Foundry and OpenRouter were already in v2.10.0. Remix Runner was added later and gets models from connected machines. Both assistant lists name seven families where the [chat factory](../server/assistant/chat-provider-factory.ts) accepts nine.
- **Protect the good references.** All 81 literal tool names found in the [MCP registry and its four helper modules](../server/mcp/) match the [MCP catalog](../docs-site/integrations/mcp.md). All 51 distinct variable names extracted from the two environment examples appear in [Configuration](../docs-site/guide/configuration.md). These are name checks only. Defaults, scopes, argument schemas and behavior still need review.
- An in-memory VitePress Markdown check found no unresolved internal page or heading links in article bodies. It did not test the built navigation, external URLs or deployment. The config currently ignores dead links. The [Pages workflow](../.github/workflows/docs.yml) builds under `/remix-studio/` on qualifying pushes to main.

## 1. Correct high-impact guidance first

Make these changes at existing URLs before splitting pages. Each row includes a reader test for the review.

| Priority and topic | Evidence and gap | Changes and review test |
| --- | --- | --- |
| P0 · Remove originals | [Album menu](../src/v2/components/project/AlbumTab.tsx), [confirmation](../src/v2/components/project/PurgeRawDialog.tsx), [UI messages](../src/locales/en/project-viewer.json), [purge tests](../tests/integration/album-raw-purge.test.ts). v2.5 mentions the feature. The album, storage and trash guides omit the procedure. | Add **Remove originals** to Projects. Link from Storage, Trash, Exports and Ultra HDR. Explain selection vs filtered results vs all, preview, running exports, skipped files, backup date and what a saved bundle contains. Show that the retained JPEG is at most 2048 px and later downloads, copies, remixes and exports use it. A reader must be able to identify what cannot be restored from Trash before confirming. |
| P0 · Assistant permissions | [Guide](../docs-site/concepts/assistant.md) describes writes pausing. [Composer](../src/v2/components/assistant/Composer.tsx), [tool picker](../src/v2/components/assistant/ToolsPicker.tsx) and [execution code](../server/assistant/assistant-runner.ts) distinguish available tools, approvals and Auto. The v2.4 release note calls toggles per-conversation, while disabled tools load from user settings. | Add a decision table for Ask, single approval, conversation approval, Auto and destructive calls. Show where to switch modes, what new chats inherit, how to review approvals, what All off leaves locked on, and how specialist scopes, hidden resources and external MCP confirmation differ. Test the explanation with a read, a normal write and a deletion in two chats. |
| P0 · Missing models | [Model rules](../src/types.ts), [profile UI](../src/v2/pages/ProviderProfile.tsx), [activation tests](../tests/unit/azure-foundry-and-model-settings.test.ts) and [tagging selector](../server/services/auto-tag/settings.ts). Two manual-activation providers are missing from several lists. The auto-tagging examples omit APIMart, Azure Foundry and OpenRouter. | Reconcile Providers, Models, Assistant, Projects and Supported Workflows. Explain saved credentials vs a usable model, Foundry resource URL, deployment IDs and sync, OpenRouter search-to-add, per-model overrides and aliases. Give an empty-picker checklist for project, chat and auto-tagging. A reader should find why a saved provider offers zero models and enable one in the right place. |
| P0 · Version boundaries | The site labels releases through 2.10.0 and already documents newer [Runner authorization](../docs-site/integrations/remix-runner.md), agent visibility and [drive imports](../docs-site/concepts/exports.md). Six migration directories were added after that tag. | Mark features after the tag as **On main after 2.10.0** until a release tag includes them. Align Home, metadata, What's New and [Upgrading](../docs-site/operations/upgrading.md). Inventory drive import, Runner, image dimensions, the two access changes and Runner authorization from the migration diff. Keep historical notes intact and avoid predicting a release number. A pinned user can tell why a control is missing. |

## 2. Give each audience a starting point

Retain VitePress, local search, current URLs and the four top-level sections. Change the home actions to **Create your first project**, **Set up a server** and **What's new**. Link existing users directly to the first project from both installation guides. Keep GitHub in navigation.

| Entry | Proposed sidebar order and destinations |
| --- | --- |
| Guide | Start here, First project, Studio navigation, then self-hosting and development. Keep Introduction, Why, Architecture, PWA, account and configuration references accessible. |
| Concepts | Create with providers, libraries, workflows and projects. Review jobs and albums. Work with the Assistant. Export, distribute and manage storage. Group specialist workflows and model tables separately. |
| Integrations | Start with Connected apps and a task chooser for MCP, Open API and Runner. Group browser and phone capture, TV and devices, then social setup. Keep the HTTP examples beside MCP. |
| Operations | Start with troubleshooting and administration. Keep upgrade, recovery and monitoring guides together. Link each symptom back to the owning feature. |

### First tutorial to write

Proposed `guide/first-project.md`. Assume a working account. Offer links for users who still need an invite or installation. Use a small image example with two subjects and two styles, supplied as copyable text library entries.

1. Choose an image provider and verify that an enabled model appears. Explain how to tell if the account still needs credentials. Link the Runner option with its version label.
2. Create the two text libraries, add them to an image project, turn shuffle off and set **Job Quantity** to four. Show the four resolved prompts and the point where a reader can stop without submitting a generation.
3. Start **one** draft. Warn about provider charges before the action. Show where the other three drafts stay, how to check Queue and Done, and how to identify the result in Album.
4. Download that result, then reuse its configuration. Link to retry, insufficient storage, prompt limits and missing models at the relevant steps. Offer export and campaign creation as optional continuations.

Capture the model picker, four-draft review and selected album result with fictional data. Include mobile menu locations in text. Each image should explain a decision, have descriptive alt text and omit credentials, live links, user content and personal details.

## 3. Expand the workflows in reviewable batches

Paths below are relative to `docs-site/`. Proposed new pages are marked **new**. Other entries extend or reorganize existing pages.

| Batch | Pages and work | Reader can finish when… |
| --- | --- | --- |
| P1 · Orientation | **New** `guide/studio-navigation.md`. Cover Home, Cmd/Ctrl+K, `>` commands, `@` settings, appearance, language, preferences, notifications and phone menus. Document H/F/W/A/I with focus and width restrictions from [ProjectViewer](../src/v2/pages/ProjectViewer.tsx). | They can find a setting, understand the archive shortcut and recover a hidden workflow pane. |
| P1 · Inputs | Expand `concepts/libraries.md` and `workflows.md`. Show [Prompt Editor](../src/v2/pages/PromptEditor.tsx) Edit/Preview, import errors, titles and tags, paste/drop, OR/AND filters and empty matches. Add a direct-image [editing example](../src/v2/components/ImageEditorDialog.tsx) with crop, arrows, text, mosaic, undo, reset and save. | They can predict the draft count, spot duplicates when quantity exceeds unique combinations, and tell which image input changes on save. |
| P1 · Text, video and audio | Expand the 448-word `concepts/supported-workflows.md` with examples tied to the [settings panel](../src/v2/components/project/SettingsPanel.tsx). Walk through image-to-text with a system prompt, reference-image video with duration and sound, two-speaker speech with named voices, and music mode with output format. Show which options depend on the model. Cross-link the first image project. | They can choose compatible inputs, explain why a control is missing and find text, video and audio results in the correct tab. |
| P1 · Projects and results | Make `concepts/projects.md` the short workspace guide. Move detailed recipes to **new** `concepts/albums.md`, `concepts/comfyui.md` and `concepts/civitai.md`. Keep groups, notes, archive, merge and assets discoverable. Add a comparison of copying, moving, remixing, importing a workflow, reusing settings and merging. Link HDR and watermark variants. | They can select matching results, identify what stays in the source project, and choose the right reuse action. Each specialist recipe reaches a first draft and covers one invalid input. |
| P1 · Assistant in practice | Expand `concepts/assistant.md` with a worked skill, a read-only audit and a draft-only team task. Walk through [settings](../src/v2/pages/AssistantSettings.tsx), worker model, presets, context references, memory, tool selection, questions, approvals, stop/reconnect, batch tracking and history. | They can preview the changes an agent proposes, decline them and locate the conversation again. |
| P1 · Runner and queue | Keep `integrations/remix-runner.md` as the in-app [Guide link](../src/v2/components/runners/GuideLink.tsx). Add **new** `integrations/runner-jobs.md`. Connect the first machine to the automatic provider, active model, supported size, job log, seed and album. Extend `concepts/queue.md` with [waiting and recovery cases](../tests/integration/runners.test.ts). Link the Runner README for installation and experimental hardware support. | They can distinguish a busy compatible machine from no compatible machine, expired access and a lost job. Treat capabilities demonstrated only by test doubles separately from shipping Runner models. |
| P1 · Administration | **New** `operations/administration.md`. Extend Account, Storage and Trash with roles, invites, disabled users, quotas and a cleanup decision table. Explain [orphaned archives](../src/v2/pages/AdminExportOrphans.tsx), account filter, unfinished uploads, stale imports, covers, review and irreversible actions. Separate project assets, album originals, trash and export cleanup. Include [Runner settings](../server/runners/settings.ts) with admin scope and version. | A user can choose a reversible action first. An admin can identify affected accounts and distinguish quota settings from server-wide settings. |
| P2 · Exports and recovery | Expand `concepts/exports.md` and `selling-exports.md`. Add a comparison of album ZIP, project bundle, drive delivery, storefront and full backup. Reuse the existing import steps. Add a round trip with notes, HDR and excluded history, Google Drive vs OneDrive visibility, quota errors, expired permissions and [import failures](../tests/integration/drive-import.test.ts). | They can choose the right archive, verify the imported project and trace a failed delivery without duplicating a release. |
| P2 · Campaigns | Expand `concepts/campaigns.md` with an album-to-drafts example, ordered attachments, tags, AI text review, watermark, activation, schedule, history and partial channel failures. Link each of the four channel guides beside media and authorization decisions. | They can prepare a campaign without publishing and understand the duplicate-post risk before using Send Now again. |
| P2 · Integrations | **New** `integrations/connected-apps.md` based on the [five tabs](../src/v2/pages/ConnectedApps.tsx). Add a least-scope example for Open API and a discovery → preview → confirmation example for MCP. Compare app grants, PATs, Runner credentials and device access. Cross-link revocation, extension, PWA sharing, TV, WebDAV and DLNA. | They can choose a credential, diagnose an insufficient scope and revoke the correct connection. |
| P2 · Troubleshooting | **New** `operations/troubleshooting.md`. Index symptoms with a first check, likely causes, recovery and when to stop. Cover login, empty pickers, stalled jobs, storage, upload limits, failed releases and missing posts. Review architecture, local setup, Docker, storage providers, configuration, backup and monitoring against the same revision. | They can follow a symptom to an existing procedure and know what redacted details to include in an issue. |

## Delivery and acceptance

1. **Corrections first.** Ship the four P0 edits together with version labels. Recheck the tag against main at writing time. Treat internal plans and old feature inventories as leads. Resolve differences using current UI labels, handlers and tests.
2. **Onboarding next.** Deliver the first project, navigation and sidebar changes together. Add a link only when its target exists. Then work through the P1 and P2 batches independently. Put a short overview and the old heading at each moved section so README, in-app and bookmarked deep links still land somewhere useful.
3. **Use a consistent article structure.** State the outcome, required role and version, exact menu path, example inputs, expected result, effects on cost or data, undo limits and one plausible failure. Keep volatile model and scope tables in one canonical reference. Link from related guides.
4. **Check each batch.** Build with `npm run docs:build` at the default base and `DOCS_BASE=/remix-studio/ npm run docs:build` for Pages. Check built links and fragments, images, navigation and old anchors. Narrow or remove `ignoreDeadLinks: true` once verified. Review mobile and desktop layouts, light/dark assets and search hits for “Remove originals”, “Auto mode”, “deployment ID”, “waiting for a runner” and “orphaned export archives”.
5. **Keep coverage current.** For each feature change, record the task, source, version and owning article in review. Compare provider families, assistant eligibility, tool names and example configuration keys on release. Confirm that new behavior in What's New links to a usable procedure. Test tutorials with fixtures, keeping paid generation, publication and destructive actions out of documentation checks.

This plan proposes documentation changes only. Running services, database work, real account actions and deployment are outside this review.
