# What's New

What changed in each Remix Studio release. For the full technical record, see [`CHANGELOG.md`](https://github.com/ShinChven/remix-studio/blob/main/CHANGELOG.md) or the [GitHub Releases](https://github.com/ShinChven/remix-studio/releases) page.

::: tip Spotted a bug or have an idea?
Please open a ticket on [GitHub Issues](https://github.com/ShinChven/remix-studio/issues) — your reports and feature requests directly shape what ships next.
:::

---

## On main after 2.11.0

These changes are in source after the 2.11.0 tag. A server pinned to that tag lacks them.

- [Pick any file stored for a project](/concepts/projects#use-a-stored-file-in-a-workflow-step) for an image, video or audio workflow step, whether it is in use or not.
- [Enlarge an image](/integrations/runner-jobs#enlarge-an-image) 2 or 4 times, or up to 4K, with an upscaling model on your own runner (experimental).
- [Cancel a job on your own runner](/integrations/runner-jobs#cancel-a-job), waiting or running. It goes back to **Drafts**, ready to run again.
- [Select part of a prompt](/concepts/projects#draft) in a job's details. A click no longer selects the whole text, and **Copy** buttons copy all of it.
- [Archive a project from Home](/concepts/projects#archive-a-project), with **Undo**. [Project menus](/concepts/projects#project-menus) on Home, the Projects page and inside a project now share the same actions, order and wording.
- [Campaign posts no longer go out twice](/concepts/campaigns#scheduling-and-send-now) when sends overlap or a platform does not confirm a post. An unconfirmed post is marked `failed` and is not retried.
- The selection toolbar stays at the bottom edge of the window, even under a short list.

---

## 2.11.0 — Run models on your own machines

*Connect your own computer or a Google Colab GPU with Remix Runner, hide work from AI agents, import project bundles straight from a drive, and get more reliable exports. Check the [upgrade notes](/operations/upgrading#_2-11-0) first.*

**Added**

- **[Remix Runner](/integrations/runner)** — Run open image and video models on your own hardware. [Authorize a runner](/integrations/remix-runner) on your computer or Colab through a link, then [run and monitor image and video jobs](/integrations/runner-jobs) from your projects.
- **Start and end frames** — [Open or close a video on your own picture](/integrations/runner-jobs#start-and-end-frames) with runner models that support it, and choose which one a single image is.
- **Runner LoRAs (experimental)** — [Add a LoRA](/integrations/runner-jobs#add-a-lora) from your runner to a workflow, with its own strength.
- **Hide from AI agents** — Keep the assistant and MCP clients out of a [library, project, album or campaign](/concepts/assistant#hiding-libraries-projects-and-campaigns).
- **Import from a connected drive** — [Import a project bundle](/concepts/exports#from-a-connected-drive) from Google Drive or OneDrive without downloading it first.
- **Actual image dimensions** — Album details show an image's real width and height.
- **SoftHDR preset** — A gentler [Ultra HDR look](/concepts/ultra-hdr#built-in-presets) with stronger color protection.

**Changed**

- **SoftHDR is the default look** — It replaces Cinema natural, which is still available.
- **Gain maps in project bundles** — [Bundles](/concepts/exports#project-bundles) keep Ultra HDR gain maps, and the app and MCP share the same export options.

**Fixed**

- **Export reliability** — Slow uploads no longer fail healthy files, and brief download stalls resume where they stopped.
- **Export errors** — A failed export [shows its reason](/concepts/exports#failure-and-recovery) and names the file that caused it.
- **Ultra HDR switch** — The export dialog offers it when the album's HDR images are on another page.

---

## 2.10.0 — Project organization, watermark exports and Ultra HDR polish

*Organize projects with groups, Markdown notes and an assets manager, customize assistant instructions and memory, export resized watermarked sets, and batch-generate selected Ultra HDR gain maps with `_HDR` file names.*

**Added**

- **Project groups** — Organize projects into groups with dedicated **Projects** and **Groups** tabs, badges, filters and MCP tools.
- **Project notes** — Keep pinned Markdown notes per project with live updates, bundle/merge support and MCP tools.
- **Project assets** — Replace Manage Orphans with a full **All / In Use / Unused** assets view that re-verifies references before deleting.
- **Collapsible workflow panel** — Toggle the workflow pane (`W`) to focus on results full width.
- **Assistant instructions and memory** — Set account-wide instructions and manage facts the assistant carries across chats.
- **Copy ID for AI in the lightbox** — Copy item or post references directly while viewing full size.
- **Direct watermark downloads** — New `watermark_image` MCP/assistant tool streams a watermarked JPEG via a short-lived signed URL.
- **Watermarked album export controls** — Export straight from the Album menu with size limits (`Original`, `2048 px`, `1600 px`, `1024 px`), preview labels and Exports page badges.
- **Generate selected Ultra HDR items** — Queue gain map generation for selected items from the filmstrip bar or inspector, with separate queued and up-to-date counts.

**Changed**

- **Project info dialog** — Unifies project info, Copy ID/Ref and inline editing in one dialog.
- **Ultra HDR `_HDR` file names** — Exports use `_HDR.jpg` (or `_HDR_watermark.jpg` when watermarked), keeping dotted stems and Unicode names on single downloads.
- **Ultra HDR Studio in Album menu** — Moved from the project menu into the Album overflow menu.
- **Phone layouts and place memory** — Dedicated phone list rows, compact provider headers, and preserved page/filter/scroll positions when returning or switching tabs.
- **Queue monitor pages** — Shows 25 jobs per page per project or provider while keeping full counts.

**Fixed**

- **Queue responsiveness** — Uses thumbnails for reference images, avoids redundant reloads, checks four remote tasks at once, and streams URLs directly to URL-capable providers.
- **Session and account storage safety** — Tightens OAuth approval and single-use codes, keeps files scoped to the owning account, avoids filename collisions on library copies, and moves library items atomically.

---

## 2.9.0 — Projects in the recycle bin and new video models

*Restore deleted projects from a redesigned recycle bin, copy a project's ID for AI, compare results by resolution and model, and generate with HappyWan, Muse Video 2 Ext and Gemini Omni 1.2 Flash Ext.*

**Added**

- **Deleted projects go to the recycle bin** — Deleting a project can be undone, and it waits in the bin until you restore it or delete it forever.
- **Copy a project's ID for AI** — From a project's menu, to point the assistant or an MCP client at it.
- **Model documentation links** — MCP model tools return each model's official docs and model page.
- **Resolution and model on album cards** — Grid cards show each result's resolution and model, so results are easy to compare.
- **HappyWan and HappyWan Prime** — Video on APIMart up to 45 seconds, with 4K and 4K HDR on Prime.
- **Muse Video 2 Ext** — Video on APIMart at 720p, up to 30 seconds, with audio.
- **Gemini Omni 1.2 Flash Ext** — Video on APIMart up to 4k, from reference images or a source video to edit.

**Changed**

- **Recycle bin redesign** — Projects and Libraries tabs with counts, a header that totals the whole bin, and deleted projects as stacked tiles.
- **Veo 3.1 Ext names** — The APIMart Veo 3.1 Fast, Quality and Lite models are named for their Ext channel.

**Fixed**

- **Veo 3.1 Ext requests** — Requests follow the channel's rules on seeds and images.

---

## 2.8.0 — Ultra HDR originals and new models

*Open an original in Ultra HDR, generate with Gemini Helium, Seedance 2.6 and Muse Image 2.0 Ext, and find album upload in the menu.*

**Added**

- **Open the original in Ultra HDR** — On an HDR screen, **Open Original** shows the full-size image with its gain map once it is ready.
- **Gemini Helium** — For text and chat on Google AI, Vertex AI and OpenRouter.
- **Seedance 2.6** — Video on APIMart up to 4k and 30 seconds, with image, video and audio references.
- **Muse Image 2.0 Ext** — Images on APIMart at 1K or 2K with up to nine references.

**Changed**

- **Upload in the album menu** — Album upload is now in the bar's overflow menu, also on an empty album.

**Fixed**

- **Project storage** — Project info shows the project's full storage usage.
- **Duplicated projects** — Duplicates keep their Ultra HDR settings.

---

## 2.7.0 — Post tags

*Give a campaign post its own tags, sent to the platforms that have them.*

**Added**

- **Post tags** — Add tags under the post text. DeviantArt uses them as the deviation's tags, and Threads uses the first one as the post's topic. X and Instagram have no tags, so the post text goes there as it is.
- **Tags over MCP** — `create_post` and `update_post` take a post's tags, and `get_post` returns them.

---

## 2.6.0 — DeviantArt, Instagram, and albums to campaigns

*Publish to DeviantArt and Instagram, label AI-generated posts, put any number of images in a post, and let an agent pick album images, watermark them and turn them into posts or an export.*

**Added**

- **DeviantArt** — Campaigns publish to your DeviantArt gallery, with title and tags taken from the post text.
- **Instagram** — Photo posts, carousels of up to 20 items and Reels on professional accounts. Images get black bars instead of being cropped.
- **Any number of media per post** — Each platform takes what it can when the post goes out.
- **AI-generated label** — One switch per post, sent to X, Threads, Instagram and DeviantArt.
- **Albums to campaigns over MCP** — An agent can look through an album, preview the watermark, and build watermarked multi-image posts from the images it picks.
- **Watermarked exports** — Album exports over MCP take a watermark, Ultra HDR exports included.

---

## 2.5.1 — Album uploads, iPhone photos, and Lyria 4

*Add your own photos, videos and audio to an album, iPhone HEIC included, generate music with Lyria 4, and get sharper post images and steadier Ultra HDR.*

**Added**

- **Album uploads** — An **Upload** button on the album toolbar takes the album's kind of media, several files at once. Photos keep their metadata and colour profile, are turned upright, and get Ultra HDR gain maps like generated images.
- **iPhone HEIC photos** — Uploaded HEIC photos are stored as JPEG with their metadata intact.
- **Lyria 4** — Full songs of up to 5 minutes on the Google AI provider, with lyrics kept alongside the audio.

**Fixed**

- Posts publish full-size images, encoded once and kept under X's size limit.
- Ultra HDR downloads and exports keep the photo's XMP.
- A batch's gain maps follow the HDR setting it was queued with, even if you change it mid-run.
- The lightbox shows Ultra HDR without an SDR flash, picks up gain maps that finish while it is open, and keeps the right gain map on each image after a delete; the HDR badge appears only once the gain map is ready.

---

## 2.5.0 — Ultra HDR, open API, album purge, and image annotations

*Give every album image an Ultra HDR version and tune it in a dedicated studio, connect other apps through a REST API, free space by dropping album originals, and annotate images in the editor.*

**Added**

- **[Ultra HDR](/concepts/ultra-hdr)** — Gain maps for image albums that light up highlights on HDR screens and leave the original untouched elsewhere. Turn on automatic gain maps per project, or open the **Ultra HDR** studio to compare SDR and HDR side by side, in a split or across four looks, pick from five cinema presets or your own, and set gain map quality and size. Download single Ultra HDR JPEGs or export the album as a ZIP. The Assistant and MCP clients can look at your images and tune each one.
- **[Open API](/integrations/open-api) & Connected apps** — Read and add to libraries and albums over REST with scoped OAuth and personal access tokens, and manage authorized apps and tokens on one page.
- **[Remove originals](/concepts/albums#remove-originals)** — Keep only the optimized copy of each image in an album to free storage, with a preview of what goes first.
- **[Image editor annotations](/concepts/workflows#edit-a-reference-image)** — Shapes, arrows, text, highlighter, mosaic and numbered steps that stay editable, with full undo and redo.
- **Existing Gumroad products** — Add an export to a product already in your store.
- **Nano Banana 3** — On the Google, Vertex AI and APIMart image providers.

**Fixed**

- Saving a project can no longer wipe or roll back its workflow.
- Exports that stall now fail instead of holding the export slot forever.
- MCP App views show project workflows and posts correctly, and assistant tools register cleanly with Gemini, gateways and Kimi.

---

## 2.4.0 — Azure Foundry, OpenRouter, per-model controls, and redesigned assistant composer

*Connect Microsoft Foundry and OpenRouter, toggle individual models on any provider, search models reliably over MCP, and control assistant tools right from the redesigned composer.*

**Added**

- **[Microsoft Foundry](/concepts/providers#azure-foundry) (`AzureFoundry`)** — 32 adapted models across image (MAI-Image 2.7, GPT Image, FLUX), video (Sora 2), text/assistant (GPT-6.x, DeepSeek, Kimi, MiniMax, Grok, Model Router, Azure-hosted Claude), and TTS audio, with per-model Deployment IDs and one-click **Sync deployments**.
- **[OpenRouter](/concepts/providers#openrouter) (`OpenRouter`)** — 26 Remix Studio–adapted text and image models with a keyword search-to-add bar, quick vendor filter chips, and live `/api/v1/models` ID auto-matching so only the models you add appear in pickers.
- **Per-model enable/disable & keyless providers** — Turn individual models on or off on any provider profile (reflected across projects, Assistant, auto-tagging, and MCP), and set up providers without entering API keys upfront.
- **MCP model search & provider setup tools** — New `search_available_models` tool for large catalogs plus secret-free, confirmation-gated `list_providers`, `create_provider`, and `update_provider` tools.
- **Assistant composer & tool picker** — Redesigned chat composer with a single control bar below the input, [account-level tool toggles](/concepts/assistant#limit-available-tools) grouped by area, and theme-adaptive favicon and brand mark.

---

## 2.3.1 — Export bucket cleanup, safer project archiving, and mobile fixes

*Stop deleted exports in their tracks, sweep leftover files from the export bucket, keep project workflows safe while loading, and smooth out phone layouts.*

**Added**

- **[Orphaned export archives (Admin)](/operations/administration#orphaned-export-archives)** — Admins can scan the export bucket for leftover export archives, unfinished multipart uploads, stale project-import bundles, and expired Gumroad covers, filter by account, and clear selected items safely.

**Changed**

- **Export confirmation** — Starting an export from a project card now asks for confirmation first.

**Fixed**

- **Stopping deleted exports** — Deleting an export mid-build now stops the worker right away, aborts open uploads, and removes leftover files instead of finishing the upload in the background.
- **Project archiving and merge search** — Archiving or editing a project before its workflow finishes loading no longer clears the workflow. Merging or transferring items into another project now searches across all projects (including descriptions), not just the first 200.
- **Mobile chat and layout polish** — On phones, the assistant composer no longer covers the last message, its toolbar stays on one row, the fullscreen chat history dialog uses the full height, and MCP copy fields, queue monitor prompts, and list rows fit cleanly without overflowing.

---

## 2.3.0 — Merge projects, Node 26, and tidier phone layouts

*Fold one project into another, a refreshed runtime, and layouts that hold together on the smallest phones.*

**Added**

- **Merge into another project** — The project menu can merge a project into another of the same type: its drafts, jobs, album, batches and recycle bin move over with their files, and you can delete the emptied project in the same step. See [Merging Projects](/concepts/projects#merging-projects).

**Changed**

- **Node 26** — The Docker image now runs on Node 26 LTS, with every dependency upgraded. See [Upgrading](/operations/upgrading#_2-3-0).
- **Loading indicators** — The batch AI text banner and the export **Archiving** pill show the animated M3 loading indicator.

**Fixed**

- **Pasting images on Android** — Images inserted from Gboard and other Android keyboards now land in the chat composer.
- **Small phones** — Screens stay inside the display at 320–375px wide, with titles truncating and rows wrapping instead of spilling over.
- **arm64 images** — The arm64 Docker image builds again.

---

## 2.2.0 — FLUX 3.1, Gemini 4 Live voices, and safer sign-in

*New image and speech models, faster file steps in workflows, a steadier assistant, and tighter checks on MCP sign-in.*

**Added**

- **FLUX 3.1 Image** — **FLUX 3.1 Image** and **FLUX 3.1 Image Fast** join the Black Forest Labs models, from 1MP up to 16MP, with every BFL aspect ratio plus auto and up to ten reference images. See [Model Profiles](/concepts/models#_3-image-generation).
- **Gemini 4 Live** — A Google AI speech model that reads your prompt aloud or answers it out loud, in a voice you pick from more than 2,000 prebuilt voices with a searchable list. See [Model Profiles](/concepts/models#_5-audio-generation).
- **Upload files from the + menu** — The workflow **+** menu can add several images, videos, or audio files at once as steps, so you no longer need to drag files onto the panel on touch screens.

**Changed**

- **Sign-in approval page** — The page where you approve an MCP client now looks like the rest of Remix Studio, follows your theme in light and dark, and shows progress when you press **Cancel** or **Authorize**.

**Fixed**

- **Assistant writes** — Slow write actions get up to two minutes before timing out, and a timed-out write is checked before it is retried.
- **Approvals** — Sending a new message declines a pending approval, so an old approval card cannot come back and run later. Approvals from the Agent Side Panel stream live and can be stopped.
- **Errors after approval** — When an approved action fails, the assistant reads the error and keeps going instead of ending the turn.
- **Assistant settings** — Settings that fail to load no longer get overwritten with defaults, so saved multi-agent presets stay put.
- **Web Search** — Answering the assistant's questions keeps Web Search on.
- **Audio in older chats** — Audio results in chats opened before 2.1.0's fix now play instead of showing a broken image.

**Security**

- **MCP sign-in checks** — Approving or denying an MCP client always returns to an address the client registered, and clients without a secret must use S256 PKCE. See [Upgrading](/operations/upgrading#_2-2-0).
- **Campaign accounts** — A campaign can only use social accounts that belong to you.

---

## 2.1.0 — Auto mode, remembered composer modes, and Remix

*The assistant can run in Auto mode, your composer choices stick across chats, and the album Rescale action becomes Remix with an edit-first step.*

**Added**

- **Auto mode** — Switch a conversation from **Ask** to **Auto** and the assistant and multi-agent runs carry out write actions without asking each time. Deleting tools (`delete_library_items`, `delete_skill`, `clear_failed_jobs`) still ask. Auto is off by default, is set per conversation from the composer or the Agent Side Panel, and asks you to confirm when you turn it on. See [Multi-Agent Assistant](/concepts/assistant).
- **Remembered composer modes** — Auto mode, Web Search, and multi-agent mode are saved on your account, so new chats start the way you last left them. Home has the same controls as the assistant page and passes your choices into the first message.
- **Edit before remixing** — When remixing a single album image, **Edit image** opens the crop and draw editor first, and the edited copy becomes the input. See [Remixing album images](/concepts/albums#remixing-album-images).
- **Open Original for audio** — Audio items in the album menu now offer **Open Original**, like images and videos.
- **Audio in generation batches** — The `generation-batch` MCP App shows music results with an audio tile and plays them in its lightbox instead of a broken image.

**Changed**

- **Rescale is now Remix** — The album **Rescale** action and its `rescaled` wording are now **Remix**, and results are tagged `remixed`.
- **Multi-agent naming** — Multi-agent routes, tools, and events are renamed (`/api/assistant/conversations/:id/multi-agent`, `get_multi_agent_status`). Existing multi-agent data is kept. The legacy slash-command alias is removed; use `/agents`. API and MCP clients that called the old names need updating. See [Upgrading](/operations/upgrading#_2-1-0).

**Improved**

- **Tools list** — **Settings → Tools** shows one compact row per tool, with the full description and inputs in a dialog.
- **Full-width Home** — Home uses the whole window width on large screens.

**Fixed**

- **Chat scroll** — Reading older messages no longer gets interrupted by a jump to the bottom when the window regains focus or the chat refreshes.
- **Modes from Home** — Auto, Web Search, and multi-agent choices made on Home now carry over to the new chat.

---

## 2.0.0 — Rebuilt Studio UI, Multi-Agent Assistant, and MCP Apps

*A major release: Remix Studio completes its total UI rebuild, evolves the chat assistant into a Multi-Agent Assistant with `/agents` multi-agent teams and inline MCP Apps, tracks live generation batches with auto-resume, and refreshes the text model catalog.*

**Breaking Changes**

- **Total UI rebuild** — The classic interface is retired and the rebuilt interface is now the sole UI served at `/`. Saved `/v2/...` bookmarks and login redirects forward automatically to the root path.
- **Refreshed text model floor** — Bundled text models older than Gemini 3.5, GPT-6, and Claude 5 (along with Gemini 2.5 TTS, replaced by Gemini 3.8 TTS) are removed from bundled providers and APIMart. Existing generation projects fall back automatically to current defaults (`Gemini 3.8 Flash`, `GPT-6.1 Terra`, `Claude Sonnet 5.5`), while assistant chats prompt you to choose a current model. See [Model Profiles](/concepts/models).

**Added**

- **Multi-Agent Assistant (`/agents`)** — Run single-agent conversations or spin up multi-agent teams with a coordinator, parallel specialist agents, a shared blackboard, and scoped agent permissions (`read` or `propose`). Start faster with built-in team presets (**Prompt Batch Shards**, **Campaign Copy & QA**, **Workspace Audit Team**), follow progress in the flat **Agent Side Panel** and interactive **Multi-Agent Architecture Graph**, and watch live plans in the multi-step task tracker. See [Multi-Agent Assistant](/concepts/assistant).
- **Interactive MCP Apps inside chat and MCP clients** — Five sandboxed `ui://` views (`media-grid`, `queue-monitor`, `post-preview`, `project-preview`, and `generation-batch`) render rich interactive interfaces directly under tool results in both the in-app assistant and compatible external MCP clients. See [MCP & MCP Apps](/integrations/mcp).
- **Generation batch tracking & auto-resume** — Starting jobs creates a tracked batch (`get_generation_batch`) with live progress inside the `generation-batch` MCP App. When a batch finishes, the server automatically resumes the assistant turn so your agent can inspect, tag, or export results without manual prompting.
- **Web Search grounding & Anthropic thinking** — Enable Web Search grounding on Google AI, OpenAI, and Anthropic assistant turns, and inspect Anthropic extended thinking inside quiet collapsible thought pills.
- **Interactive questions (`ask_user`)** — The assistant can pause a turn and present single-choice, multi-choice, or free-text prompts right inside the composer.
- **Dedicated Assistant Skills** — Composer skills now live in their own account-scoped table under **Assistant Settings → Skills** (with `list_skills`, `create_skill`, `update_skill`, and `delete_skill` tools) rather than sharing a regular text library.
- **Album image remixing** — Remix one or more album images from an item's menu or the selection bar using an editable prompt, model-normalized size tiers, and **Match source** aspect ratio and format detection. See [Remixing album images](/concepts/albums#remixing-album-images).
- **Account-level assistant defaults & context breakdown** — Preferred assistant provider and model now save on your account, and clicking the usage ring opens a segmented breakdown of context consumption by category and tool.
- **Settings search in `Cmd/Ctrl+K` (`@`)** — Type `@` in the command palette to jump straight to settings pages and tabs.

**Improved**

- **Redesigned assistant thread & KV caching** — Conversations now use tonal user bubbles, full-width assistant replies, folded tool-call rows, a floating composer, and KV prompt caching across providers.
- **List-pane Queue Monitor & wider Chat History** — Queue Monitor groups projects and providers into clean list panes with neutral stat tiles and an **Idle providers** summary; Chat History now spans full width.
- **UI polish** — Tuned input and button springs, hover physics, project viewer keyboard shortcuts, aligned expanded rail footer, and a pinned search field in the library picker.

**Fixed**

- **Optimistic first message on new chats** — Creating a new conversation keeps the first user message visible smoothly while the initial turn settles.
- **Docker MCP Apps bundle** — Docker builds include `scripts/build-mcp-apps.mjs` so all five interactive MCP App views are bundled out of the box.

---

## 1.27.1 — Safer sign-in limits and recycle bin fixes

*Sign-in rate limits can no longer be sidestepped, the classic recycle bin shows library items and every content type, and a few rough edges in the new interface are smoothed out.*

**Improved**

- **Sign-in attempt limits** — Password login is now limited per address and email, per email from any address, and per address across all emails. Two-factor codes are limited per user, and changing or removing a password or setting up, enabling or disabling two-factor is limited per user. If you run behind a reverse proxy, set `TRUST_PROXY` to the number of proxies in front of the app. See [Account and Security](/guide/account-and-security).
- **Job quantity in new projects** — In the new interface, the quantity field can be cleared while you type (leaving it empty restores the count), Up and Down step by 1 (Shift for 10), Enter commits and Escape reverts.
- **One tone for both project panes** — In the new interface, the workflow and results panes now share the same background.
- **Smoother animations** — In the new interface, the sign-in panel, lightbox counter, library drop overlay and provider form bar no longer use a blurred backdrop, and album card hover effects follow the Hover animations preference.

**Fixed**

- **Classic recycle bin** — The classic [Recycle Bin](/concepts/trash) now has a **Projects** / **Libraries** switch and previews text, audio and video items correctly instead of showing them broken. Restore is unavailable for items whose project or library no longer exists.
- **Snackbar hidden by the selection bar** — In the new interface, messages now appear above the floating selection bar instead of behind it.

---

## 1.27.0 — APIMart for every modality, a recycle bin for libraries, and new frontier models

*Generate text, video and music through APIMart, recover deleted library items, rename finished exports, and pick up Gemini 4, GPT-6 and Claude 5.5.*

**Added**

- **APIMart text, video and audio** — APIMart now covers every modality: 121 chat models (also usable by the assistant), 54 video models across Seedance, Veo 3.1, Kling, MiniMax Hailuo and H3, Wan, Vidu, Grok Imagine, Gemini Omni, PixVerse and more, and Suno V6, Flow Music and GPT-4o Mini TTS for audio. The provider profile marks only the models your key can reach. See [Model Profiles](/concepts/models).
- **MiniMax H3 Image on APIMart** — **MiniMax H3 Image** and its faster **Highspeed** channel generate or edit with up to 16 reference images at 1K, 2K or 4K.
- **Gemini 4, GPT-6 and Claude 5.5** — **Gemini 4 Carbon**, **Argon** and **Hydrogen** on Google AI and Vertex AI; **GPT-6 Astra**, **GPT-6.1 Sol**, **GPT-6.1 Terra**, **GPT-6 Sol** and **GPT-6 Luna** on OpenAI; and **Claude Fable 5.2**, **Opus 5.5**, **Sonnet 5.5** and **Haiku 5.5** on Claude. Older models stay listed, so pinned projects keep working.
- **Deleted library items go to the recycle bin** — Deleting a library item, in the app or through MCP, now moves it to the recycle bin instead of removing it. A **Projects** / **Libraries** switch picks which side you see, and library items can be restored, deleted forever or emptied on their own. See [Recycle Bin](/concepts/trash).
- **Rename finished exports** — Give an export a new name from the Exports page; it becomes both the download name and the folder the archive unzips into, without rebuilding it. See [Exports](/concepts/exports).
- **Ultra and Max storage tiers** — Admins can assign **Ultra** (1 TB) and **Max** (2 TB) alongside Free, Professional and Premium. See [Storage](/concepts/storage).
- **Start chat with AI** — Next to **Copy ID for AI** on library items, album items and posts, one click opens a new assistant conversation with that item's reference already in the composer.
- **Floating selection bar in projects** — In the new interface, selecting drafts, queued jobs, finished jobs or album items brings up a floating action bar, so the results bar and its tools stay put. Press `D` to delete the selection and `Escape` to clear it.
- **Album item details** — The new interface's album item details show the image, video and audio inputs a result was made from.

**Improved**

- **Faster jobs that share reference images** — RunningHub and APIMart upload a reference image once and reuse it across jobs, checking that the uploaded copy still opens before reusing it.
- **Redesigned campaign pages** — In the new interface, campaigns get a summary band, status filter chips with counts, a card grid of posts, a floating toolbar for batch actions, and a sticky side rail on post and campaign forms. Campaign pages are translated in all six languages.
- **Consistent lists everywhere** — Every list in the new interface shares one search, sort, paging and selection bar, keeps its view in the address, stays on screen while refreshing, and fits its labels to the space available in any language.
- **Tags save as you edit** — The album's **Edit tags** dialog saves each change immediately; close it with **Done**.

**Fixed**

- **Blank or broken page after an update** — The app no longer keeps a cached copy of an old build after a redeploy, and reloads once by itself if a piece of the previous build is gone.
- **Album flicker in Chrome** — The new interface's album no longer tears or flickers in Chrome on macOS while scrolling or hovering.
- **Album images reloading** — Album images no longer reload every time a job finishes.
- **Lightbox stuck on the previous image** — Stepping through or deleting in the lightbox keeps the image and counter in sync, and the slideshow countdown matches its timer.
- **Smaller fixes** — Workflow steps can be dragged to the last position, mobile project rows show item counts, empty campaigns hide pagination, long search placeholders are no longer cut off, and Docker image builds no longer fail on the translation check.

---

## 1.26.1 — More APIMart models and simpler mobile project navigation

*Choose from 48 APIMart image profiles and switch between your workflow and results directly from a compact mobile control.*

**Added**

- **48 APIMart image profiles** — The bundled catalog grows from 16 to 48, including Nano Banana 2.1, additional Official and Ext variants, GPT Image 1 and 1.5, Seedream 5.0 Pro and Flash, FLUX 3, HY Image, Muse, MAI, more Qwen and Grok models, Z Image Turbo, Wan 2.7 and Midjourney. Each has an explanation in all six interface languages. See [Model Profiles](/concepts/models).

**Improved**

- **One mobile project switcher** — In the new interface, an icon-only segmented control opens Workflow, Drafts, Queue, Done or Album directly, with accessible labels and queue status indicators.

**Fixed**

- **APIMart generation compatibility** — Requests now follow each model family's aspect ratio, resolution, quality and editing rules. Midjourney uses its dedicated endpoint, asynchronous `202` responses are accepted, and text-only models reject reference images before uploading them. Requests without a model now default to Nano Banana 2.1.
- **New interface layout polish** — Search fields, prompt titles and passkey controls align correctly, library and campaign create buttons remain available on tablets, and orphan-file cards and image editor color swatches no longer inherit unrelated styles.

---

## 1.26.0 — Material 3 Expressive interface, APIMart image models, and source-linked results

*Switch to a new Material 3 Expressive interface with a live theme editor and virtualized job queues, generate images through APIMart across 16 bundled models, and trace every album result back to the library items that produced it.*

**Added**

- **Material 3 Expressive interface (`/v2`)** — A complete second interface built on Material 3 Expressive sits alongside the classic UI at `/v2`. Click **New interface** in the sidebar footer to switch — your browser remembers the choice and opens bookmarks, sign-in redirects and shared links there automatically, with a one-click button in the rail footer to switch back whenever you like. It includes a command palette (`Cmd/Ctrl+K`) for jumping to pages, projects, libraries, campaigns or create actions, and a theme editor side sheet where you can pick a seed color (or extract a palette from an image), color style, contrast, motion, density, corner roundness, text size, status colors, and light/dark/system mode.
  - **Quieter, faster project viewer** — Workflow steps sit above a floating run dock that expands smoothly into generation settings. Draft, Queue and Done lists are virtualized so thousands of jobs scroll effortlessly, and the lightbox pre-decodes neighbouring images so stepping through an album never flashes black.
  - **Redesigned libraries, providers, recycle bin, exports and admin users** — The libraries list filters by type (**All**, **Text**, **Image**, **Video**, **Audio**) and switches between cards and rows. Inside a library, pressing `Cmd/Ctrl+V` outside a text field uploads clipboard files, adds pasted text or `.txt`/`.md` files to a text library, or fetches and uploads a copied image or media URL in a media library. Providers, the recycle bin, exports and admin users each get an expressive header with summary chips, inline controls and bulk selection bars.
- **APIMart provider** — Connect an **APIMart** account to generate images across 16 bundled profiles — **Nano Banana 2**, **Nano Banana Pro**, **Nano Banana**, **GPT Image 2.5 Sunburst**, **GPT Image 2.5 Flare**, **GPT Image 2**, **GPT-4o Image**, **Seedream 5.0 Lite**, **Seedream 4.5**, **FLUX.2 Pro**, **FLUX.2 Max**, **FLUX.2 Flex**, **FLUX Kontext Pro**, **FLUX Kontext Max**, **Qwen Image 3.0** and **Imagen 4.0** — plus custom model variants that inherit a base model's options while calling any model ID APIMart serves. Reference images are uploaded automatically, and running tasks are checked every 5 seconds. See [Model Profiles](/concepts/models).
- **Results remember which library items they came from** — Each drafted job and the album items it produces now record the `{ libraryId, itemId }` pairs of the library items their combination picked (`sourceItems`), preserved when jobs update, when results are copied to another project, and through the recycle bin, and returned by `get_album_items` and `get_album_item` over MCP.

**Improved**

- **Faster storage overview on large accounts** — Opening the storage overview without per-project breakdowns now totals usage in two SQL queries instead of reading every project and library in memory.
- **Searchable library and project selectors in the media picker** — The dropdowns in the new interface's media picker can be searched by name and keep long titles tidy on narrow screens.

**Fixed**

- **Drafting from a workflow reused after a move** — Reusing the workflow of a result that had been moved or copied from another project could fail when drafting jobs if the source project still existed. Saved workflow steps now get fresh IDs whenever another project already holds them.
- **S3 and MinIO buckets with more than 1,000 files under a prefix** — Object listings for orphan scans, project and campaign deletion, storage totals and folder renames now page through the whole prefix instead of stopping at the first 1,000 objects.
- **Unpublished Gumroad products now upload their archive** — Creating a Gumroad product with **Publish immediately** turned off previously saved only a local draft without uploading the ZIP. The archive and covers now upload to Gumroad either way, and turning **Publish immediately** off simply leaves the Gumroad listing unpublished at the end. See [Selling Exports](/concepts/selling-exports).
- **Full-screen media viewer in Campaign Batch Actions** — Clicking a post's thumbnail in Batch Actions now opens the same uncropped full-screen image and video viewer as the campaign page, with previous/next and arrow keys.
- **Consistent UUIDs for new projects** — Creating a project without a custom ID from the project form, the browser extension or when sending album items to a new project now assigns a UUID, matching MCP and project bundle imports.

---

## 1.25.0 — Civitai projects, auto-tagging, and pages that keep up with your agents

*Generate images and videos with any model on Civitai, let a vision model tag your albums and libraries, see what an agent changes without reloading, and watermark or split a single image in a couple of clicks.*

**Added**

- **Civitai projects** — A new project type generates images on Civitai with any checkpoint, LoRA or embedding from its catalog, paid with your account's Buzz. Add your Civitai API key as a provider, then build the workflow: a checkpoint item and LoRA items — found by searching Civitai or by pasting a link — text that feeds the prompt or the negative prompt, and an image for image-to-image. Several checkpoints, LoRAs or strengths in one item are tried one per job, like a library, so a batch can compare them. Every job and every result keeps the settings and seed it ran with, and MCP agents can build and run Civitai projects too. See [Civitai Projects](/concepts/civitai).
- **Civitai video** — A Civitai project can make videos instead of images, with Wan 2.1, 2.2, 2.2 5B, 2.5, 2.7 or 3.0, or Hunyuan. LoRAs made for the engine and a negative prompt work as for images, and the first image becomes the start frame (Wan 2.7 and 3.0 also take an end frame). See [Civitai video](/concepts/projects#civitai-video).
- **Pages that keep up with your agents** — What an MCP client, the assistant or another tab changes now shows up on the page you have open, without a reload: new libraries and prompts, new and renamed projects, a project's workflow, campaigns, posts, and posts the scheduler publishes. You only ever receive updates about your own work. See [live updates](/concepts/projects#live-updates).
- **Quick watermark for one image** — A stamp button on image album and library cards opens a new tab to watermark just that picture: adjust the text, position, size, opacity and color with a live preview, then **Create** downloads the watermarked JPEG. Nothing is saved to your storage, and your saved watermark settings stay as they were. See [watermarking a single image](/concepts/albums#watermarking-a-single-image).
- **Split an image into layers** — **Dola Seedream 5.0 Pro Layer Decomposition** on RunningHub takes one image from the workflow and returns a base image plus up to 16 transparent PNG layers, one per element, each saved to the album on its own. A prompt is optional: name what to separate, or leave it out to split every major element.
- **Model explanations** — Every model now explains itself: what it is for, how it differs from its neighbours, and limits worth knowing, like a prompt cap or a required source image. The explanation shows under the model in the project settings and on each card in the model selector, whose search now finds models by it too. In all six languages.
- **Import a workflow from another project** — **Import Workflow** in the workflow panel's menu opens your albums across projects of the same type — Civitai with Civitai, regular with regular; pick a result and its workflow and settings replace this project's after you confirm. See [reusing configuration](/concepts/projects#reusing-configuration).
- **Auto-tagging** — A vision model can now tag your albums and libraries for you. Choose the provider, the model and how many requests run at once under **Account → Preferences → Auto-tagging**, then pick **Auto-tag** from an album's **Actions** menu, or the wand button in an image or text library. Each item gets 5–10 tags in your interface language, reusing the tags the collection already has where they fit, and items that are already tagged are skipped unless you say otherwise. Images and text for now.
- **Results keep their sources' tags** — Results drafted from tagged library items start with those items' tags, so the album filters by the same tags as the libraries behind it.
- **Copy an ID for AI** — Library items, album items and posts have a **Copy ID for AI** button. Paste the reference into the assistant or another AI chat and it knows exactly which item you mean.
- **More for MCP agents** — Agents can read one album or library item straight from a pasted reference, and rename many album files at once, by exact name or by swapping, adding or removing a filename prefix. See [MCP Support](/integrations/mcp).

**Improved**

- **Remix a ComfyUI prompt** — A ComfyUI text input took one typed text or one library, so a prompt could not be assembled from several materials the way a regular project's workflow builds one. A text input now offers **Input** to type the text, or **Remix**, which opens the familiar workflow cards right under it: add typed text and libraries — say `a photo of`, a library of subjects and a library of styles — drag them into order, and every combination of library items becomes its own job. See [ComfyUI Projects](/concepts/comfyui).
- **Copy or move results to a library or a project** — **Copy to…** and **Move to…** in the album's **Actions** menu share one dialog: choose copy or move, then a library or a project, existing or new. Results can now also be copied into another project — with the job and workflow behind them, so **Reuse workflow** still works there — or moved into a library. You stay on the album when it is done, and the confirmation links to where the items went, in a new tab.
- **The album remembers its page size** — Each project's album opens at the page size you last picked for it.
- **Faster projects, pickers and exports** — Opening a project no longer loads every item of every library it uses, and **Add to Draft** builds the drafts on the server. The media picker opens without loading every project and library, the projects list loads faster for big albums, and the Exports page no longer downloads each export's full item list every few seconds.

**Fixed**

- **Images from Gboard in the assistant chat box** — On Android, a copied image, GIF or sticker picked in Gboard now lands in the assistant chat box as an attachment, in versions of Chrome that let the keyboard insert images.
- **The assistant's Stop button** — Stop now stops the running turn, and the conversation takes a new message straight away.
- **Civitai and ComfyUI results in posts** — Results from Civitai and ComfyUI projects can be attached to posts and campaigns.
- **Uploads that vanished after a reload** — A file imported into a ComfyUI input, files dropped onto a workflow, a new workflow item or an edited image could be gone after a reload.
- **ComfyUI over a slow connection** — A rented ComfyUI behind a slow link stays busy: the next job is sent as soon as ComfyUI finishes one rather than after its result has downloaded, slow downloads are no longer restarted after five minutes, and reference files are uploaded once per batch.
- **Files with non-Latin names** — An album file renamed with Chinese or other non-ASCII characters could no longer be renamed again, moved or copied.
- **Selecting library media on a touch screen** — Image, video and audio cards in a library have a checkbox, like album cards.
- **Chrome on iPad** — The app no longer runs off the bottom of the screen under Chrome's toolbar.
- **Videos restored from the trash** — They keep their length and resolution.

**Changed**

- **Dola Seedream 5.0 Pro on RunningHub** — The RunningHub entry called **Seedream 5.0 Pro** is now **Dola Seedream 5.0 Pro**, as RunningHub lists it, so it is no longer confused with **Seedream V5 Pro**, a separate RunningHub listing. Projects keep their selection.
- **Nano Banana 2.1 on Google AI and Vertex AI** — Google's newest image model replaces nano banana 2, which Google stops serving on October 29, 2026. Projects set to nano banana 2 now generate with nano banana 2.1, with nothing to change on your side.
## 1.24.0 — ComfyUI workflows, albums on your TV, and a notification when a batch is done

*Run your own ComfyUI workflows in batches, watch project albums on a TV or open them in a file manager, hear back when a project's queue empties, and let an MCP agent upload files of its own.*

**Added**

- **ComfyUI workflow projects** — A new project type runs a workflow on a ComfyUI instance you host — a local machine, a box on your network, or a rented GPU — so custom checkpoints, LoRAs and node chains can be batched like any other project. Export the workflow from ComfyUI with **Workflow → Export (API)**, and every input is listed by node: numbers and toggles are edited in place, seeds are random for every job unless you pin one, and text and file inputs can draw from a library, so they combine and shuffle like regular workflow steps. The address lives on the project, so a rented GPU that comes back on a new address only needs it pasted in. Instances protected by ComfyUI-Login take an optional access password. See [ComfyUI Projects](/concepts/comfyui).
- **Albums on a TV** — Project albums can now be watched on the living-room TV or opened in a file manager, all read-only and managed under **Account → TV & devices**. **TV mode** at `/tv` is a full-screen viewer built for a remote control, with slideshows and video playback; link a TV by scanning the code it shows with your phone. **WebDAV** opens albums in Finder, Windows Explorer, Infuse, Kodi or rclone. **DLNA**, off by default, lets TVs on your network find Remix Studio by themselves and browse it in their own photo and video app. See [TV & Devices](/integrations/tv-and-devices).
- **A notification when a project finishes** — Turn on **Notifications** under **Account → Preferences** and your browser tells you when a project has worked through its queue — how many jobs finished and how many failed — even with Remix Studio closed. Tap it to open the project. On iPhone and iPad, add Remix Studio to the Home Screen first. No third-party account is needed.
- **File uploads over MCP** — An external agent could organise your media but never add any. It can now upload images, videos and audio and put them in a library, a project workflow or a campaign, including one draft post per file. The file goes straight to the server rather than through the conversation. See [file uploads](/integrations/mcp#file-uploads).

**Improved**

- **Edit and create a project from a dialog** — Editing a project no longer takes you away from it, and creating one no longer leaves the list it will land in. On a phone the dialog is full screen and keeps the keyboard down until you tap a field.
- **Moving album items, in a dialog that remembers where they went** — **Move to Project** opens over the album instead of on a page of its own, so your selection is still there if you back out, and it proposes the project you last moved items to.
- **Quieter TV slideshows** — Only the pictures are shown; the caption and progress appear for a few seconds when you touch the remote. A running slideshow no longer lets the TV's screensaver start.
- **Archived albums on the TV** — TV mode has **Active**, **Archived** and **All** tabs.
- **Album cards always show their date** — The date on an album card disappeared whenever the card got narrow, so it came and went as the window was resized. Narrow cards now show it without the year. Albums also show at most four cards per row, and a wider window makes the cards bigger instead.

**Fixed**

- **Sharing a photo into the app from Android** — On some phones a shared photo arrived as **Share Failed** or as an empty preview, though the image had reached the app. It now comes through.
- **Projects switched between models** — A project set up on one model and moved to another could send the new model a size or quality it does not support, and the job failed. Each model now gets the closest setting it offers, keeping the picture's shape.
- **GPT Image 2.5 on RunningHub** — The aspect-ratio picker offered five ratios RunningHub's API rejects. It now offers the ten it accepts plus **auto**.
- **RunningHub reference images** — Jobs that uploaded a reference image to RunningHub failed with an unrecognised API key.
- **Prompt dialogs under the sidebar** — **Edit Prompt** and the album prompt dialog opened partly hidden behind the sidebar.
- **Sign-in keeps your place** — After an expired session, signing in returns you to the page you were opening rather than the home page.

**Changed**

- **Qwen Image 3 replaces Qwen Image 2 on RunningHub** — **Qwen Image 3 Pro** and **Qwen Image 3** take the place of Qwen Image 2 Pro, and projects set to the old model move to Qwen Image 3 Pro. 21:9 is no longer offered; projects using it switch to 16:9.
- **Solid cards and dialogs** — Cards, panels, menus and dialogs are opaque now instead of translucent, so what is behind them no longer shows through their text.

## 1.23.0 — GPT Image 2.5, an assistant that survives a refresh, and a searchable album

*OpenAI's newest image models arrive on both OpenAI and RunningHub, a chat no longer loses its turn when you reload the page, and the album gains search, a tidier toolbar and a way to move results into another project.*

**Added**

- **GPT Image 2.5** — OpenAI's newest image models are selectable on any OpenAI provider. They ship as two models rather than one: **Sunburst** is the base model tuned for quality, for work where editing precision and subject preservation matter, and **Flare** is the small, speed-tuned one, at roughly GPT Image 2's quality with up to half the latency. Both take the same sizes and aspect ratios as GPT Image 2, from 1024x1024 up to 3840x2160. Transparent backgrounds are back — GPT Image 2 had dropped them — and two quality tiers, **xhigh** and **max**, sit above **high** on the 2.5 models only.
- **GPT Image 2.5 on RunningHub** — The same two models are available through RunningHub's wallet instead of an OpenAI key, in an economy tier and an official-token tier. The official tier is not just a price difference: it takes 32,000-character prompts rather than 20,000, up to sixteen reference images rather than ten, the full quality range including **xhigh** and **max**, and a **Background** picker — the first RunningHub image model to offer one.
- **The assistant survives a refresh** — A chat turn used to live and die with the page that started it, so reloading, locking your phone, or a proxy timing out a long run left work still going server-side with nothing watching it — and a confirmation card that vanished left the conversation stuck waiting on a question it no longer asked. Turns now run independently of the page. Come back to a working conversation and it reattaches, replays what you missed, and follows the run to its result; a pending confirmation is still there waiting for you.
- **Conversation resources in the assistant sidebar** — What a conversation had worked on was announced with a big card in the message stream, repeated per tool call and lost as soon as you scrolled past it. The sidebar now lists them: one compact row per library, project, campaign or post, with the reason it is listed underneath (**Create Prompt**, **Tag Album Items**, **Update Post Text**), most recently touched at the top, each linking into the app. The list survives a reload.
- **Move album items to another project** — Results could be copied into a library but never moved into another project, so a batch generated in the wrong place could only be exported and re-imported, leaving the originals behind and losing their history. **Move to Project** now takes the items and everything behind them — the files, the job that produced each one, and its workflow snapshot with the reference media — so **Reuse workflow** still works from the destination. It opens a confirmation page showing what is selected, its size, what travels with it, and a picker for an existing project or a new one created on the spot.
- **Album search** — The album toolbar has a search box that matches an item's name and its prompt, across the whole album rather than the page on screen.
- **A paged media picker** — The picker loaded a flat 500 items per source and filtered them in the browser, so anything past the 500th was silently unreachable and every open pulled the whole slice down. It pages now, with the same pager the album uses, and searching and sorting cover the whole set.
- **A searchable tag filter in the library preview** — In a library with more than about three rows of tags, the rest were scrollable but invisible and read as missing. The filter now leads with your selection and the most-used tags, and **All tags (N)** opens a panel with search, a most-used / A-Z sort, counts, and a real scrollbar — a bottom sheet on a phone.
- **The same library in several workflow steps** — A library a step already used was greyed out, so a project could never draw two independent items from one library: two subjects from one subject library, or a foreground and a background from one image library. Every library is selectable now, and the **Added** badge counts the references (**Added ×2**) instead of blocking them.

**Improved**

- **A tidier album toolbar** — With items selected the toolbar carried nine controls. Export, copy to library, move to project, tag and delete now sit behind one **Actions** menu, which is what makes room for the search box.
- **The post editor on phones** — Attached media was a list of full-width rows that overflowed a narrow screen and left the thumbnails tiny. It is a grid of square tiles now — two columns on a phone, four on a large screen — with the controls as overlays, and left/right buttons so reordering works by touch. Dragging to reorder on the desktop is unchanged.

**Fixed**

- **Moving album items reported a failure after it had worked** — The move finished, then its cleanup step failed and the whole operation reported an error, so it looked as though nothing had happened when everything had.
- **The album loading overlay covered the grid** — While the album reloaded, a dimmed panel and a spinner were drawn over the results you were still looking at, and once the list had been scrolled they drifted into the middle of the grid. Refreshing now shows a small spinner in the toolbar instead.
- **Album card overlays painted over the selection toolbar** — A row scrolling under the toolbar left its checkbox and delete button drawn on top of the bar.
- **Select-all checkboxes sat left of the row checkboxes** — The header checkbox was a few pixels out of line with the column below it in the project viewer, on Exports, and in the text-library editor.
- **The Rename and Tool approvals dialogs were muddy in light mode** — Both resolved to grey instead of white. Dark mode is unchanged.

**Removed**

- **GPT Image 1.5** — OpenAI shuts `gpt-image-1.5` down on December 1, 2026, and it is retired from the catalog ahead of that date. GPT Image 2.5 Sunburst and Flare, GPT Image 2 and GPT Image 1 Mini are unaffected.

## 1.22.0 — Album tags, upload history per export, and a faster Campaigns page

*Tag anything in a project album and filter by it, see every release a finished export has been through, and page through campaigns instead of waiting for all of them to load.*

**Added**

- **Album tags** — Album items can now carry tags. Tag a single item from the control beside its filename, or many at once from the toolbar, where one dialog offers **Add**, **Remove** and **Replace**. With nothing selected, a batch applies to everything the current filters match rather than just the page on screen, so you can filter to one tag and add another across the whole slice in a single step. The toolbar's tag filter lists every tag in the album with a count beside it and a **Match All** / **Match Any** switch, and the filters live in the URL so a filtered album can be linked. Tags survive a delete and restore, travel inside project bundles, and are copied along when album items are copied to a library.
- **Album tags in the assistant and over MCP** — The assistant can list what a project is tagged with, ask for a slice by tag, and tag items for you — either a set you name or a whole filtered slice. Writing tags always asks for your confirmation first, and the prompt spells out whether it is adding, removing, or replacing.
- **Upload history per export** — Each finished export now has a history button beside its download and release actions, opening a dialog with just that archive's releases: where it went, which account, when, the resulting link, and the full error text if it failed. Previously the only record was the account-wide history page, where one archive's release had to be found among everyone else's.
- **New models** — **Claude Fable 5.1**, **Gemini 3.8 Flash** (on both Google AI and Vertex AI), **Qwen3.8 Max**, and **Grok Imagine Image 2.0** join the catalog. The models they succeed stay listed, so pinned projects keep working.
- **Scheduled post totals** — The Scheduled Posts page now shows how many posts match, in the header, next to the search box as **Showing X-Y of N**, and in the pagination footer; the calendar view also reports how many fall in the month on screen. The Campaigns page shows the same total beside its **Scheduled Posts** heading.
- **Version and commit in the sidebar** — The bottom of the sidebar shows which version and which build you are running, with the commit linking to GitHub.

**Improved**

- **The Campaigns page loads a page at a time** — An account with dozens of campaigns used to load all of them, and every thumbnail in each, before the page could paint. Campaigns now arrive 12 at a time with a pager beneath the grid, and the page number lives in the URL so a page can be linked or survive a refresh. Search is now handled by the server: the box matches campaign names and descriptions across your whole account rather than filtering whichever campaigns had already loaded, and the command palette searches the same way.
- **Confirmation before every destructive action** — Batch **Send Now** published every selected post the instant it was clicked; it now confirms first, naming the campaign and the number of posts, and shows progress as the batch runs. The remaining gaps closed with it: sending or re-sending a single post, removing media from a post, batch unschedule, removing a passkey, deleting a project import, and granting or revoking admin.
- **Tidier campaign cards** — The overflow menu moved to the top-right corner and the post progress sits beside the title, which now gets the full width of the card. The dates lost the time of day, so they fit on one line even on a narrow phone; the campaign detail page still shows the time.
- **Pages open at the top** — Changing page in any list used to leave you wherever the pager was, partway down the new results. Every paginated list now returns to the top.

**Fixed**

- **Campaign dates that cross a year** — A campaign running December 2026 to February 2027 read as though it ended two months before it started, because the year was missing. Campaign, scheduled-post, and Recently Posted dates now show the year whenever it matters.
- **Campaign dates and calendar counts on phones** — The dates on campaign cards were clipped mid-value, the calendar's month summary collided with the next-month button, and the per-day post count was hidden entirely on a small screen. All three are fixed, and the desktop layout is unchanged.
- **Long prompts on Grok Imagine Quality (RunningHub)** — A prompt over 4,000 characters was rejected only after the job had been submitted. The limit is now known up front, so you get the same truncate/keep/cancel choice every other limited model offers. Projects set to the `auto` aspect ratio also work on text-only jobs, and `auto` is now actually offered in the ratio list.

**Changed**

- **Sora 2 and Sora 2 Pro are gone** — OpenAI is discontinuing the Sora API on September 24, 2026 and has published no successor, so both models have been removed and OpenAI no longer appears under video generation. A project pinned to Sora needs another provider's video model. OpenAI's text and image models are unaffected.
- **Grok Imagine video moved to 1.5** — Existing projects keep working and gain 1080p alongside 720p, and durations from 4 to 15 seconds rather than just 6 and 10.
- **Gemini preview models now use their final names** — Three Gemini IDs still pointed at preview endpoints that Google has since moved or shut down. Saved project selections still resolve; nothing to change on your side.
- **Grok Imagine Pro on RunningHub is now called Grok Imagine Quality** — Only the display name changed; it always called the quality tier, which is what the Grok provider lists under that name too.

## 1.21.1 — New models, one-click voice send, and a calmer interface

*Grok 4.6 and Gemini 3.7 Flash arrive, the mic and Send button finally work as one, and two new switches let you tame the interface if your browser struggles with it.*

**Added**

- **Grok 4.6 & Gemini 3.7 Flash** — Both new releases are available for text projects and the assistant. Grok 4.6 brings a 500K context; Gemini 3.7 Flash brings 1M tokens in and 64K out, on both Google AI and Vertex AI.
- **Glass effects & Hover animations switches** — Two new appearance switches in Account preferences, both on by default. **Glass effects** controls the blur behind translucent panels and dialogs; **Hover animations** controls whether cards lift and zoom under your pointer. If the interface ever flickers or tears as you move the mouse across a grid, turning off Glass effects is the first thing to try.

**Improved**

- **Send while you're still talking** — Press Send while the mic is recording and it now stops, transcribes and sends in one go, instead of making you stop, wait, then press Send. Enter and Cmd/Ctrl+Enter do the same. If the transcript fails or picks up no speech, nothing is sent and your draft stays put.
- **A calmer project pane** — The tab bar, the selection bar and the job rows used to sit at three slightly different shades. They now share one flat colour, top to bottom.

**Fixed**

- **White bars in dark mode** — Sticky bars turned white in dark mode when Glass effects were off. They now match their surroundings.

**Changed**

- **Grok Imagine Pro now points at Grok Imagine Quality** — xAI deactivated the Pro tier in May 2026, so projects pinned to it had no working model upstream. Existing selections keep working and need no changes on your side.

## 1.21.0 — MiniMax, a posting trend chart, and assistants that can run your projects

*A new provider across all four modalities, new image and video models, a chart that shows what actually went out, and an assistant that can draft, start, and clear generation jobs for you.*

**Added**

- **MiniMax** — MiniMax is now a provider of its own, covering all four modalities: eight M-series text models led by `MiniMax-M3` and its 1-million-token context, **Image 01** with an optional portrait reference for a consistent character, **Hailuo H3** video at 768P or 2K for 4 to 15 seconds, and **Music 3.0** for both instrumental and vocal tracks. The API URL can be pointed at the mainland China endpoint, and MiniMax works with the in-app assistant.
- **More image and video models** — **Seedream 5.0 Pro** joins the BytePlus provider with its 1K, 1.5K, and 2K tiers and up to 10 reference images, and Seedream 5.0 Lite gains 4K. **GPT Image 2 Official** sits beside the economy tier on RunningHub, so the cheaper and the full-price route to the same model can be picked per project. **MiniMax Hailuo H3** arrives on RunningHub too, in a frame-to-video form and a multimodal reference form that takes images, videos, and audio clips.
- **A chart of what actually went out** — A daily posting trend chart appears above Recently Posted on the Campaigns page and as a view on campaign history, with a red line that shows up only when the range contains failures. Ranges run from 7 days to all time; longer spans roll into weeks or months so a year stays readable, and the range you pick lives in the URL for linking and bookmarking.
- **Assistants can run a project, not just build one** — New tools let the in-app assistant and connected agents draft jobs from a project's own workflow, start them, read the job counts, watch the queue across every project and provider, and clear failed jobs so a stalled project resumes. Agents can also export a whole project bundle or an album archive, list the posts in a campaign, and check which account they are signed in as. Every result now carries a link back into Remix Studio, so an assistant can point you at what it just touched instead of quoting an id.
- **Set the same text on many posts** — A **Set Text** action beside AI Generate writes one block of text to every selected post in a single step, with no model involved.
- **Bulk export cleanup and bigger library pages** — Exports can be selected and deleted in bulk, and the library item list offers 25, 50, 100, or 200 items a page, remembered in the URL. A failed release's full error message now opens in a dialog instead of being cut short.
- **The media picker remembers where you were** — Picking a workflow image or campaign media reopens on the library or album you used last, per feature and across projects, rather than always starting at the first library.
- **One-step sharing** — Sharing into the app from your phone now offers **Save to Library** and **Save to Project** directly, instead of asking a second time on the import page.

**Improved**

- **Batch text generation is a full-screen editor** — The prompt field is no longer pushed below the fold: configuration lives in a left rail and the editor fills the rest at full height, phones get Prompt and Options as tabs, and Cmd/Ctrl+Enter generates.
- **Release history and project import moved** — Release history is now a sibling of Releases under Exports, and importing a project bundle has its own page reached from the Projects header. Old links redirect.
- **Up-to-date dependencies** — Every dependency was upgraded to its latest release, clearing the outstanding high and moderate security advisories.
- **Clearer documentation** — Added a guide for calling the MCP tools over plain HTTP, for clients without MCP support.

**Fixed**

- **Light mode is readable again** — The model selector and several other dialogs composited into a muddy grey in light mode, hover faded text to invisible in 14 places, and hover borders snapped to near-black in 12 more. Dark mode is unchanged.
- **Campaign batch generation no longer fails on the model** — A batch could die against the provider with an unhelpful "model not found". Both the stored and the upstream model id are now accepted, the Gemini model map is current, and when a batch does fail the actual reason reaches you instead of just a count.
- **A project's jobs pane fits its column** — On a narrow desktop window the pane's toolbar buttons overlapped and album cards shrank to about 95px. The pane now sizes its contents against its own width.
- **One album card per row on phones** — Portrait phones were showing two cramped cards side by side.
- **Number fields can be cleared** — The last digit in a number box can be deleted so a value can be retyped from scratch.
- **Drawing on a workflow image keeps its size** — A draw-only edit was saved back upscaled to an arbitrary size instead of the image's own dimensions.
- **The history date filter applies to both views** — The list and the chart now read one shared range, changes apply immediately, a single bound stays open on the other side, and days are cut in your own timezone.

## 1.20.0 — Portable projects, more places to release, and a phone-ready workspace

*Pack a whole project into one file, send finished exports to any number of cloud drives, reuse a setup straight from the album, and work comfortably from a phone.*

**Added**

- **Export and import a whole project** — **Export Project** on a project card's menu packs a project into a single portable ZIP: its settings, workflow, and album metadata plus every file they reference. The bundle lands on the **Exports** page like any other archive, so it can be downloaded, released to a drive, or sold. Drop a `.zip` back onto the Exports page to import it — always as a **new** project, so a bundle can sit beside the project it came from. Bundles carry finished work, not generation history.
- **Releases: every destination in one place** — The store settings screen is now **Releases**, reached from the Exports header. It holds storefronts and cloud drives together, and drives are no longer a single slot: connect any number of them, including several accounts on the same provider. **OneDrive** joins Google Drive, existing connections carry over automatically, and release history covers drive uploads as well as storefront publishes.
- **Kimi (Moonshot AI)** — Added Kimi as a provider, with the `Kimi K3` text profile: a 1-million-token context window and native vision, so reference images can be attached to a text workflow. The API URL can be pointed at the mainland China endpoint, and Kimi providers work with the in-app assistant.
- **Seedance 2.5 video** — BytePlus adds Dreamina Seedance 2.5, which accepts video and audio references alongside image frames — up to 30 images, 10 videos, and 10 audio clips per job. Audio generation now follows the project's sound setting.
- **Reuse a workflow from the album** — Album, text, and audio entries each carry their own reuse control, and the image lightbox has one too (press `R`), so a setup can be picked while looking at the finished piece. If a result has no stored snapshot, the workflow is rebuilt from its own prompt and references, and the confirmation says so.
- **Bulk text edits from an assistant** — Connected agents can rewrite the content of many library items in one batch instead of one call per item, and approval prompts now name how many items are affected and what is changing.

**Improved**

- **A workspace that fits a phone** — The media picker is a full-height sheet with a two-column grid, dialogs use the real viewport height so their buttons stay reachable, page headers are compact and scroll away with the content, and workflow image references are shown whole instead of cropped to a letterbox slice. Desktop layouts are unchanged.
- **A calmer, faster interface** — Fixed the pointer-move flicker in Chrome and Safari, removed backdrop blur from cards, the main layout, the album, and the recycle bin, and made progress bars update without forcing the page to re-lay-out.
- **Clearer documentation** — The README and the docs site were rewritten and audited against current behaviour.

**Fixed**

- **Reuse no longer reports "no longer available"** — Adding a second batch of drafts erased the saved setup of every draft, pending, and failed job already in the project, so results from those jobs could not be reused even though nothing had been deleted. Saved setups now survive bulk changes, and they no longer carry links that expire.
- **Text library actions on desktop** — Copy, tag, edit, and delete buttons on text library rows are visible without hovering.

**Removed**

- **MEGA as a release destination** — MEGA has no OAuth API, so connecting an account meant storing its email and password in full: a secret that cannot be limited to one folder, cannot be revoked without changing the password, and grants whoever holds it the entire account. MEGA connections and their stored passwords are deleted on upgrade, queued MEGA releases are marked failed, and past MEGA releases stay in Release History. Google Drive and OneDrive, which authorize over OAuth, remain.

## 1.19.0 — Smarter assistants & cleaner workflows

*Hide workflow clutter, let assistants work reliably through bigger batches, and move around long lists more easily on every screen size.*

**Added**

- **Hide disabled workflow items** — Use the workflow's three-dot menu or press `H` to hide or reveal disabled items. The menu shows how many are hidden, and your choice is saved with the project so it follows you across reloads and devices. Hidden items keep their real positions when you reorder the workflow.
- **Claude Opus 5** — The Claude provider now offers Opus 5 with a 1-million-token prompt limit and up to 128K output tokens.
- **Assistants can browse and fetch album files** — New MCP tools let the in-app assistant and connected agents page through a project's album, inspect image details, and turn internal media keys into temporary view or download links. Links are issued only for media owned by the signed-in user.
- **Numbered pagination** — Projects, libraries, exports, chats, campaigns, scheduled posts, administration pages, and project tabs now offer direct page-number navigation, first/last jumps, and compact five-page skips.
- **Automatic truncation recovery** — When a model reaches its output limit in the middle of a response or tool call, the assistant can now ask it to continue automatically. Larger bulk jobs also get more room to finish and clearer progress reporting.

**Improved**

- **Phone-friendly lists** — Pagination condenses to fit narrow screens, uses larger touch targets, and wraps cleanly beside page totals. Text library entries now show a useful two-line preview and keep edit actions available on touch devices.
- **Quicker dashboard navigation** — Select the Recent Projects, Libraries, or Campaigns heading to open the corresponding full list.
- **Clearer documentation** — Refreshed the release history and expanded the MCP and model-maintenance guides, including documentation for album browsing and temporary file URLs.

**Fixed**

- **Reliable Gemini batch work** — Gemini 3.5 Flash Lite now preserves every parallel tool-call ID and uses a more suitable thinking level for multi-step work, so campaign batches and repeated calls no longer fail or stop part-way through.
- **Fewer unexpected sign-outs** — Concurrent refreshes from multiple tabs and responses lost during a network interruption no longer end an otherwise valid browser session.
- **Resilient OAuth connections** — MCP and other OAuth clients can recover safely when a rotated refresh-token response is lost, while stale-token reuse is still detected and revoked.
- **Visible mobile chat controls** — The conversation drawer no longer slips underneath the fixed phone header, so search and new-chat buttons remain accessible.
- **Drafts visible after fullscreen work** — Adding workflow items as drafts now closes the expanded workflow after a successful save, taking you straight to the new drafts.

## 1.18.0 — A wave of new models & snappier project tabs

*New text and image models across five providers, project tabs that load on demand and update instantly, and quality-of-life upgrades throughout the workspace.*

**Added**

- **New text models** — Google AI and Vertex AI add Gemini 3.6 Flash and Gemini 3.5 Flash Lite; OpenAI adds GPT-5.6, GPT-5.6 Terra, and GPT-5.6 Luna; Anthropic adds Claude Sonnet 5; and xAI adds Grok 4.5. Gemini 3.6 Flash is now the default Gemini text model.
- **New image models** — RunningHub adds nano banana Pro, Seedream 5.0 Pro, Seedream V5 Pro, and Wan 2.7 Pro. Google AI and Vertex AI add nano banana 2 Lite.
- **Auto aspect ratio** — nano banana 2 on RunningHub gains an "auto" option that lets the model pick the output ratio itself.
- **Optimized or original** — When picking album images in the media picker, choose whether you want the optimized version or the original file.
- **Filter media by ratio** — Narrow album images and videos in the media picker to one or more aspect ratios, with counts for every available ratio.
- **Save to library** — Send a workflow item's text or image straight to a library with one click.
- **Reorder cover images** — Arrange product cover images in the order you want on the sell page.
- **Lossless library transfer** — Export and import text libraries as JSON, so prompts with newlines, colons, or list-like lines survive round-trips byte-for-byte. The simpler plain-text format remains available.

**Improved**

- **Faster project tabs** — The Draft, Queue, Done, and Album tabs load their content only when needed and remember content you've already viewed, making tab changes faster.
- **Instant album updates** — Deleting album items now updates the album, item counts, and pagination immediately.
- **Ready-to-view drafts** — The Draft canvas shows your newest images as soon as the project opens.
- **Safer confirmations** — Confirmation dialogs show progress and prevent double-submission while their action is running.
- **Library editor polish** — Cleaner typography, a refined toolbar, and localized timestamps.

**Fixed**

- Deleting the current image in the album lightbox now shows the next image immediately instead of leaving a stale one on screen.
- Wan 2.7 prompts longer than 2,048 characters are shortened to the supported limit instead of causing the job to fail.
- Drawing and cropping in the image editor now land exactly where you point, and saved edits keep the image's full resolution.
- Assistant message actions and attachment removal buttons are now visible and usable on phones and tablets.

## 1.17.1 — Light mode polish

*A cleanup pass for light mode, plus tidier fullscreen workflow cards and smarter pagination.*

**Improved**

- **Case-insensitive tags** — Library tag filtering now matches tags regardless of case, so `Portrait` and `portrait` behave as one tag.
- **Smarter pagination** — The pagination bar in the Album and Done tabs stays out of the way when everything already fits on one page.

**Fixed**

- **Light mode, everywhere** — A full audit fixed unreadable labels on colored buttons, invisible controls over image overlays, leftover dark-only text and hover states, and an inconsistent login card.
- **Softer shadows** — Toolbars and filter dropdowns no longer cast heavy black shadows in light mode.
- **Centered draft canvas** — The empty draft canvas now sits in the middle of the tab instead of hugging the top.
- **Fullscreen workflow cards** — In the fullscreen workflow view, cards now fill their grid cells cleanly: text scrolls inside its card, and images and videos fill the available space.
- **Library hover border** — Removed the harsh border that flashed when hovering library items in light mode.

## 1.17.0 — Fullscreen workflow view & wake lock

*Give your workflow the whole screen, and keep your screen awake during slideshows.*

**Added**

- **Fullscreen workflow** — A new fullscreen button in the workflow panel header (next to the assistant button) expands the workflow across the entire project view, tucking away the Draft, Queue, Done, and Album tabs. Your workflow items spread out into a grid of equal-sized cards, each scrolling on its own when its content runs long. Click the button again to return to the split view.
- **Wake lock for slideshows** — Your screen will no longer go to sleep while playing an image slideshow in the lightbox.

**Improved**

- **Model availability docs** — Supported text, image, video, and audio models are now listed in separate tables, with a provider summary to make compatible services easier to compare.

**Fixed**

- Posts that should be skipped are now identified correctly during campaign processing.

## 1.16.1 — A more immersive lightbox

*Fullscreen viewing gets out of the way, and the delete prompt plays nicely with it.*

**Added**

- **Immersive fullscreen** — In fullscreen, the image fills the whole screen and the controls fade away after a few seconds of inactivity. Move the mouse or press a key to bring them back.
- **Confirmation shortcuts** — When the image delete prompt is open, press Escape or D again to close it without deleting the image.

**Fixed**

- The delete confirmation dialog now shows correctly while viewing an image in fullscreen.

## 1.16.0 — Image slideshow & a documentation site

*The image lightbox grows into a full viewer with slideshow playback, and the project gets its own documentation site.*

**Added**

- **Image slideshow** — Play through your images hands-free with play/pause controls and a circular countdown. The interval is adjustable and remembered for next time.
- **Slideshow transitions** — Choose how slides change: fade, slide, zoom, blur, or an Android-style ripple. Your choice is saved across sessions.
- **Fullscreen & keyboard shortcuts** — Toggle fullscreen and drive the lightbox from the keyboard (playback, fullscreen, delete, and interval adjustment), with hotkey hints shown on hover.
- **Documentation site** — A new documentation site provides guides to Remix Studio's concepts, integrations, deployment, and operation.

## 1.15.0 — Edit images in place

*Crop and draw on your generated images without leaving the app.*

**Added**

- **Image editor** — A modal for cropping and drawing directly on workflow images, with a reset option to revert your edits.

**Improved**

- **Assistant settings navigation** — Returning from assistant settings now lands you back where you started.
- **Prompt editor** — Cleaner rendered markdown and a simplified, single-pane editing experience.

## 1.14.1 — Faster, smoother workflow building

*Get media into your workflow faster, and keep it stable under rapid edits.*

**Added**

- **Drag-and-drop into workflows** — Drop media files straight into the workflow list.
- **Paste support** — Paste text and media into the workflow with Cmd+V / Ctrl+V.
- **Auto-scroll** — The workflow list scrolls to the newest items automatically.

**Fixed**

- Resolved a memory leak when working with media items in long sessions.
- Fixed an issue where rapid workflow edits could collide and fail to save.

## 1.14.0 — Threads, watermarking & sharper campaigns

*Publish to Threads, protect your exports with watermarks, and work with more flexible libraries.*

**Added**

- **Threads support** — Connect Threads as a campaign channel and publish to it, with clear error messages when something goes wrong.
- **Album export watermarking** — Add watermarks to album exports from a dedicated settings panel.
- **Product cover watermarking** — Apply per-product watermarks to listing covers automatically.
- **Library tag match modes** — Filter libraries and workflows by matching *all* tags (AND) or *any* tag (OR).
- **Switch a workflow item's library** — Change the source library on an item without rebuilding it.
- **Album page size selector** — Control how many album items load at once.

**Improved**

- **Campaign media** now generates in the background with live status, so the UI stays responsive.
- **Shareable album views** — Album filters and sorting live in the URL, so views persist and can be shared.
- **Refreshed Library Preview** modal with a responsive layout.

## 1.13.0 — Live project updates

*Projects update themselves in real time as work completes.*

**Added**

- **Real-time project status** — Project pages update automatically as work progresses, with no manual refresh needed.
- **Social profile refresh** — Re-sync social account profiles and avatars, with automatic recovery when an image fails to load.

**Improved**

- More reliable job starts and reduced unnecessary background refreshing.

## 1.12.1 — Smoother project viewing

*A polish pass on the project viewer and album browsing.*

**Improved**

- **Faster job reuse** — Details for a previous job load only when you choose to reuse it, keeping the project viewer responsive.

**Fixed**

- Album counts and thumbnails update immediately after deleting items.
- Fixed cases where navigating or deleting images in the project lightbox could show the wrong image or lose your position.

## 1.12.0 — Pagination for big projects

*Large projects load quickly thanks to paginated albums and job history.*

**Added**

- **Faster large projects** — Albums and completed jobs are split into pages, with controls for choosing how they are sorted.
- **Clearer confirmations** — Confirmation dialogs show when a slower action is still running.
- **Visible campaign dates** — Campaign pages now show their scheduled date range.

**Fixed**

- Completed jobs are no longer lost when partial project saves happen.
- **For administrators:** Server health checks no longer stall during startup, so containers report their status promptly.

## 1.11.0 — Custom storage domains

*Serve exported assets from your own domain.*

**Added**

- **S3 custom domains** — Self-hosting administrators can serve exported assets through a public S3 endpoint or their own domain.

**Improved**

- Reusing a workflow now also restores the matching provider and model.

## 1.10.3 — More models, better watermarks

*New image models and cleaner watermark rendering.*

**Added**

- **New and updated models** — Added Grok Imagine Pro and updated the Google AI and Vertex AI Gemini model profiles to Gemini 3.5 Flash.
- **Job media in Completed tab** — See the context media behind each finished job.

**Improved**

- Watermarks render more consistently and position more accurately.
- Orphan files—stored project files that are no longer connected to a live project item—now display in a responsive grid, making them easier to review and clean up.

## 1.10.2 — Send to chat & mobile sharing

*Bring content into Remix Studio from your browser and your phone.*

**Added**

- **Reuse a job's exact setup** — Restore a past job's full workflow snapshot and generation settings back into the active project.
- **Send to chat (browser extension)** — New right-click options send an image or text to the Assistant and start a new conversation.
- **Android share target** — The installed app now appears in Android's share sheet. Share text or media to save it to a library or project, or to start a new assistant conversation.

## 1.10.1 — Smarter extension imports

*Imports remember your preferences.*

**Improved**

- The browser extension remembers separate destinations for text vs. image imports.

## 1.10.0 — Browser extension polish

*A more capable, more reliable browser import flow.*

**Added**

- **Smarter image names** — Imported images use the description supplied by the source website when available, falling back to the image URL.
- **Remembered destinations** — Your import destination is saved automatically.
- The browser extension is now attached to each release for easy download.

**Fixed**

- No more infinite loading when opening the import page without extension data.

**Improved**

- Refreshed import page design to match the rest of the workspace.

## 1.9.0 — Sell your exports

*Turn finished exports into products you can sell, plus a more capable assistant.*

**Added**

- **Digital store integration** — Connect Gumroad and manage products to sell your exports, with a publishing history view and a publish-immediately option.
- **Assistant tool approvals** — For each assistant action that writes data, choose whether it should ask every time or run automatically in that conversation.
- **New models** — GPT Image 2, GPT-5.5, and Grok 4.3.
- **Google Drive delivery confirmation** — Review and confirm Google Drive uploads before delivery begins.
- **Focused search** — Search libraries and projects by name without matching their contents.

**Fixed**

- The command palette now closes with Escape.

**Improved**

- **Easier export browsing** — Export tasks are split into pages, and album images use a space-efficient masonry layout.

## 1.8.0 — Command palette

*Find or create core workspace items without leaving the keyboard.*

**Added**

- **Command palette** — Press ⌘K on macOS or Ctrl+K on Windows and Linux to find projects, libraries, and campaigns, or create a new one without leaving the keyboard.

## 1.7.5 — Deeper campaign tooling

*A richer campaign workspace with analytics and batch watermarking.*

**Added**

- **Post detail view** with scheduling, AI generation, and management actions.
- **Campaign analytics** — Post status counts and summaries with URL-synced filtering.
- **Batch post watermarking** with a live preview.
- **Campaign assistant tools** for managing campaigns and posts via the assistant.
- **Universal media picker** for consistent asset selection across projects and campaigns.

**Fixed**

- Media display prefers full-resolution sources over thumbnails.
- Replaced browser confirm dialogs with the in-app confirmation dialog.

## 1.7.4 — Easier media selection

*Find the right assets faster, while inactive campaigns remain safely paused.*

**Added**

- **Search and filter by source** — In the media picker, search your libraries and project albums to find the right source before choosing an item.

**Fixed**

- Posts in inactive campaigns are no longer processed or published.
- Long campaign post links now truncate cleanly.

## 1.7.3 — Memory monitoring

*New diagnostics help self-hosting administrators investigate server memory usage.*

**Added**

- **Server memory diagnostics** — Self-hosting administrators can inspect memory usage through a dedicated status endpoint and server logs. See [Memory Monitoring](/operations/memory-monitoring) for setup and interpretation guidance.

**Improved**

- Refined campaign list layout.

## 1.7.2 — Bulk selection & reliability

*Select long ranges of items more quickly and get clearer results from batch uploads.*

**Added**

- **Shift-click range selection** for project jobs and media picker items.
- **Architecture overview** — A new [architecture diagram](/guide/architecture) gives contributors and administrators an overview of Remix Studio's features and system structure.

**Fixed**

- More reliable batch uploads with per-item error handling.

## 1.7.1 — Theme polish

*Theme changes feel smoother and stay in sync with your device.*

**Added**

- **Smooth theme transitions** with a circular ripple animation.
- Theme-aware thumbnail borders.

**Fixed**

- The UI now reliably follows your OS light/dark preference.

**Improved**

- Enabling or disabling an assistant provider now saves immediately, without a separate Save action.

## 1.7.0 — A media-first home

*A redesigned home and cards put your media front and center, with full campaign localization.*

**Added**

- **Media-focused home** with horizontal media carousels.
- **Redesigned project and library cards** with image backgrounds and quick-action menus.
- **Campaign localization** in English, French, Japanese, Korean, and Chinese (Simplified & Traditional).
- **Project deletion** directly from list and card menus.

**Fixed**

- Portrait image covers now crop from the top instead of the center.
- New installs default to the "System" theme.

**Improved**

- Renamed "Prompt Fragments" to "Items" throughout for clarity.

## 1.6.0 — Batch generation & polish

*Generate library text in batches, track its progress, and manage queue problems more easily.*

**Added**

- **Batch AI text generation** — Generate multiple text library items in one operation and follow progress while the batch runs.
- **Optional model reasoning** — Provider settings can request supported models' reasoning output, while internal reasoning markers are removed from generated campaign posts.
- **Faster library copying** — Copy library content to the clipboard with one click.
- **Clearer queue controls** — The Queue Monitor is easier to scan and now includes an action for clearing queued work.

**Improved**

- Consistent rounded corners across the UI.

## 1.5.3 — Backups & X (Twitter) rebrand

*New maintenance tools protect self-hosted data, while the social integration moves to X's current branding and endpoints.*

**Added**

- **Database backup and restore tools** — Self-hosting administrators can create and restore database backups, with optional automatic cleanup of older backups. See [Backup & Restore](/operations/backup-and-restore) for instructions.

**Improved**

- Migrated Twitter endpoints and branding to X.

::: warning
Versions 1.5.0 and 1.5.1 are known to be broken. Upgrade to version 1.5.2 or later before using campaign features. See the [CHANGELOG](https://github.com/ShinChven/remix-studio/blob/main/CHANGELOG.md) for technical details.
:::

## 1.5.0 — Social campaigns arrive

*The first version of the campaign workspace for planning, scheduling, and publishing social posts.*

**Added**

- **Social campaign management** — Campaign lists, detail pages, history, channel configuration, scheduled posts, and post creation.
- **X/Twitter channel** integration for social posting.
- **Batch post creation, AI generation, and scheduling** flows.
- **Campaign media imports** from libraries and projects.
- **Campaign assistant tools.**

## 1.4.x — Queue monitoring

*Visibility into what the background queue is doing.*

**Added**

- **Queue Monitoring system** with a dedicated UI for tracking projects and providers.
- **Detailed generation options** (resolution, quality, aspect ratio) in the expanded job view.

**Fixed**

- Failed task errors are no longer cut off — click to expand the full message.

## 1.3.0 — Reliable queueing

*Background generation recovers more reliably, and library ordering is consistent for everyone.*

**Added**

- **More reliable generation queues** — Provider concurrency limits are managed centrally, and interrupted jobs can be recovered instead of remaining stuck.
- **Consistent library sorting** — Libraries now use server-managed sorting instead of manual drag-and-drop, so item order stays consistent across sessions.

**Improved**

- Modernized the RunningHub video generator integration.

## 1.2.0 — More providers & bulk library actions

*Generate with Alibaba's Qwen models and organize multiple library items at once.*

**Added**

- **Alibaba Cloud DashScope** — Connect DashScope and use its supported Qwen models in Remix Studio.
- **Batch library actions** — Copy or move multiple library items in one operation.

**Fixed**

- Prevented an error on the assistant page when no providers are configured.

## 1.1.1 — Descriptions everywhere

*Add context to projects and libraries so they are easier to recognize and organize.*

**Added**

- **Project and library descriptions** — Add a description that appears alongside each project's or library's name.

**Improved**

- Cleaner project and library card layouts.

## 1.1.0 — Assistant & album improvements

*Find assistant conversations faster and manage large project albums more precisely.*

**Added**

- **Assistant tools overview** — See which workspace actions the assistant can perform.
- **More precise album selection** — Filter project albums by aspect ratio and limit bulk actions to the current selection.
- **Faster assistant access** — Search assistant conversation history or start a conversation from a specific library.

**Improved**

- Workflows trigger automatically after clearing failed jobs.

## 1.0.0 — Initial release

*The first release of Remix Studio — a self-hosted AI workspace for batch content generation.*

**Added**

- Self-hosted AI assistant workspace for orchestration and batch content generation.
- Project workflows built from reusable text, image, video, and audio libraries.
- Draft generation through combination and shuffle workflows.
- Background generation queue with provider-specific execution.
- Provider credential, model profile, alias, and concurrency management.
- S3-compatible storage and ZIP export workflows.
- Built-in assistant and MCP support for operating libraries, projects, albums, models, and storage.
- Authentication, admin controls, 2FA, passkeys, and user storage limits.
- A UI localized in English, Simplified Chinese, Traditional Chinese, Japanese, Korean, and French.
