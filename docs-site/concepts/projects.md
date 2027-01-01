# Projects & Albums

A **project** owns a generation workflow, output settings, draft and execution records, and a durable result collection. Project data is user-scoped and stored in PostgreSQL; media is stored under the user's project prefix in the configured object store.

Start with [four drafts and one image](/guide/first-project). For existing work, open [Albums](/concepts/albums), [Project Assets](#project-assets) or [import a bundle](/concepts/exports#project-bundles).

## Project Types

Choose the type according to the output you want:

| Project type | Output | Common settings |
| :--- | :--- | :--- |
| **Text** | Generated text | System prompt, temperature, maximum tokens |
| **Image** | Generated images | Aspect ratio, quality, format, background |
| **Video** | Generated video | Duration, resolution, sound, format |
| **Audio** | Speech or music, depending on model | Voice/speaker or music mode, output format |
| **[ComfyUI Workflow](/concepts/comfyui)** | Images or video from your own ComfyUI | ComfyUI address, API-format workflow, input mappings, output format |
| **[Civitai](/concepts/civitai)** | Images from Civitai checkpoints and LoRAs, or videos from Civitai's Wan and Hunyuan engines | Civitai account, checkpoint, LoRAs and embeddings, negative prompt, size, sampler, steps, CFG, seed |

**Image** and **Video** projects can also generate on your own computer through [Remix Runner](/integrations/runner).

Available controls come from the selected model profile. A project also stores a default provider/model, description, filename prefix, shuffle setting, and workflow.

## Choose what to reuse

| Goal | Action | What changes |
| --- | --- | --- |
| Revisit a recipe here | [Reuse configuration](#reusing-configuration) | Replaces the editable workflow and settings after confirmation |
| Start from another project's result | [Import Workflow](#reusing-configuration) | Copies its recipe into this project, leaving the other project alone |
| Edit a generated picture | [Remix](/concepts/albums#remixing-album-images) | Stages a new draft using the picture as input |
| Keep results in two places | [Copy to](/concepts/albums#copying-and-moving-results) | Creates copies that use storage |
| Relocate selected results | [Move to](/concepts/albums#copying-and-moving-results) | Removes the source results after transfer. A library move puts them in Trash |
| Combine project histories | [Merge](#merging-projects) | Keeps the destination workflow. The source project is deleted by default |
| Free space while keeping image entries | [Remove originals](/concepts/albums#remove-originals) | Permanently discards eligible originals |

## Project Management

The Projects screen supports search, pagination, active/archived/all filters, and **Projects** / **Groups** tabs. You can:

- Create, edit, and delete projects; a deleted project waits in the recycle bin until it is restored or deleted forever. Creating opens a dialog over the page you are on — full screen on a phone — so you stay on the list.
- Open the unified **Project Info** dialog from the menu inside a project to view live stats (storage, counts, model summary), copy the Project ID or AI reference (safe over plain HTTP LAN too), and edit the project's name, description, group, and filename prefix inline with an unsaved-changes guard.
- From 2.11.0, keep the [assistant](/concepts/assistant#hiding-libraries-projects-and-campaigns) and [MCP](/integrations/mcp) clients out of a whole project, or only its album, with **Hide project from AI agents** and **Hide album from AI agents** in the **Project Info** dialog.
- Organize projects into single-membership **Project Groups**: browse the **Groups** tab, see each project's clickable group badge on its card, filter by group (or ungrouped), and jump to groups from `Cmd/Ctrl+K` search.
- Collapse the workflow pane (`W` shortcut) to view drafts, queue, done, and album results full width. The layout choice is remembered per project, and a shared project menu stays accessible in the results bar.
- [Archive a project](#archive-a-project) to remove it from Home and the default active view, then bring it back later.
- Duplicate a project by starting a new project with an existing workflow as the source.
- Copy a project's reference for the [assistant](/concepts/assistant) or an [MCP](/integrations/mcp) client with **Copy ID for AI**, in a project's menu or the **Project Info** dialog. It copies `project:<projectId>`.
- Rename project folders from the project list.

### Project menus

On main after 2.11.0, the three-dot menu on a project card offers the same actions on **Home** and on the **Projects** page: **Project assets**, **Copy ID for AI**, **Move to group…**, **Duplicate project**, **Export project**, **Archive project** and **Delete project**. The menu inside a project lists them in the same order, after the entries that need the project open (disabled items, **Import Workflow**, project info and **Notes**), and adds **Merge into another project**. In 2.11.0 and earlier, Home cards cannot archive, move or export, and the menu inside a project cannot copy the ID, move or export.

### Archive a project

1. Open the three-dot menu on the project's card, or inside the project, and choose **Archive project**. Inside a project, `A` does the same.
2. A notice confirms it. On Home and under the **Active** filter the card leaves the list. Choose **Undo** in the notice to bring it straight back.
3. To bring it back later, open **Projects**, filter by **Archived** and choose **Unarchive project** in the card's menu.

If the notice says the archive status could not be changed, the project keeps its previous status and you can try again. **Undo** and archiving from Home need a version after 2.11.0, and earlier versions call the entry inside a project **Restore project**.

Archiving is organizational; it does not delete jobs, media, exports, or storage. Deleting a project moves it to the [recycle bin](/concepts/trash) with its workflow, jobs, album and files; its export archives are removed. Deleting it forever from there removes its workflow records, jobs, album records, project objects, and its album items in the bin.

## Project Notes

Each project has a dedicated **Notes** page at `/project/:id/notes` for Markdown notes — briefs, shoot lists, iteration logs, and prompts — stored alongside the project:

- Pin important notes, see who created or last updated each note (`manual`, `assistant`, or `mcp`), copy a note's AI reference, or jump straight into **Ask Assistant**.
- Live updates reload notes changed in another tab or by an agent, and show a conflict banner if you are editing the same note.
- Notes travel with the project in [project bundles](/concepts/exports#project-bundles) and when [merging projects](#merging-projects).
- MCP clients and the assistant can list, read, create, update, append, and delete notes (`list_project_notes`, `get_project_note`, `create_project_note`, `update_project_note`, `append_project_note`, `delete_project_note`).

## Project Workspace Tabs

### Draft

The **Drafts** tab holds jobs for review. Drafts are resolved workflow combinations that have not started. Each stores its prompt, media contexts, provider/model choice, output options, filename, and workflow snapshot. Start one, a selection, or every draft.

Click a row to expand it. In the expanded details you can select any part of the prompt, or use the **Copy** button next to **Full Prompt** to copy all of it. Rows in the **Queue** and **Done** tabs work the same way, and generated text and error details have their own **Copy** button. In the workflow, a text step has **Copy** in its actions, and so does its editor.

### Queue

Pending, processing, and failed jobs appear in Queue. You can inspect resolved prompts and contexts, retry failures, delete records, or operate on a selection. See [Queue & Concurrency](/concepts/queue).

### Done

Done holds completed job records. It is useful for inspecting or reusing the exact configuration that produced a result. Removing a completed job record is separate from deleting the corresponding durable album item.

### Album, Texts, or Audios

Open [Work with albums](/concepts/albums) to upload, find, select and download durable results. The last tab depends on the project type.

## Tagging Album Items

For a small correction, edit one item's tags. To clean up a collection, filter it first, check the count and choose whether to add, replace or remove tags. [Review tag actions and scope](/concepts/albums#tagging-album-items).

### Tags and Source Items From Libraries

[Trace a result back to its inputs](/concepts/albums#tags-and-source-items-from-libraries).

### Auto-Tagging

[Choose a vision model and retry failures](/concepts/albums#auto-tagging).

## Copying and Moving Results

[Check which files, jobs and snapshots move](/concepts/albums#copying-and-moving-results).

## Merging Projects

**Merge into another project** in a project's menu folds it into another project of the same type. Everything the project holds moves: draft, queued-history, finished and failed jobs, album items, batches, project notes, and items in the recycle bin, together with the files they use from the project's storage folder, including uploads referenced by job contexts and workflow snapshots. The source project's workflow is not merged; the destination keeps its own.

The merge is refused while any job in the source project is queued or running. Files are copied into the destination first and the records then move in one step; if anything changed in the source in the meantime, the merge is rolled back and the copies are removed. Once it succeeds, the source project is deleted; clear **Delete this project after merging** to keep it, empty, instead.

## Watermarking a Single Image

Use the image card menu for [one stamped download](/concepts/albums#watermarking-a-single-image). For a selection or a size limit, use [Export With Watermark](/concepts/exports#image-watermark-settings).

## Remixing Album Images

[Use a result as the input to a new draft](/concepts/albums#remixing-album-images).

## Exports

Export selected album items or the full collection as a named ZIP. For supported assets, choose raw or optimized versions. Image projects can open **Export With Watermark** straight from the Album overflow menu, the selection overflow menu, or inside the Export Package dialog — with optional longest-edge resizing (`Original`, `2048 px`, `1600 px`, `1024 px`). **Ultra HDR Studio** also lives in the Album overflow menu for image projects.

Exports run outside the generation queue in their own persistent worker and appear on the global Exports page. See [Exports & Delivery](/concepts/exports).

To move a whole project rather than its results, use **Export project** in the project's menu. That produces a project bundle — settings, workflow, album, and media in one ZIP — which the Projects page can import back as a new project via the import button in its header, from an upload or, from 2.11.0, a connected drive. See [Project Bundles](/concepts/exports#project-bundles).

## Reusing Configuration

Job rows retain a workflow snapshot and resolved generation settings. The **Reuse configuration** action restores those settings into the project editor so a prior result or failure can be used as the starting point for new drafts.

The same action is available from the results themselves, so you can pick a setup by looking at the finished piece instead of a job row:

- Album, text, and audio entries each carry a **Reuse workflow** control that resolves the settings through the job that produced them.
- The image lightbox offers the same control (shortcut `R`), and closes on confirmation so you land on the restored workflow.

To start from a result in a different project, choose **Import Workflow** from the workflow panel's menu. It opens the album picker across your projects of the same type — a Civitai project lists only Civitai projects, a regular project only regular ones; click a result to load the workflow and settings behind it, then confirm to replace this project's. The imported items are copies, so later edits in either project do not affect the other. ComfyUI projects do not offer it.

Reuse changes the current editable workflow/settings only after confirmation; it does not alter the old job or album item.

The snapshot lives on the job record. When it is missing — the Done record was deleted, or the job predates workflow snapshots — the workflow is rebuilt from the result's own prompt and media references instead. A rebuilt workflow reproduces that single result rather than the recipe that varied it, and the confirmation says so before replacing anything. Only a result with neither a prompt nor references reports that no workflow is available.

## Project Assets

The **Project Assets** page at `/project/:id/assets` replaces the older Manage Orphans screen (legacy `/project/:id/orphans` links redirect to `/project/:id/assets?tab=unused`). It lists every object stored under the project's prefix together with its live references across workflow steps, jobs, album items, Ultra HDR gain maps, and protected recycle-bin records:

1. Summary tiles and a storage breakdown bar separate **In Use**, **Unused**, and **External** shared keys (external keys are excluded from local byte totals and deletion).
2. Filter across **All**, **In Use**, and **Unused** tabs, plus source and media-kind filters, with previews and variant details.
3. From **In Use**, jump straight to the owning record (and copy its AI reference from the lightbox when it belongs to an album item).
4. From **Unused**, select unreferenced leftovers to batch-delete. Before deleting anything, the server re-scans live database references freshly and skips any object that is now referenced, reporting freed bytes and skipped keys.

::: danger
Deleting unused assets removes them directly from object storage and cannot be undone. It does not use the recycle bin. Trash records are included in the protected reference set, so valid recycle-bin media is not listed as unused.
:::

### Use a stored file in a workflow step

On main after 2.11.0, an image, video or audio step can take any file already stored for its project, so a reference you uploaded earlier and then replaced does not need uploading again.

1. On an empty step, choose **Library**. On a step that already holds a file, choose **Pick from Library** in its menu.
2. In **Pick Workflow Item**, switch from **Library** or **Album** to **Assets**. Text steps have no **Assets** tab.
3. Search by file name, or sort by date or name, then click the file. The step shows it and the dialog closes.

**Assets** lists this project's files only, in use or unused, of the step's media type. A file's thumbnail and optimized copy are not listed separately, and picking it uses the original. An unused file counts as **In Use** once a step holds it, so it is no longer offered for deletion. Files in the recycle bin are left out, because deleting them there would take them from the step too. If a file is missing, restore it from the [recycle bin](/concepts/trash) or check its media type. To take a file from another project, use **Album**.

Use Project Assets when project usage is unexpectedly high after many uploads, retries, or edits. It is not a routine replacement for deleting visible album items through Trash.

## Finish Notifications

Turn on **Notifications** under **Account → Preferences** and the browser notifies this device when a project that was running jobs has none left pending or processing — even with Remix Studio closed. The notification says how it went (**All 12 jobs finished.**, **9 of 12 jobs finished, 3 failed.**), and tapping it opens the project. A job that failed and then succeeded on retry counts as finished.

Notifications are switched on per device, and the same card sends a test notification. On iPhone and iPad, Safari offers notifications only to a site added to the Home Screen, so [install the app](/guide/install-pwa) first and turn notifications on from there. The server signs notifications with its own key pair, so no third-party account is needed; see [Configuration](/guide/configuration#web-push-notifications).

## Live Updates

An authenticated WebSocket project hub publishes job, album, trash, and project changes. The viewer refreshes the relevant data when events arrive and falls back to periodic refresh while work is processing if a live connection is unavailable.

Changes to the project's own settings and workflow — made in another tab, by the [assistant](/concepts/assistant) or by an [MCP](/integrations/mcp) client with `update_project` — are reloaded into an open project page as well. The page saves its own edits as you make them, so it skips reloading changes it made itself.

The connection validates the user, account status, project ownership, and session version. It does not expose another user's project events.

The projects list, the libraries list and pages, the campaigns list and pages, the post page, Scheduled Posts, Campaign History and the dashboard refresh the same way, over one per-user change feed at `/api/live` that each browser tab opens once. It carries only which record changed, never its content, so a page refetches through the normal API; every event is published for a single user, so a connection only ever hears about that user's records. Hidden tabs wait until they are shown again, and a page that lost its connection reloads once it reconnects, since it may have missed changes in between.

## ComfyUI Projects

[Connect an instance and map API workflow inputs](/concepts/comfyui). The project owns its instance address.

## Civitai Projects

[Choose a checkpoint, LoRAs and generation settings](/concepts/civitai). Starting a job spends Buzz on your Civitai account.

### Civitai video

[Compare video engines and frame requirements](/concepts/civitai#civitai-video).

## Related

- [Workflows & Combinations](/concepts/workflows) — how drafts are composed.
- [Recycle Bin](/concepts/trash) — recoverable album deletion.
- [TV, WebDAV & DLNA](/integrations/tv-and-devices) — watch albums on a TV or open them in a file manager.
- [Libraries & Prompts](/concepts/libraries) — reusable inputs and result copying.
