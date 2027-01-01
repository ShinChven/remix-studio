# Campaigns

Campaigns organize social posts, target channels, media preparation, schedules, and per-channel publishing results. They are separate from generation projects: project/library media can be reused in posts, but a campaign has its own records and lifecycle.

## Prepare two posts without publishing

1. Create a campaign and check its target accounts in **Channels**. Keep the posts unscheduled. Check the [channel requirements](#connected-channels) before choosing media.
2. Check [watermark settings](#watermark-settings) before creating drafts. Open **Batch Actions → Create Batch**. Pick two album images, review their order and submit the batch. Wait for two draft posts. For a single carousel, add both images to **one** post in the editor instead.
3. For each draft check media readiness, caption, tags and the AI-generated label. Reorder media so the most important item comes first. If generating captions in bulk, save any text you need first. The operation replaces it. Including images sends them to the selected model and may cost money.
4. Stop here to review the drafts privately. For publication, verify the target accounts again, activate the campaign, choose a future time per post and check **Scheduled Posts**. Unschedule to return a scheduled post to draft before it runs.
5. After publication open **Post Detail** and check the remote link and error for each channel. If one succeeded and another failed, check pending retries and reconnect an expired channel before deciding what to do. **Send Now** can publish another copy to a channel that already succeeded.

## Campaign Lifecycle

A campaign stores a name, description, status, posts, and a set of connected social accounts.

- **Active** campaigns can schedule and publish posts.
- Pausing/archiving a campaign prevents the scheduler from publishing its posts until the campaign becomes active again.
- Deleting a campaign removes its posts, media records, and execution history, including campaign-owned uploaded objects.

Assigning a channel targets that social account for posts in the campaign. Disconnecting the account removes its stored tokens and stops campaigns from targeting it; it does not delete posts already published on the social platform.

From 2.11.0, to keep the assistant and MCP clients away from a campaign and its posts, turn on **Hide from AI agents** in its settings. See [Hiding Libraries, Projects and Campaigns](/concepts/assistant#hiding-libraries-projects-and-campaigns).

## Posts

A post contains optional text, ordered media, optional tags, a status, an optional schedule, and one execution record per target social account.

The editor:

- Requires at least text or media.
- Accepts image and video uploads, and media picked from libraries and project albums — including the image and video results of ComfyUI and Civitai projects.
- Lets you remove and drag to reorder media.
- Puts no limit on the number of media items. Each channel publishes as many as its platform takes in one post, in post order, and leaves the rest out.
- Takes up to 30 **tags**, added in a field under the media (several at once, separated by commas or `#`) and removed with each chip's ×. They are sent to the channels with a tag field (see [Tags](#tags)), and the post page lists them.
- Has an **AI-generated** switch, on by default, that discloses the post as AI-generated where the channel has a label for it (see [AI-Generated Label](#ai-generated-label)).
- Saves without a time as a draft.
- Rejects a scheduled time less than about five minutes in the future in the UI.

Post media moves through `pending`, `processing`, `ready`, or `failed`. Images are processed into platform-ready assets; current video/GIF processing preserves the uploaded source while marking it ready. A post cannot be scheduled or published while attached media is unready.

## Post and Execution States

Post status summarizes the whole post:

| Status | Meaning |
| :--- | :--- |
| `draft` | Editable and not scheduled |
| `scheduled` | Waiting for its due time |
| `queued` | Being sent, or waiting for a channel's next retry |
| `completed` | At least one channel execution posted successfully and all executions settled |
| `failed` | Publishing could not produce a successful result |

Each target channel has a separate execution with `pending`, `publishing`, `posted`, or `failed` status, attempt count, retry time, error, and remote URL/ID. The post detail screen shows these per-channel results.

## Scheduling and Send Now

When a scheduled post becomes due, the scheduler:

1. Verifies the campaign is active.
2. Verifies it has at least one active connected account.
3. Verifies all media is ready.
4. Creates or resets one execution per target account.
5. Queues executions for publishing.

Executions use retry/backoff metadata for transient failures and rate limits. Authentication failures trigger one reactive token refresh when the platform supports it. Final post status is calculated only after all executions settle.

If a platform does not confirm whether a post went live, for example because the connection dropped, that channel is marked `failed` and is not retried. Check the account before sending the post again. The same applies to a send cut off by a server restart, which is marked `failed` after an hour.

**Send Now** uses the same target-account fan-out without waiting for the schedule. While a post is still being sent or has a retry waiting, another **Send Now** is refused. Sending a completed post again creates another publishing attempt and may create another live social post.

## Batch Actions

The campaign Batch Actions view supports searchable, paginated post selection and:

- Batch schedule with a time assigned to each post.
- Batch unschedule, which returns scheduled posts to draft.
- Batch Send Now for an active campaign.
- Batch AI text generation.
- Batch set text, which writes one identical text to every selected post.
- Creating one new draft post per selected/uploaded media item.

Batch operations report skipped items individually—for example, already completed posts, invalid dates, or media that is still processing.

### Batch Media Post Creation

The media batch screen queues uploads or owned media from libraries/albums and creates **one post per media item**. Local files are encoded and sent once; the server processes the batch asynchronously while the browser polls progress.

Optional per-user watermark settings are applied to image media during processing. Thumbnail previews show the queued source and the resulting draft posts remain editable.

An external MCP client can do the same with `create_posts_from_files`: it uploads the files, then creates one draft post per image or video, with the watermark applied as on this screen. See [file uploads](/integrations/mcp#file-uploads).

Posts made this way start without tags; add them in the editor, or with MCP's `update_post`.

An agent working from an album uses `create_posts_from_album_items` instead. It runs on the same queue as this screen, but each post can hold several images or videos, and the watermark can be the saved one, none, or one given for that call. See [album to campaign](/integrations/mcp#album-to-campaign).

### Batch AI Text Generation

Select posts, then choose an assistant-capable provider/model and a reusable prompt from a text library or enter instructions directly. The task can optionally include each post's images as model context.

The server processes the selected post IDs asynchronously and reports per-post success/failure. Generated text replaces the targeted post's text. It does not automatically schedule or send the post.

### Batch Set Text

When every selected post should carry the same caption, **Set Text** writes it directly—no model, no queue. Enter the text, apply it, and the posts are updated in one request; any text those posts already had is replaced.

## Connected Channels

The current channel adapters are:

- **X (Twitter)** — OAuth 2.0, media upload, and post creation. See [X Setup](/integrations/x-platform).
- **Threads (Meta)** — long-lived token flow, public media fetching, and container publishing. See [Threads Setup](/integrations/threads-platform).
- **Instagram** — Instagram Login for professional accounts, public media fetching, and container publishing. See [Instagram Setup](/integrations/instagram-platform).
- **DeviantArt** — OAuth 2.0 with PKCE, Sta.sh upload, and publishing to the gallery. See [DeviantArt Setup](/integrations/deviantart-platform).

How many media items each channel takes from a post:

| Channel | Takes |
| --- | --- |
| X | Up to 20 images. A post that starts with a video or GIF goes out as that one item, since X allows a single video or GIF per post. |
| Threads | Up to 20 images and videos, as a carousel. |
| Instagram | Up to 20 images and videos, as a carousel; one video on its own goes out as a reel. Instagram has no text-only posts, so a post with no media fails there. |
| DeviantArt | The first image or GIF, as one deviation. Videos are left out, and a post with no image fails on DeviantArt. |

### AI-Generated Label

A post's **AI-generated** setting is sent as each platform's own disclosure:

| Channel | Field | When |
| --- | --- | --- |
| X | `made_with_ai` | The post carries media; X's label covers AI-generated media. |
| Threads | `is_made_with_ai` | Any post. Threads shows its AI info label; turning the setting off does not stop Threads labeling content it detects itself. |
| Instagram | `is_ai_generated` | When the setting is on, on the post (a carousel's label goes on the carousel, not its items). |
| DeviantArt | `is_ai_generated` | Every deviation, set to the post's value. |

New posts start with the setting on, including posts made from files, by import, and through MCP. MCP's `create_post` and `update_post` take it as `aiGenerated`.

### Tags

A post keeps up to 30 **tags**, each up to 50 characters, typed without `#`. They go to the platforms that have a tag field, and the post text is sent unchanged everywhere:

| Channel | Tags go out as |
| --- | --- |
| DeviantArt | The deviation's tags, ahead of the hashtags in the text, up to 30 in all. |
| Threads | The post's topic (`topic_tag`): the first tag only, since a Threads post has one topic. Periods and ampersands are dropped. A post without tags gets the topic Threads takes from its first hashtag. |
| X | Not sent: X has no tag field. Write hashtags in the text. |
| Instagram | Not sent: Instagram has no tag field. Write hashtags in the caption. |

MCP's `create_post` and `update_post` take them as `tags`, which replaces the post's tags; `[]` clears them.

Access and refresh tokens are encrypted at rest. The scheduler proactively refreshes eligible tokens before expiry, and the publisher can retry after an authentication failure.

Platform rules still apply. For example, character limits, media combinations, account access tier, and rate limits can cause one channel execution to fail while another succeeds.

## Public Media URLs

Threads and other server-fetch platforms require an internet-reachable, time-limited URL. Remix Studio signs objects from the main storage bucket.

::: warning
`S3_PUBLIC_ENDPOINT` must resolve publicly to the same stored objects. An internal endpoint such as `http://minio:9000` is valid for the Remix Studio container but cannot be fetched by a social platform.
:::

X uploads media bytes through its API and therefore has different delivery mechanics, but its size/format rules still apply.

## Watermark Settings

Campaign media watermarks are per-user settings shared with the image-export watermark screen. They include text, position, padding, font size, opacity, and color.

Watermarking creates a processed post asset; it does not overwrite the original library/album source. Video watermarking is not part of the current image watermark utility.

## Tracking Activity

- **Scheduled Posts** lists and searches upcoming posts across campaigns.
- **Campaign History** shows completed/failed posts and channel errors.
- **Post Detail** shows media, schedule controls, generated text actions, and every channel execution. **Copy ID for AI** in its header, on each post row and in the media viewer copies `campaign:<campaignId>/post:<postId>` for the [assistant](/concepts/assistant) or an MCP client to act on.
- Campaign cards summarize total, completed, and scheduled ranges.

These pages, the campaigns list and the campaign page refresh on their own when posts change elsewhere: when the scheduler publishes them, when their media finishes processing, and when another tab, the assistant or an MCP client edits them.

## Related

- [Projects & Albums](/concepts/projects) — sources for reusable generated media.
- [Libraries & Prompts](/concepts/libraries) — media and AI instruction reuse.
- [MCP Support](/integrations/mcp) — create/update campaigns and posts programmatically.
