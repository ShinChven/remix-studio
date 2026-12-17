# Instagram Platform Setup

To use Instagram as a social channel in Remix Studio [campaigns](/concepts/campaigns), create a **Meta app with the Instagram use case** and set up **Instagram Login** (the Instagram API with Instagram Login). No Facebook Page is needed.

::: warning Professional accounts only
Instagram publishes through its API only for **professional accounts** (business or creator). Switch a personal account to a professional one in the Instagram app before connecting it.
:::

## 1. Create a Meta App with the Instagram Use Case

1. Go to the [Meta for Developers](https://developers.facebook.com/) dashboard and sign in.
2. Click **Create App**, and choose the use case for managing messaging and content on Instagram. The app type must be **Business**.
3. Open the use case's **API setup with Instagram login**.

## 2. Configure Instagram Login

1. In **Set up Instagram business login**, open the business login settings and add the **OAuth redirect URI**:
   - `${APP_URL}/api/social/instagram/callback`
   - Example (Local): `http://localhost:3000/api/social/instagram/callback`
   - Example (Production): `https://your-studio.com/api/social/instagram/callback`

   Meta compares the redirect URI exactly, so `APP_URL` must match the scheme, host, and port you registered.
2. Fill in the two callback fields with the endpoints Remix Studio ships:
   - **Deauthorize callback URL**: `${APP_URL}/api/social/instagram/deauthorize`
   - **Data deletion request URL**: `${APP_URL}/api/social/instagram/data-deletion`

   Meta `POST`s a `signed_request` to each. Remix Studio checks its signature with `INSTAGRAM_APP_SECRET`, reads the `user_id`, and deletes that Instagram account and its stored tokens. The data-deletion endpoint also returns the `{ url, confirmation_code }` JSON Meta requires. Both are called server to server, so they must be reachable on your public `APP_URL`.
3. While the app is in development mode, add the Instagram account you will connect as an **Instagram tester** under **App roles**, and accept the invite in that Instagram account's settings.

## 3. Permissions

Remix Studio asks for:

- `instagram_business_basic` — the account's id, username, name and picture. **Required.**
- `instagram_business_content_publish` — create and publish posts. **Required.**

## 4. Configure Remix Studio

Copy the **Instagram app ID** and **Instagram app secret** from the use case's API setup page. They are not the Meta app's own App ID and secret.

```ini
# ======== Instagram (Instagram API with Instagram Login) ========
INSTAGRAM_APP_ID=your_instagram_app_id_here
INSTAGRAM_APP_SECRET=your_instagram_app_secret_here

# APP_URL must match the base of the registered redirect URI
APP_URL=http://localhost:3000
```

Restart the server, open **Campaigns → Channels**, and choose **Connect Instagram**.

## How Tokens Work

- On connect, Remix Studio exchanges the authorization code for a one-hour token and swaps it straight away for a **long-lived token** (60 days).
- The scheduler refreshes the long-lived token before it expires. Meta refreshes a token only once it is at least a day old, and a token left unrefreshed for 60 days cannot be refreshed: reconnect the channel then.

## What Gets Published

- **Media is required.** Instagram has no text-only posts: a post with no image or video fails on Instagram, and the post editor says so.
- **One image** is a feed post; **one video** goes out as a reel shown in the feed; **two or more items** become a carousel of up to 20 images and videos. A post with more publishes its first 20.
- **Caption**: the post text, up to 2,200 characters and 30 hashtags. A longer caption fails rather than being cut; the post editor flags it.
- **Tags**: Instagram has no tag field, so the post's [tags](/concepts/campaigns#tags) are not sent. Write hashtags in the post text instead.
- **AI label**: with the post's AI-generated setting on, the post is sent with `is_ai_generated`. See [AI-Generated Label](/concepts/campaigns#ai-generated-label).

### Images

Instagram takes JPEGs from 4:5 portrait to 1.91:1 landscape, up to 1440 px wide, and crops every carousel image to the first one's shape. For each send, Remix Studio makes a copy of each image that fits:

- An image outside that range gets **black bars** to bring it into the nearest allowed shape, rather than being cropped, so nothing at its edges, a watermark included, is lost. A 2:3 portrait goes out as 4:5 with bars at the sides.
- In a carousel, every image is fitted to the **first image's shape** the same way, so Instagram has nothing left to crop.
- Each copy is scaled to 1440 px wide, converted to sRGB, and kept next to the post's media until the send finishes; then it is removed. The post's own images are not changed.

Videos are sent as they are. A reel must meet Instagram's video rules (MP4 or MOV, H.264 or HEVC, 3 seconds to 15 minutes, up to 300 MB); one that does not fails on Instagram with Meta's error.

### Public Media URLs

Like Threads, Instagram fetches each file itself from a **public URL**. Remix Studio supplies time-limited presigned URLs from your configured [S3-compatible storage](/concepts/storage), so its public endpoint (`S3_PUBLIC_ENDPOINT` or custom domain) must be reachable from the internet.

## Limits

Meta limits each account to a set number of API-published posts in a rolling 24 hours (a carousel counts as one), and to 400 media containers a day. A post over the limit fails with Meta's error, and the publisher retries it like any other failure.
