# Work with albums

Open a project and choose **Album**, **Texts** or **Audios**.

Use the image card menu → **Open Original** to save a picture from your browser. Opening the preview alone can show a smaller version. For an image with **Original removed**, the menu reads **Open Image** and the optimized file is the largest remaining copy.

The final tab holds results created by generation or direct upload.

- Image and video projects provide visual browsing and a lightbox/player.
- Text projects show generated text and its prompt/context; multiple text results can be compared.
- Audio projects provide audio result controls.

**Upload** in the album's overflow menu (or on an empty album) adds files from your device: images to an image album, videos to a video album, audio to an audio album. Pick several at once; each is stored like a generated result, with its thumbnail and optimized copy, and keeps its file name (`IMG_0042.jpg`, numbered `IMG_0042_2.jpg` when the album already has one). iPhone HEIC photos are accepted and stored as JPEGs (`IMG_0042.HEIC` becomes `IMG_0042.jpg`), so they work everywhere a JPEG does, Ultra HDR included. Camera photos stored sideways are turned upright, and the aspect ratio and video length are read from the file. A photo keeps its location, capture time, camera, colour profile and XMP through all of this. Uploaded items show **Uploaded** where a generated one shows its model. Text albums take no uploads.

The collection supports selection, page-size choices, filename changes, tagging, export, copying and moving to a library or another project, workflow reuse, and recycle-bin deletion. Select items to open the action bar. Its three-dot menu holds additional actions. The search box matches an item's name and its prompt across the whole album, not just the page on screen.

The active tab, page, and supported filters live in URL search parameters (including `completedPage`, `completedSize`, and `completedSort` on the Done tab), so navigation, shared links, and switching back from sub-pages such as Ultra HDR Studio or Export With Watermark return to the same page, filter, and scroll position. The album opens at 500 items per page; a page size you pick (25 to 500, or all) is remembered for that project in this browser, and an `albumSize` parameter in a shared link still takes precedence.

Each card or row, and the lightbox, has a **Copy ID for AI** button. It copies `project:<projectId>/album-item:<itemId>`, a reference the [assistant](/concepts/assistant) or an [MCP](/integrations/mcp) client can act on directly — paste it into a chat to say exactly which result you mean. **Start chat with AI** beside it opens a new assistant conversation with the reference already filled in.

Album files are renamed one at a time from the album; an MCP client can rename many at once with `rename_album_items`, replacing, adding or stripping a filename prefix, and the job record and file variants are kept in sync either way. Filenames cannot contain `%`, `?` or `#`.

## Remove originals

Use this on an image album only if the smaller version is sufficient for future work.

