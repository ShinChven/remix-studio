# DeviantArt Platform Setup

To use DeviantArt as a social channel in Remix Studio [campaigns](/concepts/campaigns), register a DeviantArt application and configure OAuth 2.0.

## 1. Register an Application

1. Sign in to DeviantArt and open [Register your Application](https://www.deviantart.com/developers/register).
2. Give the application a name and description. DeviantArt shows the name on the authorization screen.
3. Choose the **Confidential** client type: Remix Studio keeps the client secret on the server.
4. Under **OAuth2 Redirect URI Whitelist**, add:
   - `${APP_URL}/api/social/deviantart/callback`
   - Example (Local): `http://localhost:3000/api/social/deviantart/callback`
   - Example (Production): `https://your-studio.com/api/social/deviantart/callback`

   DeviantArt compares the redirect URI exactly, so `APP_URL` must match the scheme, host, and port you registered.
5. Save, then copy the **client_id** and **client_secret**.

## 2. Configure Remix Studio

Add the credentials to your `.env` file:

```ini
# ======== DeviantArt OAuth (For Social Media Campaigns) ========
DEVIANTART_CLIENT_ID=your_client_id_here
DEVIANTART_CLIENT_SECRET=your_client_secret_here
```

Restart the server, open **Campaigns → Channels**, and choose **Connect DeviantArt**.

## Scopes

Remix Studio asks for:

- `basic` and `user` — read your username and avatar.
- `stash` — upload the image to your Sta.sh.
- `publish` — publish the Sta.sh item to your gallery.

Access tokens last one hour. Remix Studio refreshes them before scheduled posts go out; a refresh token lasts three months, after which you reconnect the account.

## How a Post Becomes a Deviation

A deviation holds one image, so DeviantArt takes the post's **first image or GIF** and leaves the rest of its media out. Videos are not sent. A post with no image fails on DeviantArt while its other channels still publish.

The deviation's fields come from the post's text and tags:

| Field | Taken from |
| --- | --- |
| Title | The first line with words in it, without hashtags or links, cut to 50 characters. `Untitled` when there is none. |
| Description | The whole post text. |
| Tags | The post's [tags](/concepts/campaigns#tags), then its hashtags, as letters, digits, and underscores with accents and spaces dropped, up to 30. Tags with no Latin letters or digits are skipped. |

A deviation is marked **AI-generated** when the post's **AI-generated** switch is on, which it is by default. Every deviation is published as **not mature**, into your default gallery. Your DeviantArt account settings decide the rest, such as whether third-party AI use is allowed.

## Troubleshooting

- **Redirect URI error**: The callback URL must be on the application's whitelist exactly as Remix Studio sends it. Check `APP_URL`.
- **"Must accept DA submission policy" or "terms of service"**: DeviantArt has not recorded your acceptance yet. Sign in to DeviantArt in a browser, accept them when the site asks, then send the post again.
- **Posts fail after three months**: The refresh token has expired. Reconnect the account in **Campaigns → Channels**.
- **Rate limited (429)**: DeviantArt limits clients adaptively. Remix Studio retries the post a few times; if it still fails, send it again later.
