# Ultra HDR

Image albums can carry an **Ultra HDR** version of every picture: the original JPEG plus a gain map that tells an HDR screen how far to lift each pixel above SDR white. The original is never changed. On an SDR screen, or in an app that ignores gain maps, the file looks exactly like the original; on an HDR screen in Chrome, Edge or Safari the highlights open up.

Each album item has one saved set of HDR settings and one gain map made from them. Change the settings and generate again at any time; the new gain map replaces the old one.

## Turning It On for a Project

In an image project's settings, switch on **Ultra HDR** and pick the default look, gain map quality and size. From then on each newly generated image is queued for a full-resolution gain map once its original and optimized copies are saved. The album shows the SDR picture while the item waits, and switches to HDR when its gain map is ready. A failed gain map never affects the image itself.

Images you [upload to the album](/concepts/projects#album-texts-or-audios) are queued the same way while the switch is on, so your own photos get gain maps too. Images already in the album are not queued by the switch. Open the studio to generate them.

## The Ultra HDR Studio

Open **Ultra HDR Studio** from the **Album** overflow menu on an image project (or from an individual album item's menu) to launch `/project/:id/ultra-hdr`, loaded with every image in the album. **Back to album** returns to the project at the same page, filter, and scroll position.

- **Filmstrip** — every image with its status (SDR only, queued, generating, ready, needs update, failed). Filter by status and select several images to act on together. When items are selected, the selection bar shows **Generate N selected** right beside the count (collapsing to an icon button on compact screens).
- **Compare views**:
  - **Side by side** — SDR and HDR together, zoomed and panned in step.
  - **Split** — one image with a divider to drag between SDR and HDR.
  - **Looks** — the current image in four looks at once; click one to use it.
  - **Single** — the HDR image alone. Hold Space or the SDR button to see the original.
- **Inspector** — choose a preset or tune the four parameters, then save to the current image, **Apply to selected** or **Apply to all**. Applying only saves the settings. With items selected, the primary button switches to **Generate N selected** (keeping single-item **Generate this image** in the overflow menu) and reports queued, already-up-to-date, and already-in-queue counts separately.
- **Downloads and exports** — download one Ultra HDR JPEG (`<base>_HDR.jpg`), or export the selection or the whole album as a ZIP that appears on the [Exports](/concepts/exports) page.

The studio reports whether the current screen can show HDR. On an SDR screen the previews look like the original, but downloads and exports still carry the full range.

While a slider moves, the server renders a temporary preview from the optimized copy. Nothing is stored until the settings are saved.

## Parameters

| Parameter | Range | What it does |
| :--- | :--- | :--- |
| **Peak boost** (`stops`) | 1.5–4.0 EV | How far above SDR white the brightest highlights may go. |
| **Highlight threshold** (`knee`) | 0.35–0.75 | Brightness where the lift starts. Lower values brighten more of the image. |
| **Ramp** (`curve`) | 0.8–2.0 | How quickly highlights reach full boost past the threshold. |
| **Color protection** (`sat`) | 0–0.6 | Keeps bright, saturated colors from washing out. `0` boosts brightness only and stores a single-channel gain map. |

### Built-in Presets

| Preset | Peak boost | Threshold | Ramp | Color |
| :--- | :--- | :--- | :--- | :--- |
| SoftHDR (default) | 1.5 | 0.66 | 1.2 | 0.6 |
| Cinema natural | 2.5 | 0.55 | 1.2 | 0.25 |
| Cinema dramatic | 3.0 | 0.55 | 1.2 | 0.25 |
| Cinema portrait | 3.0 | 0.62 | 1.2 | 0.25 |
| High impact | 3.5 | 0.55 | 1.2 | 0.25 |
| Mono | 3.0 | 0.55 | 1.2 | 0 |

Save any look as a preset of your own (up to 50 per account) from the inspector's preset menu, where you can also rename, update or delete them. Your presets appear next to the built-in ones in every project and over MCP.

### Gain Map Quality and Size

A preset covers the look only. Quality and size are chosen separately:

- **Quality** — JPEG quality 100, 98, 95 or 90. 100 is the best; 98 looks the same and is noticeably smaller. Lower values can band smooth highlights.
- **Size** — full resolution, 1/2 or 1/4 per side. Full resolution lines up with every pixel; the smaller sizes save far more space, but highlights can glow past sharp bright edges.

## How Files Are Stored

[Remove originals](/concepts/albums#remove-originals) permanently replaces eligible full-size images with optimized JPEGs. A later download, export or Trash restore cannot recover the discarded pixels.

Remix Studio stores gain maps, never a second copy of the whole picture. Each item with HDR keeps up to two:

| File | Made from | Used for |
| :--- | :--- | :--- |
| Full gain map (`hdr-gainmaps/{userId}/{itemId}_raw.jpg`) | The original image | Downloads and ZIP exports |
| Preview gain map (`hdr-gainmaps/{userId}/{itemId}_opt.jpg`) | The optimized copy | The album, the lightbox and the studio |

When an item has no separate optimized copy, one gain map serves both.

The browser joins the optimized JPEG and the preview gain map into an Ultra HDR JPEG on the fly, in a couple of milliseconds and without decoding pixels, so HDR previews need no work from the server. Downloads and exports join the original with the full gain map in the same way. If the saved settings changed since the gain map was made, a download makes a fresh one from the saved settings, so a file always matches what was saved. A downloaded or exported Ultra HDR JPEG keeps what the original carried: its EXIF (location, capture time, camera), its colour profile, and its XMP (ratings, titles, descriptions, editing history). Anything in that XMP describing an earlier gain map is dropped, since the file now carries a new one.

Both gain maps count toward the user's storage, and a gain map that would go over the storage limit is not saved: the item fails with a quota error and the earlier gain map stays. Deleting an item, or emptying it from the [Recycle Bin](/concepts/trash), deletes its gain maps; a trashed item gets its HDR settings back on restore. When an album's originals are purged to keep only the optimized copies, the full gain maps go with them, and downloads and exports then use the optimized copy.

## Export File Names

Exported and downloaded Ultra HDR JPEGs carry an `_HDR` suffix so they stay distinguishable from SDR files (without duplicating existing `_HDR` or `_watermark` suffixes, and preserving dots inside stems such as `shot.01.png` → `shot.01_HDR.jpg`):

| Output | File name |
| :--- | :--- |
| Plain Ultra HDR export or single download | `<base>_HDR.jpg` |
| Watermarked Ultra HDR export | `<base>_HDR_watermark.jpg` |
| Watermarked SDR fallback (gain map proportions mismatch) | `<base>_watermark.jpg` |
| Non-image pass-through (video, audio, GIF) | Unchanged |

Single-image downloads (`/api/projects/:projectId/hdr/items/:albumItemId/download`) and inline Ultra HDR originals (`/original`) use the same naming helper, adding an RFC 6266 UTF-8 `filename*` header when the original name contains non-ASCII characters.

## Watermarks

An Ultra HDR export can carry a watermark: switch **Export Ultra HDR version** on in the web watermark screen, or pass `watermark` / `watermarkSettings` to `export_project_album` (with Ultra HDR) or `export_album_hdr`. The watermark is drawn on each image as in any watermarked export. The gain map is made from the image without the watermark, so the text is never read as a highlight, and then the same text is drawn on the gain map in black at the same opacity. Black on a gain map means no boost, so the watermark shows at the same brightness on an HDR screen as on an SDR one instead of glowing like a highlight.

A gain map is the image scaled evenly, and a watermark's size and margins follow the image's short edge, so drawing it at the gain map's own size lines it up with the image whatever the gain map's scale. An image whose stored gain map does not match its proportions goes into the ZIP watermarked without HDR (named `<base>_watermark.jpg`), and the server logs it.

Campaign post images are plain JPEGs, with no gain map.

## The Gain Map Queue

Gain maps are made by one queue for the whole server, separate from the [generation queue](/concepts/queue). It runs items first in, first out, `ULTRA_HDR_CONCURRENCY` at a time (default `1`).

- Each user sees and controls only their own items. The **Queue Monitor** lists queued, processing and failed gain maps, with a retry for failed ones.
- A worker always reads the item's latest saved settings. If the settings change while it runs, the result is kept but the item is marked **Needs update**, or runs again if it was queued again.
- Items left processing when the server stopped are queued again on the next start.

## Engine and Deployment

Gain maps are computed by `uhdr_itm`, a small C++ program that streams the image row by row: about 10 MB of memory for a 4K image and under 60 MB for 8K. Each run is a short-lived child process, so memory goes back to the system after every image. Packaging into an Ultra HDR JPEG uses `ultrahdr_app` from Google's libultrahdr, built to accept images larger than 8192 px per side.

The Docker image builds both programs. To run outside Docker, build them and point the server at them:

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `ULTRA_HDR_CONCURRENCY` | `1` | Gain maps made at once. Raise it on hosts with memory and cores to spare. |
| `UHDR_ITM_BIN` | `native/uhdr-itm/bin/uhdr_itm`, then `/usr/local/bin/uhdr_itm` | Path to the gain map generator. |
| `UHDR_APP_BIN` | `native/uhdr-itm/bin/ultrahdr_app`, then `/usr/local/bin/ultrahdr_app` | Path to the Ultra HDR packager. |

## MCP and the Assistant

The same tools are available to MCP clients and to the built-in [Assistant](/concepts/assistant):

| Tool | Purpose |
| :--- | :--- |
| `update_project_hdr_settings` | Turn automatic gain maps on or off and set the project's default look. |
| `get_album_hdr_items` | List album images with their HDR settings and status. |
| `inspect_album_images_for_hdr` | Load images for the model to look at, with brightness statistics, to choose settings per image. |
| `update_album_hdr_params` | Save settings for chosen images, optionally queuing them. |
| `generate_album_hdr_gainmaps` | Queue gain maps for chosen images, or every image that needs one; returns `enqueued`, `skipped` (already up to date), and `inFlight` (already queued or processing) counts. |
| `export_album_hdr` | Start an Ultra HDR ZIP export, optionally with a watermark. |
| `list_hdr_presets` / `create_hdr_preset` / `update_hdr_preset` / `delete_hdr_preset` | Manage the user's own presets. |
