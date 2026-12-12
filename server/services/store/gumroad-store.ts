import { IStore, StoreProfile, StoreTokenSet } from './index';
import { randomUUID } from 'crypto';

const GUMROAD_AUTH_URL = 'https://gumroad.com/oauth/authorize';
const GUMROAD_TOKEN_URL = 'https://api.gumroad.com/oauth/token';
const GUMROAD_REVOKE_URL = 'https://api.gumroad.com/oauth/revoke';
const GUMROAD_USER_URL = 'https://api.gumroad.com/v2/user';
const GUMROAD_API_BASE = 'https://api.gumroad.com/v2';

// Gumroad's multipart upload uses 100 MB parts (per their docs).
const GUMROAD_PART_SIZE = 100 * 1024 * 1024;

export interface GumroadCreateProductInput {
  name: string;
  priceCents: number;
  currency?: string;
  description?: string | null;
  tags?: string[];
  taxonomyId?: string | null;
  fileUrl: string;
}

export interface GumroadCreatedProduct {
  id: string;
  name: string;
  price: number;
  short_url?: string | null;
}

/** One product from the seller's Gumroad catalogue, as the picker shows it. */
export interface GumroadProductListing {
  id: string;
  name: string;
  priceCents: number;
  currency: string;
  formattedPrice: string | null;
  published: boolean;
  shortUrl: string | null;
  thumbnailUrl: string | null;
}

/** The files and pages a product update has to carry so nothing already there is lost. */
export interface GumroadProductContent {
  files?: { id: string }[];
  rich_content?: {
    id?: string;
    title?: string | null;
    description?: { type?: string; content?: any[] } | any[] | null;
    layout?: string;
  }[];
  has_same_rich_content_for_all_variants?: boolean;
  variants?: { options?: unknown[] }[];
}

export interface GumroadAttachPayload {
  files: { id: string; url?: string }[];
  rich_content?: { id?: string; title: string | null; description: { type: 'doc'; content: any[] }; layout?: string }[];
}

function fileEmbedNode(fileId: string, uid: string) {
  return { type: 'fileEmbed', attrs: { id: fileId, uid, collapsed: false } };
}

type GumroadPage = NonNullable<GumroadProductContent['rich_content']>[number];

function pageContent(description: GumroadPage['description']): any[] {
  if (Array.isArray(description)) return description;
  return description && Array.isArray(description.content) ? description.content : [];
}

/**
 * Builds the `PUT /v2/products/:id` body that adds one uploaded file to a product.
 *
 * Gumroad treats `files` as the product's whole file list, so every file already
 * there is listed by id (an id-only entry keeps it unchanged). The new file is
 * embedded at the end of the last content page, which is where buyers find it;
 * a product with no pages gets one. When each version of the product has its own
 * pages, Gumroad refuses product-level pages, so the file is only attached.
 */
export function buildAttachFilePayload(
  product: GumroadProductContent,
  fileUrl: string,
  ids: { fileId: string; embedUid: string },
): GumroadAttachPayload {
  const existingFiles = (product.files ?? []).filter((f) => f?.id).map((f) => ({ id: String(f.id) }));
  const payload: GumroadAttachPayload = {
    files: [...existingFiles, { id: ids.fileId, url: fileUrl }],
  };

  const hasVariants = (product.variants ?? []).some((v) => (v?.options ?? []).length > 0);
  if (product.has_same_rich_content_for_all_variants === false && hasVariants) {
    return payload;
  }

  const embed = fileEmbedNode(ids.fileId, ids.embedUid);
  const pages = (product.rich_content ?? []).map((page) => ({
    ...(page.id ? { id: page.id } : {}),
    title: page.title ?? null,
    description: { type: 'doc' as const, content: [...pageContent(page.description)] },
    ...(page.layout ? { layout: page.layout } : {}),
  }));
  if (pages.length === 0) {
    pages.push({ title: 'Page 1', description: { type: 'doc', content: [embed, { type: 'paragraph' }] } });
  } else {
    pages[pages.length - 1].description.content.push(embed);
  }
  payload.rich_content = pages;
  return payload;
}

