import { Hono } from 'hono';
import { PrismaClient } from '@prisma/client';
import { authMiddleware, JwtPayload } from '../auth/auth';
import { DeliveryManager } from '../queue/delivery-manager';
import { GumroadStore } from '../services/store/gumroad-store';
import { decrypt } from '../utils/crypto';
import {
  normalizePostWatermarkPayload,
  postWatermarkSettingSchema,
  type PostWatermarkConfig,
} from '../utils/watermark';

interface CreateProductBody {
  storeId: string;
  exportTaskId: string;
  /** Set to add the export to this existing Gumroad product instead of creating one. */
  gumroadProductId?: string | null;
  title: string;
  priceCents: number;
  currency?: string;
  description?: string | null;
  taxonomyId?: string | null;
  tags?: string[];
  coverItems?: { albumItemId: string; useRaw?: boolean }[];
  coverWatermarkSettings?: PostWatermarkConfig | null;
  publishImmediately?: boolean;
}

function sanitizeBody(body: any): CreateProductBody {
  if (!body || typeof body !== 'object') throw new Error('Invalid body');
  const storeId = String(body.storeId || '');
  const exportTaskId = String(body.exportTaskId || '');
  const gumroadProductId = body.gumroadProductId ? String(body.gumroadProductId).trim() : '';
  if (!storeId) throw new Error('storeId is required');
  if (!exportTaskId) throw new Error('exportTaskId is required');
  // An existing product keeps its own title, price and covers.
  if (gumroadProductId) return { storeId, exportTaskId, gumroadProductId, title: '', priceCents: 0 };

  const title = String(body.title || '').trim();
  const priceCents = Number(body.priceCents);
  if (!title) throw new Error('title is required');
  if (!Number.isFinite(priceCents) || priceCents < 0) throw new Error('priceCents must be a non-negative number');

  const tags = Array.isArray(body.tags)
    ? body.tags.map((t: any) => String(t).trim()).filter((t: string) => t.length > 0).slice(0, 30)
    : [];
  const coverItems = Array.isArray(body.coverItems)
    ? body.coverItems
        .map((c: any) => ({ albumItemId: String(c?.albumItemId || ''), useRaw: !!c?.useRaw }))
        .filter((c: any) => !!c.albumItemId)
        .slice(0, 8)
    : [];
  const coverWatermarkSettings = body.coverWatermarkSettings && typeof body.coverWatermarkSettings === 'object'
    ? normalizePostWatermarkPayload(postWatermarkSettingSchema.parse(body.coverWatermarkSettings))
    : null;

  return {
    storeId,
    exportTaskId,
    title,
    priceCents: Math.round(priceCents),
    currency: body.currency ? String(body.currency).toLowerCase() : 'usd',
    description: body.description ? String(body.description) : null,
    taxonomyId: body.taxonomyId ? String(body.taxonomyId) : null,
    tags,
    coverItems: coverItems.map((item) => (
      coverWatermarkSettings ? { ...item, watermarkSettings: coverWatermarkSettings } : item
    )),
    coverWatermarkSettings,
    publishImmediately: !!body.publishImmediately,
  };
}

