# Exports & Delivery

Exports package project album results into named ZIP archives. Archive creation and external delivery use persistent database task rows and separate background workers, so they continue independently of the browser and the generation queue.

## Choose a package

| Need | Use | What to verify |
| --- | --- | --- |
| Send finished images | Album ZIP | Selection, raw or optimized, HDR and watermark |
| Move an editable project | Project bundle | Workflow, notes and media. Job history is excluded |
| Keep an external copy | Drive release | Completed transfer and the file in the intended account |
| Deliver a paid download | [Storefront release](/concepts/selling-exports) | Correct product, file and publication status |
| Recover a whole installation | [Backup and restore](/operations/backup-and-restore) | Matching database, storage and secrets |

A bundle may contain references, prompts and project notes that a customer should not receive. Inspect the contents before releasing it.

## Creating an Archive

From a project's final-results tab:

1. Select specific items, or clear both selection and filters for the full album. With a filter or search and no selection, **Export this page** targets the visible page. Check the count before continuing.
2. Enter a package name.
3. Choose the **raw** or **optimized** asset version where the modality supports both.
4. For a project that makes images — an image project, a ComfyUI project with image output, or a Civitai image project — optionally open the watermark screen.
5. When any image in the export has a ready [Ultra HDR](/concepts/ultra-hdr) gain map, on any page of the album, **Export Ultra HDR version** appears, switched on. Switch it off to export the images without HDR.
6. Queue the export and follow it on **Exports**.

The server verifies project ownership and resolves the selected album records. Before creating a task it estimates the ZIP size from the chosen asset versions and checks the user's storage quota.

Watermarking is restricted to projects that make images; the server refuses a watermarked export of a video, text or audio album. When enabled with non-empty text, each selected image is processed and stored in the ZIP as `<name>_watermark.jpg`, stood upright first if the photo carries an EXIF orientation. Non-image items in a mixed album (such as a ComfyUI project) are left unchanged without the `_watermark` suffix.

## Export Task Lifecycle

| State | Meaning |
| :--- | :--- |
| `pending` | Waiting for an export worker |
| `processing` | Files are being read, processed, and appended to the archive |
| `completed` | ZIP uploaded to the export bucket |
| `failed` | Task stopped with an error |

Workers claim tasks in the database, heartbeat while processing, and can reclaim abandoned work after a stale claim. Progress records the number of album items appended.

The list of items a task archives is stored apart from its status and read only by the worker that claims it, so the Exports page, its status polls and the MCP export tools stay small however large an export is. That list is dropped once the task completes or fails.

The final archive is stored in `S3_EXPORT_BUCKET`, separate from project/library objects in `S3_BUCKET`. Its size counts toward the user's archive quota category.

## Raw and Optimized Versions