export interface PresignedPart {
  partNumber: number;
  presignedUrl: string;
}

export interface PresignResult {
  uploadId: string;
  key: string;
  fileUrl: string;
  parts: PresignedPart[];
}

export class GumroadStore implements IStore {
  platformName = 'gumroad';
  private clientId: string;
  private clientSecret: string;
  private redirectUri: string;
  private scope: string;

  constructor() {
    this.clientId = process.env.GUMROAD_CLIENT_ID!;
    this.clientSecret = process.env.GUMROAD_CLIENT_SECRET!;
    this.redirectUri = `${process.env.APP_URL || 'http://localhost:3000'}/api/stores/gumroad/callback`;
    this.scope = process.env.GUMROAD_SCOPE || 'edit_products view_profile view_sales';
  }

  getAuthUrl(state: string): string {
    const params = new URLSearchParams({
      client_id: this.clientId,
      redirect_uri: this.redirectUri,
      scope: this.scope,
      response_type: 'code',
      state,
    });
    return `${GUMROAD_AUTH_URL}?${params.toString()}`;
  }

  async exchangeCode(code: string): Promise<StoreTokenSet> {
    const params = new URLSearchParams({
      client_id: this.clientId,
      client_secret: this.clientSecret,
      redirect_uri: this.redirectUri,
      code,
      grant_type: 'authorization_code',
    });

    const response = await fetch(GUMROAD_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to exchange Gumroad code: ${response.status} ${errorText}`);
    }

    const data = await response.json();
    if (!data.access_token) {
      throw new Error('Gumroad token response missing access_token');
    }

    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      scopes: typeof data.scope === 'string' ? data.scope.split(' ') : undefined,
    };
  }

  async fetchProfile(accessToken: string): Promise<StoreProfile> {
    const response = await fetch(GUMROAD_USER_URL, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to fetch Gumroad profile: ${response.status} ${errorText}`);
    }