export function createProductsRouter(prisma: PrismaClient, deliveryManager: DeliveryManager) {
  const router = new Hono<{ Variables: { user: JwtPayload } }>();

  // One page of the products already on a connected Gumroad store, for adding an export to one
  router.get('/api/stores/:storeId/products', authMiddleware, async (c) => {
    const user = c.get('user');
    const store = await prisma.store.findFirst({
      where: { id: c.req.param('storeId'), userId: user.userId },
    });
    if (!store) return c.json({ error: 'Store not found' }, 404);
    if (store.platform !== 'gumroad') return c.json({ error: 'Unsupported store platform' }, 400);
    try {
      const pageKey = c.req.query('pageKey')?.trim() || undefined;
      const page = await new GumroadStore().listProductsPage(decrypt(store.accessToken), pageKey);
      return c.json(page);
    } catch (e: any) {
      console.error('[Products] Gumroad product list failed:', e);
      return c.json({ error: 'Could not load products from Gumroad' }, 502);
    }
  });

  // List the authenticated user's products
  router.get('/api/products', authMiddleware, async (c) => {
    const user = c.get('user');
    const products = await prisma.product.findMany({
      where: { userId: user.userId },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        storeId: true,
        exportTaskId: true,
        title: true,
        priceCents: true,
        currency: true,
        status: true,
        gumroadProductId: true,
        gumroadShortUrl: true,
        errorMsg: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    return c.json(products);
  });

  router.get('/api/products/:id', authMiddleware, async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    const product = await prisma.product.findFirst({
      where: { id, userId: user.userId },
    });
    if (!product) return c.json({ error: 'Product not found' }, 404);
    return c.json(product);
  });

  router.post('/api/products', authMiddleware, async (c) => {
    const user = c.get('user');

    let parsed: CreateProductBody;
    try {
      parsed = sanitizeBody(await c.req.json());
    } catch (e: any) {
      return c.json({ error: e.message }, 400);
    }

    // Verify store belongs to user
    const store = await prisma.store.findFirst({
      where: { id: parsed.storeId, userId: user.userId },
    });
    if (!store) return c.json({ error: 'Store not found' }, 404);

    // Verify export task belongs to user and is completed
    const exportTask = await prisma.exportTask.findFirst({
      where: { id: parsed.exportTaskId, userId: user.userId },
    });
    if (!exportTask) return c.json({ error: 'Export task not found' }, 404);
    if (exportTask.status !== 'completed') {
      return c.json({ error: 'Export task is not completed' }, 400);
    }

    if (parsed.gumroadProductId) {
      if (store.platform !== 'gumroad') return c.json({ error: 'Only Gumroad products can take an export' }, 400);
      let existing: any;
      try {
        existing = await new GumroadStore().getProduct(decrypt(store.accessToken), parsed.gumroadProductId);
      } catch (e: any) {
        console.error('[Products] Gumroad product lookup failed:', e);
        return c.json({ error: 'Could not find that product on Gumroad' }, 404);
      }
      if (!existing?.id) return c.json({ error: 'Could not find that product on Gumroad' }, 404);

      const product = await prisma.product.create({
        data: {
          userId: user.userId,
          storeId: store.id,
          exportTaskId: exportTask.id,
          title: String(existing.name || parsed.gumroadProductId),
          priceCents: Number.isFinite(Number(existing.price)) ? Number(existing.price) : 0,
          currency: String(existing.currency || 'usd'),
          attachToExisting: true,
          publish: false,
          gumroadProductId: String(existing.id),
          gumroadShortUrl: existing.short_url ?? null,
          status: 'draft',
        },
      });
      const deliveryTaskId = await deliveryManager.startDelivery(user.userId, exportTask.id, {
        destination: 'gumroad',
        productId: product.id,
      });
      return c.json({ product, deliveryTaskId }, 202);
    }

    const product = await prisma.product.create({
      data: {
        userId: user.userId,
        storeId: store.id,
        exportTaskId: exportTask.id,
        title: parsed.title,
        description: parsed.description,
        priceCents: parsed.priceCents,
        currency: parsed.currency ?? 'usd',
        taxonomyId: parsed.taxonomyId,
        tags: parsed.tags ?? [],
        coverItems: parsed.coverItems ?? [],
        publish: parsed.publishImmediately,
        status: 'draft',
      },
    });

    // The file goes up either way; `publish` only decides whether the Gumroad
    // product is enabled at the end.
    const deliveryTaskId = await deliveryManager.startDelivery(user.userId, exportTask.id, {
      destination: 'gumroad',
      productId: product.id,
    });
    return c.json({ product, deliveryTaskId }, 202);
  });

  // Manually trigger publish for an existing product (e.g. retry)
  router.post('/api/products/:id/publish', authMiddleware, async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    const product = await prisma.product.findFirst({
      where: { id, userId: user.userId },
    });
    if (!product) return c.json({ error: 'Product not found' }, 404);
    if (product.status === 'publishing') {
      return c.json({ error: 'Product is already being published' }, 409);
    }
    if (!product.exportTaskId) {
      return c.json({ error: 'Product has no export to publish' }, 400);
    }

    const deliveryTaskId = await deliveryManager.startDelivery(user.userId, product.exportTaskId, {
      destination: 'gumroad',
      productId: product.id,
    });
    return c.json({ deliveryTaskId }, 202);
  });

  return router;
}