[Remove originals](/concepts/albums#remove-originals) permanently replaces eligible full-size images with optimized JPEGs. A later download, export or Trash restore cannot recover the discarded pixels.

When **optimized** is selected, the worker prefers the item's optimized object and falls back to the original if no optimized version exists. **Raw** uses the original output object.

## Ultra HDR Exports

With **Export Ultra HDR version** on, each still image goes into the ZIP as an Ultra HDR JPEG (`<base>_HDR.jpg`): the chosen version joined with its gain map, keeping the original's EXIF, colour profile and XMP. An image whose gain map is missing or was made from older settings gets one made from its saved settings during the export. Video, audio and text items go in unchanged. The **Ultra HDR** studio (in the Album overflow menu) and the `export_album_hdr` MCP tool start the same kind of export.

A watermark and Ultra HDR combine both in an export started from the web watermark screen (when **Export Ultra HDR version** is switched on), via `export_project_album`, or via the `export_album_hdr` MCP tool with a watermark: the watermark is drawn on each image and held at no boost on its gain map, saving entries as `<base>_HDR_watermark.jpg` (or `<base>_watermark.jpg` if an image falls back to SDR because its gain map proportions mismatch). See [Ultra HDR](/concepts/ultra-hdr#export-file-names).

Thumbnails are previews and are not the source of a normal archive. Filename metadata is sanitized for the ZIP, and duplicate entry names are disambiguated.

## The Exports Page

The global page lists exports across projects and shows:

- Queue/archiving progress.
- Watermarked badge (including `watermarked/total` when non-image files in a mixed album were kept unchanged) and optional max export size.
- Completed size and a download action.
- Failure messages.
- Active drive or storefront release progress, and the upload history of each export.
- Rename, delete, drive release, and sell actions when eligible.

Renaming a finished export changes both its download name and the folder it unzips into, without rebuilding the archive. Names keep spaces, non-Latin text and punctuation; only characters a filesystem rejects are replaced. Drive and Gumroad releases use the new name too.

Download URLs are presigned when the task is read and expire after 24 hours. Reload the page to obtain a new URL; the archive itself is not deleted merely because a link expires.

Deleting an export removes both its database task and its export-bucket object. It does not delete the source album items.

## Project Bundles

An album export packages results. A **project bundle** packages the project itself — its settings, workflow, album metadata, and every media file those reference — into one portable ZIP that can be imported back later, or into a different Remix Studio installation.

Open a project card's menu on the **Projects** page, choose **Export project** and confirm. After 2.11.0 the same entry is on Home and in the menu inside a project. The bundle is built by the same export worker and appears on the Exports page marked *Project Bundle*, so it can be downloaded, released to a drive, or sold like any other archive.

### Bundle Layout

The gain-map files and HDR round trip described below require 2.11.0 or later.

| Path | Contents |
| :--- | :--- |
| `project.json` | Manifest: format version, project settings (including Ultra HDR settings), workflow items, album items (including Ultra HDR parameters and status), and project notes (`groupId` is not exported) |
| `media/…` | One entry per referenced storage object (originals, optimized, thumbnails, and Ultra HDR gain maps) |

Every storage key inside the manifest is rewritten to its `media/…` path, so the archive is self-contained and carries nothing about the exporting installation's bucket layout. Files referenced more than once — a library image pinned in the workflow that is also an album item's context — are stored once and referenced by both.

Bundles carry finished work, not generation history: queued and completed **job** rows are not included. A media file that has gone missing from storage is skipped, and the manifest is trimmed to match.

### Importing

On the **Projects** page, use the import button in the header (top right) to open **Project Bundles** at `/projects/import`, then pick a bundle (or drop a `.zip` onto the panel). The archive is streamed straight into the export bucket, then a background worker unpacks it:

1. Reads and validates `project.json`, rejecting archives that are not project bundles or were written by a newer format version.
2. Checks the unpacked media against the storage quota before writing anything.
3. Creates a **new** project — the source project's id is never reused, so importing a bundle beside its original is safe.
4. Uploads each referenced media file into the new project's storage prefix (and any Ultra HDR gain maps into the account's gain map store) and rewrites every reference to the new key.
5. Writes the workflow, album, and Ultra HDR rows (re-queueing any pending gain maps).

Progress is shown per file on the import page, and the finished entry links straight to the imported project. Import tasks use the same claim/heartbeat/reap machinery as exports, so an interrupted worker's task is retried. The uploaded ZIP is deleted once the import finishes, whether it succeeded or failed.

#### From a connected drive

Available from 2.11.0. On earlier versions, download the bundle and use the file upload above.

A bundle that was released to a drive does not have to be downloaded first. The same page lists the drives connected on the [Releases](#drive-releases) page: choose **Browse**, then **Import** next to the archive.

- **OneDrive** shows your folders and the `.zip` files in them.
- **Google Drive** shows only the archives this Remix Studio installation's Google app uploaded there, as one list, newest first. Remix Studio asks Google for access to its own files only, so a bundle that got there any other way has to be downloaded and uploaded here.

The server fetches the archive straight from the drive, resuming if the connection drops, and then unpacks it as above. It is not copied into the export bucket, the file on the drive is left as it is, and a reverse proxy's request-size limit does not apply. If the drive is disconnected before a queued import starts, that import fails.

Imported album items stand alone — they keep their prompt, settings, and media, but not a link back to the job that produced them.

Bundle uploads are a single request body. If a reverse proxy sits in front of the app, its request-size limit (for example nginx's `client_max_body_size`) has to allow the largest bundle you intend to import.

### Verify a round trip

Take a project with one pinned note and a known image. Wait for any desired HDR processing to finish, export the **project**, and check the completed archive for `project.json` and its media. Save the ZIP independently. Import it and open the new project from the completion link. Compare the workflow, note, album count and a downloaded image with the source. From 2.11.0, verify a ready gain map as well. Check the provider and any instance credentials before running again. Keep the source until the checks pass.

If the import fails, read the task error. An album archive lacks the manifest. For a quota failure, check unpacked media size. For an expired drive, reconnect the correct account and submit a new import only after checking whether a project was already created. See [storage cleanup options](/operations/administration#resolve-a-storage-warning).

## Image Watermark Settings

The watermark screen previews the first selected image and configures text, position, padding, font size, opacity, and color. It can be opened from the Album overflow menu, from the selected items menu, or from **With Watermark** inside the Export Package dialog. Style settings are stored per user and saved when the export starts without flipping the saved campaign post watermark toggle.

The selected scope, **raw**/**optimized** choice, and optional **export size** limit (**Original**, **2048 px**, **1600 px**, or **1024 px** longest edge) apply only to the exported archive. Watermarking never modifies source album items. Watermarked files inside the ZIP use the `_watermark.jpg` suffix, and the Exports page marks completed archives as **Watermarked**.

To watermark one image without building an archive, use **Quick watermark** in its album or library card menu. See [Watermarking a Single Image](/concepts/albums#watermarking-a-single-image).

## Drive Releases

Drives are connected on the **Releases** page — a sub-page of Exports at `/exports/releases`, reachable from the link in the Exports header. Release history sits beside it at `/exports/history`. Google Drive and OneDrive are supported, and you can connect as many accounts as you like — several Google Drives side by side is fine.

A completed export can then be released to any of them. When more than one drive is connected, the upload action asks which one to use; with a single drive it goes straight there.

The delivery worker:

1. Loads the completed ZIP from the export bucket.
2. Refreshes the connection's credentials when needed (and marks the connection expired if that fails, so the UI can prompt for a reconnect).
3. Streams the archive to the provider in resumable chunks and records transferred/total bytes.
4. Stores the returned external ID/URL on completion and writes a release-history row.

Removing a connection deletes its stored credentials. It does not remove files already uploaded to that drive.

From 2.11.0, project bundles on a drive can be [imported back](#from-a-connected-drive) without downloading them first.

Every drive authorizes over OAuth, so Remix Studio only ever holds a revocable, scoped token — never an account password.

::: info MEGA was removed
MEGA used to be offered as a third drive. It has no OAuth API: connecting an account meant storing its password, because MEGA derives the account's master key from it on every sign-in. That is an unscoped, unrevocable, full-account secret, so MEGA support was dropped and existing connections (and the passwords behind them) are deleted on upgrade. Past MEGA releases remain visible in Release History.
:::

## Storefront Releases

When a supported storefront is connected, a completed archive can become a digital product. Product publishing uses the same delivery-task infrastructure but adds product metadata, cover processing, file upload, and publish phases.

See [Selling Exports](/concepts/selling-exports).

## Failure and Recovery

From 2.11.0, the export view includes more specific errors and the worker can resume interrupted source reads.

Export and delivery tasks store attempts, claim/heartbeat state, and error text. Worker loops can reclaim stale tasks after a process interruption. A failed task remains visible for diagnosis, and a failed export shows its reason on the Exports page, naming the file when one file caused it (select it for the full message); create a new export or delivery after correcting the underlying storage, credential, or remote-service problem.

While an archive is built, a source file whose download breaks off or goes quiet for 20 seconds is picked up from where it stopped, up to three times, before the export fails. A slow upload of the archive does not count against the files in it; an export only fails for lack of progress after five minutes without any.

Source album files must remain available until export processing completes. Deleting source objects while a task is running can cause the archive to fail.

## Related

- [Storage](/concepts/storage) — two buckets, quota accounting, and endpoints.
- [Projects & Albums](/concepts/projects) — selecting source results.
- [Ultra HDR](/concepts/ultra-hdr) — gain maps and the HDR studio.
- [Selling Exports](/concepts/selling-exports) — Gumroad product publishing.