    const data = await response.json();
    const user = data?.user ?? {};
    return {
      accountId: String(user.id ?? user.user_id ?? ''),
      profileName: user.name || user.display_name || user.url,
      email: user.email,
      avatarUrl: user.profile_url || user.avatar_url || undefined,
    };
  }

  async revokeToken(accessToken: string): Promise<void> {
    const params = new URLSearchParams({ access_token: accessToken });
    const response = await fetch(`${GUMROAD_REVOKE_URL}?${params.toString()}`, {
      method: 'PUT',
    });
    if (!response.ok && response.status !== 404) {
      const errorText = await response.text();
      throw new Error(`Failed to revoke Gumroad token: ${response.status} ${errorText}`);
    }
  }

  // ─── Product publish flow ────────────────────────────────────────────────

  static get partSize() {
    return GUMROAD_PART_SIZE;
  }

  async presignUpload(accessToken: string, filename: string, fileSize: number): Promise<PresignResult> {
    const body = new URLSearchParams({
      access_token: accessToken,
      filename,
      file_size: String(fileSize),
    });
    const res = await fetch(`${GUMROAD_API_BASE}/files/presign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    if (!res.ok) {
      throw new Error(`Gumroad presign failed: ${res.status} ${await res.text()}`);
    }
    const data = await res.json();
    if (!data.success) {
      throw new Error(`Gumroad presign returned success=false: ${JSON.stringify(data)}`);
    }
    return {
      uploadId: data.upload_id,
      key: data.key,
      fileUrl: data.file_url,
      parts: (data.parts ?? []).map((p: any) => ({ partNumber: p.part_number, presignedUrl: p.presigned_url })),
    };
  }

  async uploadPart(presignedUrl: string, body: Buffer): Promise<string> {
    // IMPORTANT: convert Buffer → Uint8Array. Passing a Buffer directly to undici-based
    // fetch can serialize wrong (empty body, wrong length) — S3 still 200s the upload,
    // returns an ETag for an empty part, and the resulting file ends up zero bytes.
    const bytes = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    const res = await fetch(presignedUrl, {
      method: 'PUT',
      headers: {
        'Content-Length': String(bytes.length),
      },
      body: bytes as any,
    });
    if (!res.ok) {
      throw new Error(`Gumroad part upload failed: ${res.status} ${await res.text()}`);
    }
    const etag = res.headers.get('etag') || res.headers.get('ETag');
    if (!etag) {
      throw new Error('Gumroad part upload returned no ETag');
    }
    return etag;
  }

  async completeUpload(
    accessToken: string,
    uploadId: string,
    key: string,
    parts: { partNumber: number; etag: string }[],
  ): Promise<string> {
    const body = new URLSearchParams();
    body.append('access_token', accessToken);
    body.append('upload_id', uploadId);
    body.append('key', key);
    for (const p of parts) {
      body.append('parts[][part_number]', String(p.partNumber));
      body.append('parts[][etag]', p.etag);
    }
    const res = await fetch(`${GUMROAD_API_BASE}/files/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    if (!res.ok) {
      throw new Error(`Gumroad complete failed: ${res.status} ${await res.text()}`);
    }
    const data = await res.json();
    if (!data.success || !data.file_url) {
      throw new Error(`Gumroad complete returned no file_url: ${JSON.stringify(data)}`);
    }
    return data.file_url as string;
  }

  async abortUpload(accessToken: string, uploadId: string, key: string): Promise<void> {
    const body = new URLSearchParams({ access_token: accessToken, upload_id: uploadId, key });
    // Loop while status === 'accepted' (per docs).
    for (let attempt = 0; attempt < 5; attempt++) {
      const res = await fetch(`${GUMROAD_API_BASE}/files/abort`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      });
      if (!res.ok) {
        // Best-effort cancel — log via throw so caller can swallow it.
        throw new Error(`Gumroad abort failed: ${res.status} ${await res.text()}`);
      }
      const data = await res.json();
      if (data.status === 'already_gone') return;
      // Wait briefly before retrying
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  async createProduct(accessToken: string, input: GumroadCreateProductInput): Promise<GumroadCreatedProduct & { files?: any[] }> {
    const fileId = `cli-upload-${randomUUID()}`;
    const embedUid = randomUUID();

    const payload: any = {
      access_token: accessToken,
      native_type: 'digital',
      name: input.name,
      price: input.priceCents,
      price_currency_type: input.currency ?? 'usd',
      files: [
        {
          id: fileId,
          url: input.fileUrl,
        },
      ],
      rich_content: [
        {
          title: 'Page 1',
          description: {
            type: 'doc',
            content: [
              {
                type: 'fileEmbed',
                attrs: {
                  id: fileId,
                  uid: embedUid,
                  collapsed: false,
                },
              },
              {
                type: 'paragraph',
              },
            ],
          },
        },
      ],
    };

    if (input.description) payload.description = input.description;
    if (input.taxonomyId) payload.taxonomy_id = input.taxonomyId;
    if (input.tags?.length) payload.tags = input.tags;

    const res = await fetch(`${GUMROAD_API_BASE}/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      throw new Error(`Gumroad create product failed: ${res.status} ${await res.text()}`);
    }
    const data = await res.json();
    if (!data.success || !data.product?.id) {
      throw new Error(`Gumroad create product returned no id: ${JSON.stringify(data)}`);
    }
    return data.product;
  }

  async getProduct(accessToken: string, productId: string): Promise<any> {
    const params = new URLSearchParams({ access_token: accessToken });
    const res = await fetch(`${GUMROAD_API_BASE}/products/${encodeURIComponent(productId)}?${params.toString()}`, {
      method: 'GET',
    });
    if (!res.ok) {
      throw new Error(`Gumroad get product failed: ${res.status} ${await res.text()}`);
    }
    const data = await res.json();
    return data?.product;
  }

  /**
   * One page of the seller's catalogue, newest first. Gumroad returns ten
   * products a page; pass the returned `nextPageKey` to get the next one.
   */
  async listProductsPage(
    accessToken: string,
    pageKey?: string,
  ): Promise<{ products: GumroadProductListing[]; nextPageKey: string | null }> {
    const params = new URLSearchParams({ access_token: accessToken });
    if (pageKey) params.set('page_key', pageKey);
    const res = await fetch(`${GUMROAD_API_BASE}/products?${params.toString()}`, { method: 'GET' });
    if (!res.ok) {
      throw new Error(`Gumroad list products failed: ${res.status} ${await res.text()}`);
    }
    const data = await res.json();
    if (!data?.success) {
      throw new Error(`Gumroad list products returned success=false: ${JSON.stringify(data)}`);
    }
    const products: GumroadProductListing[] = [];
    for (const p of Array.isArray(data.products) ? data.products : []) {
      if (!p?.id || p.deleted) continue;
      products.push({
        id: String(p.id),
        name: String(p.name ?? ''),
        priceCents: Number(p.price ?? 0),
        currency: String(p.currency ?? 'usd'),
        formattedPrice: p.formatted_price ?? null,
        published: !!p.published,
        shortUrl: p.short_url ?? null,
        thumbnailUrl: p.thumbnail_url ?? null,
      });
    }
    const nextPageKey = typeof data.next_page_key === 'string' && data.next_page_key ? data.next_page_key : null;
    return { products, nextPageKey };
  }

  /**
   * Adds an uploaded file to an existing product, keeping its other files and
   * pages. Returns the product as Gumroad reports it after the update.
   */
  async attachFileToProduct(accessToken: string, productId: string, fileUrl: string): Promise<any> {
    const current = await this.getProduct(accessToken, productId);
    if (!current?.id) {
      throw new Error(`Gumroad product ${productId} was not found on this store.`);
    }
    const payload = buildAttachFilePayload(current, fileUrl, {
      fileId: `cli-upload-${randomUUID()}`,
      embedUid: randomUUID(),
    });

    const res = await fetch(`${GUMROAD_API_BASE}/products/${encodeURIComponent(productId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ access_token: accessToken, ...payload }),
    });
    if (!res.ok) {
      throw new Error(`Gumroad update product failed: ${res.status} ${await res.text()}`);
    }
    const data = await res.json();
    if (!data?.success) {
      throw new Error(`Gumroad update product failed: ${data?.message || JSON.stringify(data)}`);
    }

    // Confirm the product now holds one more file than before.
    const expected = payload.files.length;
    let updated = data.product;
    if (!Array.isArray(updated?.files)) {
      updated = await this.getProduct(accessToken, productId);
    }
    const fileCount = Array.isArray(updated?.files) ? updated.files.length : 0;
    if (fileCount < expected) {
      throw new Error(
        `Gumroad accepted the update to ${productId} but the zip file did not attach ` +
        `(${fileCount} of ${expected} files present).`,
      );
    }
    return updated;
  }

  async addCover(accessToken: string, productId: string, coverUrl: string): Promise<void> {
    const body = new URLSearchParams({
      access_token: accessToken,
      url: coverUrl,
    });
    const res = await fetch(`${GUMROAD_API_BASE}/products/${encodeURIComponent(productId)}/covers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    if (!res.ok) {
      throw new Error(`Gumroad add cover failed: ${res.status} ${await res.text()}`);
    }
  }

  async enableProduct(accessToken: string, productId: string): Promise<{ short_url?: string | null }> {
    const body = new URLSearchParams({ access_token: accessToken });
    const res = await fetch(`${GUMROAD_API_BASE}/products/${encodeURIComponent(productId)}/enable`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    if (!res.ok) {
      throw new Error(`Gumroad enable product failed: ${res.status} ${await res.text()}`);
    }
    const data = await res.json();
    return { short_url: data?.product?.short_url ?? null };
  }
}
