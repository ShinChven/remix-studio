# Recycle Bin (Trash)

Trash provides recoverable deletion for whole projects, project album results and library items. It is user-scoped and preserves enough metadata and storage references to restore an item to its original project or library. The page header totals the whole bin: the space emptying it would free, its items, its projects and how long the oldest has waited. Under it, a **Projects** tab and a **Libraries** tab, each with what it holds, choose which side you are looking at; each side is restored, deleted and emptied on its own, with **Restore all** and **Empty bin** beside the tabs acting on the open one.

## What Uses Trash

Deleting one or several album items from a project moves them to Trash, and so does **Move to…** a library, once the library has its copies. A trash record keeps:

- Original project ID and name.
- Prompt or generated text.
- Image, video, and audio context references.
- The item's tags, so they come back with it on restore.
- Original, optimized, and thumbnail storage keys.
- Provider/model and output metadata.
- Size, duration, and resolution where applicable.
- For a Civitai result, the record of what it was made with — checkpoint or video engine, LoRAs, negative prompt, seed and settings.

## Projects

Deleting a project, from the project list, the home page or the project itself, moves it to the recycle bin whole: its workflow, jobs, album, and its album items that were already in the bin stay where they are, files included. A snackbar offers **Undo** right away. While a project is in the bin:

- It is left out of the project list, search, the media catalog (WebDAV and DLNA), the Open API and every MCP and assistant tool; opening any of its pages or API paths answers "not found".
- Its queued jobs go back to drafts, so nothing new starts for it. Generators that can stop a running task (Civitai) are asked to; other running jobs finish into its album. Its Ultra HDR items wait and go on once it is restored.
- Its export archives are removed; they can be built again after a restore.
- Its album items in the bin show **Restore its project first** and cannot be restored on their own.

**Deleted projects** lead the projects tab, before the loose items: each is a stacked tile with its newest result, item count, size and deletion time, and clicking one that has album items in the bin shows just those. **Restore** brings the project back as it was, with its queued jobs left as drafts; **Delete forever** removes the project with all its files and its album items in the bin.

## Library Items

Deleting one or several items from a library, in the app or through the MCP tool `delete_library_items`, moves them to the library side of the recycle bin with their title, tags, content and storage keys. Restoring puts them back in their library. Deleting forever removes an item's stored files only when no job, album item, workflow item, other library item or trashed item still uses them.

Deleting a whole library, an export, a job record, or an unused asset in **Project Assets** follows a different path and is not recoverable here.

## Restore

[Remove originals](/concepts/albums#remove-originals) permanently replaces eligible full-size images with optimized JPEGs. A later download, export or Trash restore cannot recover the discarded pixels.

Restore one item or select several for batch restore. The database recreates the album records in their original projects and removes the corresponding trash records. Project live events notify open viewers.

Restoration depends on the project and referenced objects still existing. An item whose project is in the bin goes back once the project is restored; deleting the project forever, or manually removing bucket objects, makes a trash record unrestorable. **Restore all** restores the projects in the bin first, then the items.

## Permanent Deletion

Trash supports:

- Permanent deletion of one item.
- Batch permanent deletion of selected items.
- Permanent deletion of a project in the bin, with everything it holds.
- **Empty Trash** for every item owned by the current user, on the side currently shown (projects and their results, or library items).

Permanent deletion gathers the original, optimized, thumbnail, and context keys that belong to the trash records, deletes the objects, then removes the records.

::: danger
Permanent deletion cannot be undone. Verify your selection and backups before using batch delete or Empty Trash.
:::

## Storage Accounting

Moving an item or a project to Trash does not reclaim its bytes because the underlying objects remain available. Trash, library items and the albums of projects in the bin included, is shown as a separate category in account storage analysis and counts against the user's limit until permanently deleted.

**Project Assets** treats project and library trash references as live, and leaves the folders of projects in the bin out, so valid trashed objects are not listed as unused.

## Working Safely

- Use Trash for visible album items you may need to recover.
- Use **Project Assets** (**Unused** tab) only for unreferenced storage leftovers.
- Remove completed job records separately when you only want to clear execution history.
- Empty Trash only after confirming no project/campaign/export workflow still depends on those results outside Remix Studio.

## Related

- [Projects & Albums](/concepts/projects) — album deletion and Project Assets.
- [Storage](/concepts/storage) — quota categories and object variants.
