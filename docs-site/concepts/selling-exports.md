# Selling Exports

A completed [export archive](/concepts/exports) can be attached to a digital product and published to a connected store. Storefront publishing runs through the same persistent delivery worker used by drive releases, with additional product and cover phases.

## Supported Store

The current store adapter is **Gumroad**. Configure `GUMROAD_CLIENT_ID`, `GUMROAD_CLIENT_SECRET`, and optionally `GUMROAD_SCOPE`, then connect it on the **Releases** page (`/exports/releases`, linked from the Exports header).

The OAuth redirect is:

```text
${APP_URL}/api/stores/gumroad/callback
```

The connected profile and encrypted access token are stored per user. Disconnecting attempts to revoke the remote token and removes the local connection; it does not delete products already created on Gumroad.

## Prerequisites

To open the sell flow:

- The export must belong to the signed-in user.
- Its status must be `completed`.
- The export-bucket object must still exist.
- At least one active store connection must be available.

Deleting the export before publishing finishes can make the delivery task fail because the ZIP is its source file.

## New or Existing Product

The sell screen offers two destinations once a store is chosen:

- **New product** — creates a Gumroad product from the fields below.
- **Existing product** — adds the export to a product already in the store's Gumroad catalogue. The picker lists every product in that store (searchable once there are more than six) with its price and whether it is published. Only the file changes: the product's title, price, description, covers and published state stay as they are on Gumroad, so the product fields, covers and watermark controls are hidden in this mode.

## Product Fields

| Field | Behavior |
| :--- | :--- |
| Store | Connected Gumroad account |
| Title | Required; prefilled from the ZIP/project name and limited to 200 characters in the UI |
| Price | Non-negative amount converted to integer cents; the current screen uses USD |
| Description | Optional product copy |
| Tags | Comma-separated in the UI; the server keeps at most 30 non-empty tags |
| Taxonomy ID | Optional Gumroad taxonomy/category identifier |
| Covers | Up to eight owned image album items, in drag-reorderable order |
| Publish immediately | Enable the listing on Gumroad once the archive and covers are uploaded; when off, the file and covers still upload and the Gumroad product stays unpublished |

Creating the product stores a snapshot of the export, metadata, cover choices, watermark settings, and the `publish` flag, then queues a Gumroad delivery task.

## Cover Selection

Covers can come from owned album images. For each cover choose:

- **Raw** — original image object.
- **Optimized** — optimized/thumbnail source when available, with fallback to the original.

Cover order in Remix Studio becomes the order sent to Gumroad. Unsupported or missing album items are skipped by validation/processing rather than granting access to an arbitrary storage key.

## Cover Watermarking

The sell screen uses the per-user image watermark controls: text, position, padding, font size, opacity, and color. The chosen configuration is copied into each cover-selection record when the product is created.

During delivery, enabled covers are processed into temporary JPEG objects in the export bucket and those processed bytes are uploaded as listing covers. Source album images are not overwritten.

## Publishing Pipeline

The delivery worker:

1. Verifies the completed export and store/product ownership.
2. Presigns a Gumroad multipart upload.
3. Streams the ZIP from the export bucket in 100 MB upload parts while recording byte progress.
4. Completes and verifies the remote upload.
5. Creates the Gumroad product with title, price, description, tags, taxonomy, and uploaded file.
6. Processes and uploads covers in order.
7. Enables the product on Gumroad when **Publish immediately** was requested (skipped when off, leaving the uploaded product unpublished on Gumroad).
8. Stores the remote product ID, file URL, short URL, and final status (`published` when enabled, or `draft` when uploaded unpublished).

Product status moves through `draft`, `publishing`, `published`, or `failed`. Delivery phase/progress is also displayed on the Exports page.

### Adding to an Existing Product

Steps 1–4 are the same. Instead of creating a product, the worker then:

1. Reads the Gumroad product's current files and content pages.
2. Updates the product with every existing file kept (Gumroad treats the file list as a full replacement, so each one is sent by id) plus the new archive, and embeds the new archive at the end of the last content page. A product with no content pages gets one.
3. Re-reads the file count to confirm the archive attached, then records the product's short URL and its published state (`published` or `draft`).

Each attempt adds the archive again, so retrying a release that already succeeded leaves two copies on the product. When a product gives each of its versions its own content pages, Gumroad does not accept product-level pages: the archive is attached to the product's files but not embedded, so place it in each version's content on Gumroad.

## Failures and Release History

If a transfer stops after creating a product, inspect **Exports → Release History** and the store before creating another listing. Check the store account, product ID, attached file and publication state. A new unpublished product can already contain the download. If it exists and needs only the archive, choose **Existing product** and verify the target before submitting. A cover watermark protects the preview only. Check the ZIP separately.

Failures store both the product error and delivery-task error. Correct the store credentials, export availability, metadata, or remote Gumroad issue before trying again.

**Exports → History** (`/exports/history`) records successful and failed attempts — to storefronts and to drives alike — with the platform, title, remote ID/URL, and error at the time of upload. Disconnecting a destination or later deleting a local product does not erase the historical event automatically.

::: warning
Publishing is an external side effect. Deleting a Remix Studio record does not unpublish or refund a Gumroad product. Manage existing listings, customers, and refunds in Gumroad.
:::

## Related

- [Exports & Delivery](/concepts/exports) — source archives and worker behavior.
- [Configuration Reference](/guide/configuration) — Gumroad OAuth variables.
- [Storage](/concepts/storage) — source archive and temporary cover objects.