::: danger Permanent loss of full-resolution files
An eligible image keeps one optimized JPEG, at most 2048 px on its longest side. Downloads, exports, copies to libraries, remixes and watermarks will use that file. Trash cannot restore the discarded original. Check a downloaded original or a saved [project bundle](/concepts/exports#project-bundles) first. A bundle made before the latest images arrived cannot contain them.
:::

1. To target just two pictures, check those two and open the selection menu → **Remove originals**. Without a selection the album menu offers **Remove originals of matching items** with a search or filter, or **Remove all originals** otherwise. Matching items can extend beyond the visible page.
2. Review the count, estimated savings, last bundle date and whether it was saved to Drive. Cancel if the scope or backup is uncertain. A running export blocks removal until it finishes.
3. Check **Keeping their originals**. Files referenced by unsettled jobs, conflicting JPEG names, unsupported files and already optimized-only entries are skipped. Transparency can only be detected while reading the original, so the final count can be lower than the preview. Resolve the cause only if it is safe to do so.
4. Confirm **Remove originals** only once. Check the final count and **Original removed** badge. A skipped item can remain full size. For unreferenced objects use [Project Assets](/concepts/projects#project-assets) instead.

To keep the original and send someone a smaller file, choose an [optimized export](/concepts/exports#raw-and-optimized-versions) instead of removing anything.

## Tagging Album Items

Every album item carries a free-form list of tags, the same shape libraries use on their items. Tags are how a finished album is organised after the fact — by campaign, round, subject, or whatever the work needs — without moving anything between projects.

Tag a single item with the tag control beside its filename (media cards) or in its row (text and audio lists). To tag many at once, use **Tag Selected** / **Tag All** in the toolbar; that dialog offers three operations:

- **Add** — the given tags are added, existing tags are kept.
- **Remove** — only the given tags are taken away.
- **Replace** — the items end up with exactly the given tags; an empty list clears them.

With nothing selected, a batch applies to every item the current filters select, not just the page on screen — so filtering to one tag and adding another retags that whole slice in one action.

The toolbar's tag filter lists every tag in the album with how many items carry it. Selecting more than one tag can mean either **Match All** (an item must carry every selected tag, the default) or **Match Any** (at least one), switchable in the same dropdown. The selection lives in the `albumTags` and `albumTagMatch` search parameters, so a filtered view can be linked or bookmarked. Clicking a tag chip on an item filters to that tag.

Tags follow the item: they survive a move to the recycle bin and a restore, they are written into project bundles and read back on import, and they are copied onto the resulting library items when album items are copied to a library.

Tags are normalised on write — trimmed, de-duplicated case-insensitively, capped at 64 characters each and 30 per item — so a stray space or a difference in capitalisation cannot split one tag into two entries in the filter list.

### Tags and Source Items From Libraries

A result starts with the tags of the library items it was drafted from. If a draft picked a subject tagged `portrait` and a style tagged `film`, the result arrives in the album with both, so the album can be filtered by the same tags as its sources without tagging anything by hand. This applies to drafts made in the app and over MCP, in every project type.

Each drafted job and the album items it creates also record the `{ libraryId, itemId }` pairs of the library items the combination picked (`sourceItems`, indexed on `AlbumItem`), so a result can be traced back to the exact library items it was made from and a library item to the results made from it. That record survives job updates, copying album items to another project, and a trip through the recycle bin, and is returned by `get_album_items` and `get_album_item` over MCP; project bundles leave it out because the referenced libraries are not inside the bundle.

### Auto-Tagging

A vision model can write tags for you. Choose it once under **Account → Preferences → Auto-tagging**: a provider whose models can read images (Google AI, Vertex AI, OpenAI, Claude, Grok, MiniMax, APIMart, Azure Foundry or OpenRouter), one of its models — custom aliases included — and a **concurrency limit**, the most tagging requests sent to the provider at once (1–16, default 2). Lower the limit if the provider starts rejecting requests for exceeding its rate limit. Choosing no provider turns auto-tagging off.

Then start a run from the album or selection overflow menu — **Auto-tag Selected**, **Auto-tag All**, or **Auto-tag matching items** while a filter or search is active — or from the wand button in an image or text library, which covers the selection, the matching items or the whole library. The dialog names the model and skips items that already have tags unless you clear **Skip items that already have tags**.

- Each item gets 5–10 tags in your interface language. The model is shown the collection's most-used tags and reuses them where they fit, so a library does not end up with `portrait`, `Portrait` and `portraits`.
- New tags are added to the ones the item already has, including any you added while the model was working.
- Images and text are tagged; video and audio are not yet. An image is sent as a small PNG made from its thumbnail.
- A progress bar shows the run, with **Stop**. Failures stay listed with their reasons until you retry or dismiss them, and a request that hangs for two minutes counts as failed.
- Runs are held in memory, so a server restart drops a run in progress. Start it again with **Skip items that already have tags** on to pick up where it stopped.

## Copying and Moving Results

**Copy to…** and **Move to…** on the selection bar or its overflow menu open the same dialog. Switch between **Copy** and **Move** at the top, then pick where the items go:

- **Library** — a library of the album's media type: an existing one from the searchable list, or a new one named on the spot. For images and videos, choose **Optimized** (smaller derived asset when available) or **Raw** (original generated/uploaded asset).
- **Project** — another project of the same type: an existing one, searchable by name with its album count beside it, or a new one, which inherits this project's type and generation settings since the results were produced under them.

The dialog previews the items and says what the chosen combination does to the album:

| | Library | Project |
|---|---|---|
| **Copy** | Library items are created from the results, with their own copy of each file and their tags. The album is unchanged. | The results are copied with the completed job behind each one and its workflow snapshot, so the Done history and **Reuse workflow** work in the destination. The album is unchanged. |
| **Move** | The results are copied into the library, then go to the recycle bin, where they can be restored until it is emptied. | The results leave this project with their files, the job record behind each one and its workflow snapshot. |

With nothing selected, **Copy all to…** (or **Copy this page to…** while a filter or search is active) copies without a selection; a move always needs one.

When it finishes you stay on the album, and moved items leave the page at once. The confirmation names the destination and links to it; the link opens in a new tab.

A remembered destination is proposed the next time: the kind of destination per action, and the library or project per media type. Only a completed copy or move is recorded, so browsing the list and backing out does not change the next proposal.

Files are copied into the destination's storage folder, and a name already taken there is given a numbered variant so nothing is overwritten. A copy into a project gets its own files and new record ids, so either project can later be cleaned up without affecting the other; a reference to a library file stays a reference. A move into a project deletes a source file only once nothing left in the source project points at it — a reference shared with a workflow step or with a job that stayed behind is left in place, so both sides keep working. A job that is still running does not move; its album item does, and the job stays with the project its worker is writing into. Only completed jobs are copied.

## Watermarking a Single Image

Choose **Quick watermark** in an image card menu to open that result in a new tab without queueing an export. **Close** closes the tab when you are done. The page starts from your saved watermark settings — text, position, padding, font size, opacity, and color — and previews them over the image as you change them. When the result has an optimized version, choose **Raw** or **Optimized**; the preview shows the version that will be rendered.

**Create** renders the watermarked image on the server and downloads it to your browser as `<name>_watermark.jpg`. Nothing is written to storage and nothing appears on the Exports page: the file is sent once, and creating it again renders it again. Changes made on the page are not saved, so your saved watermark — which campaign uploads also use — stays as it was.

Image libraries have the same menu action on each card, and ComfyUI projects offer it for their image results.

## Remixing Album Images

Remix one image from its album card menu, or select multiple images and launch **Remix** from the floating selection bar.

The remix dialog lets you adjust the prompt, choose an image model (defaulting to the project's model), and set the aspect ratio, size tier, background, and output format. Size options are normalized across model families—switching models carries your choice to the closest tier and defaults one tier above the source image—while **Match source** detects each image's original aspect ratio and format on the server before staging image-to-image draft jobs.

When remixing a single image, **Edit image** opens the same crop and draw editor used on workflow image items. The edited copy is saved to the project and becomes the draft's input, with the source's size and format read from it; the undo button goes back to the original.

To make a picture larger without changing it through a prompt, pick an [upscaling model on your own runner](/integrations/runner-jobs#enlarge-an-image) in this dialog (on main after 2.11.0).
