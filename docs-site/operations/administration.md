# Manage accounts and storage

Sign in as an administrator. Use **Cmd/Ctrl+K** and search for **@Users**, **@Invites** or **@Orphaned export archives**. A regular account can inspect its own storage and projects. It cannot manage other accounts or scan their export archives.

## Give someone access

1. In **Invites**, create a code. Give it a recognizable note, set a use limit and choose an expiry where appropriate. For a single person, use one redemption. The code or copied registration link can be used by whoever receives it. Share it privately.
2. Check use count and expiry if registration fails. Removing an invite stops future use. Manage already registered accounts in **Users**.
3. Alternatively create an account in **Users**. Check the status before handing it over. The create dialog starts at **Disabled**. Choose **Active** when the person should be able to sign in.
4. Find the account by email and check role, status and storage tier. A disabled account cannot sign in. Password resets affect access to the account. Verify the intended email before resetting and use a private channel for any temporary password. See [account and sign-in behavior](/guide/account-and-security).

## Resolve a storage warning

Check **Account → Storage** for the largest category. The [tier and estimate table](/concepts/storage#storage-analysis-and-limits) explains why a job may be refused before a file exists. Admins can change the storage tier in Users. Changing a limit does not remove existing objects.

| Goal | Action and affected data | Can I undo it? |
| --- | --- | --- |
| Hide a finished project | Archive it in Projects | Yes. This frees no space |
| Remove a result for now | Delete the album item to [Trash](/concepts/trash) | Restore before permanent deletion. Storage still counts |
| Keep only smaller images | [Remove originals](/concepts/albums#remove-originals) | No. Verify a full-size copy first |
| Remove unused project files | Review [Project Assets → Unused](/concepts/projects#project-assets) | No. The server checks references again |
| Remove a completed ZIP | Delete that task in [Exports](/concepts/exports#the-exports-page) | No. Source results remain |
| Clean up abandoned uploads | Review orphaned archives below | No. This can span accounts |

## Orphaned export archives

The admin view compares the export bucket with task records. Start by filtering to **one account**. Without an account filter the scan can cover everyone. Review the owner, category, age and size before selecting individual entries.

- Unreferenced export ZIPs and finished or abandoned import bundles have a ten-minute grace period.
- An unfinished export upload is eligible when its task is no longer active. An unfinished import upload has a separate one-day grace period because the task may not exist yet.
- Expired watermarked storefront covers can appear 70 minutes after creation, allowing ten minutes after their one-hour link expires.

::: danger Permanent cleanup
Confirm only the entries you recognize. The server checks again and skips entries no longer eligible. It deletes files or aborts the selected unfinished uploads directly. The recycle bin cannot restore them.
:::

Review the removed count and bytes, then refresh the account filter. If space is still in use, check completed archives, staging and trash separately. A visible export with a task record belongs on the Exports page.

## Runner limits

From 2.11.0, admins can open **Connected apps → Runners → Server settings for runners**. Changes apply to all users. Online machines receive timing changes on their next heartbeat.

| Setting | Default | Accepted range and effect |
| --- | --- | --- |
| Heartbeat | 20 seconds | 5–60 seconds between check-ins |
| Lost-runner limit | 90 seconds | 30–600 seconds and at least three heartbeats before reassignment |
| Claim wait | 25 seconds | 5–50 seconds for a pending request for work |
| Runners per user | 10 | 1–1,000 registered machines |
| Waiting jobs per user | 1,000 | 1–100,000 waiting jobs |
| Oldest accepted runner | 0.1.0 | Older clients must update |

The **Lost-runner limit** applies after a worker has claimed a job and stopped checking in. **Waiting jobs per user** limits queued Runner tasks per account. If someone hits that limit, let tasks finish and check for [missing model versions or LoRAs](/concepts/queue#remix-runner) before increasing it.

The personal [Give up after](/integrations/runner-jobs#give-up-after) setting controls waiting for compatible hardware. Changing server heartbeat timing will not make an unsupported model available.
