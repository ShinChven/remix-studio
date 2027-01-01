# Why It Feels Different

A [postcard project](/guide/first-project) can start with a single lighthouse picture and grow into a collection. You can change the recipe without losing the earlier pictures or paying to generate every combination.

## Combination Engine

Start with two subjects and two styles. Add **Woodcut** to the Styles library. The next time you compose, two subjects × three styles give you six possible drafts. Your original four drafts keep their saved prompts. Running an old draft still uses the style you saw when you reviewed it.

- To see every pairing, leave **Shuffle** off and set **Job Quantity** to six.
- To see three samples, turn **Shuffle** on and enter three. The same pairing can appear twice.
- To try just the woodcuts, tag the new style and [filter the Styles step](/concepts/workflows#filtering-a-library-step) to that tag. Check the preview shows one eligible style. With two subjects and Shuffle off, set quantity to two.

Review **Drafts** before starting work. **Job Quantity** sets how many drafts you add. The rows you start determine how many jobs run.

## Multi-Agent & MCP App Orchestration

Ask the [Assistant to check the postcard workflow](/concepts/assistant#prepare-postcards-for-a-runner) before drafting. An external [MCP client](/integrations/mcp) can use the same tools. Changes appear in the open project, so you can review the drafts in Studio even if you prepared them in chat.

For larger projects, use `/agents` to divide work among specialists. [MCP Apps](/integrations/mcp#interactive-views-mcp-apps) can show a batch's progress or the resulting pictures in the conversation. Check [approval settings](/concepts/assistant#confirmation-and-approval-modes) before allowing changes.

## Campaign Workspace

Use a finished postcard in a [campaign draft](/concepts/campaigns#prepare-two-posts-without-publishing). You can prepare captions and preview attachments before scheduling anything. If you later publish to several channels, Studio records the outcome for each one. Check which posts went live before retrying a failed delivery.

## Batch Execution

You can close the browser after starting a batch. The server manages the [queue](/concepts/queue). For hosted models it respects each provider's concurrency limit. For [Runner jobs](/concepts/queue#remix-runner), keep the machine running so it can take work. [Finish notifications](/concepts/projects#finish-notifications) tell you when the project queue empties.

## Your Hardware as a Provider

[Remix Runner](/integrations/runner) runs open image and video models on your own computer or a Google Colab GPU. You see the jobs in the same project queue as hosted generations. The machine only makes outgoing connections, so it can sit behind a home router while Studio runs elsewhere. Local runs use your own time and power. Colab uses paid compute units, even between jobs.

## Self-Hosted Control

You bring the provider accounts, PostgreSQL database, S3-compatible buckets, OAuth applications, and deployment secrets. Provider keys and connected-service tokens are encrypted in the database. ComfyUI access passwords are stored as typed. Protect [database backups](/operations/backup-and-restore) accordingly.

Self-hosting also means operational responsibility: back up PostgreSQL **and** object storage, preserve the encryption key, publish storage endpoints required by social platforms, and tune provider concurrency for your hardware and vendor limits.

## Combination-Driven Workflow at a Glance

If you have 3 subjects, 4 styles, and 2 reference images, the workflow has **24 possible combinations**. Set Job Quantity to 24 for one pass through the full set, or a smaller number to take the first combinations in order.

With Shuffle enabled, each draft randomly picks one item from every library step. Sampling is with replacement, so it bounds cost but does not promise unique combinations.

The result of either mode is a reviewable draft set. Starting selected drafts moves only those rows into the persistent provider queue.
