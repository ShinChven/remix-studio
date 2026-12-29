import { Hono } from 'hono';
import type { Prisma, PrismaClient } from '@prisma/client';
import { authMiddleware } from '../auth/auth';
import type { S3Storage } from '../storage/s3-storage';
import type { IRepository } from '../db/repository';
import type { UserRepository } from '../auth/user-repository';
import type { ExportManager } from '../queue/export-manager';
import type { UltraHdrQueue } from '../queue/ultra-hdr-queue';
import type { ProjectEventPublisher } from '../live/project-live-hub';
import type { AppVariables } from '../app';
import { ProjectExportError, startProjectAlbumExport } from '../services/project-export';
import {
  DEFAULT_ULTRA_HDR_PARAMS,
  hashUltraHdrParams,
  nextUltraHdrStatus,
  normalizeUltraHdrParams,
  projectDefaultUltraHdrParams,
  ultraHdrExportFileName,
  ultraHdrParamColumns,
  type UltraHdrGainMapMetadata,
  type UltraHdrParams,
} from '../services/ultra-hdr/constants';
import { builtInUltraHdrPresets, UltraHdrPresetError, type UltraHdrPresetService } from '../services/ultra-hdr/presets';
import { savedUltraHdrParams } from '../services/ultra-hdr/saved-params';
import { parseUltraHdrSettings, UltraHdrSettingsError } from '../services/ultra-hdr/settings-input';
import {
  generateGainMapFromBuffer,
  packageUltraHdrBuffer,
} from '../services/ultra-hdr/engine';

const STUDIO_ITEM_WHERE = { imageUrl: { not: null }, duration: null } as const;

type StudioAlbumItem = Prisma.AlbumItemGetPayload<{ include: { hdr: true } }>;

/** One album image as the studio shows it, with its files signed. */
async function toStudioItem(storage: S3Storage, item: StudioAlbumItem) {
  const [thumbnailUrl, optimizedUrl, imageUrl, optGainMapUrl, gainMapUrl] = await Promise.all([
    presignKey(storage, item.thumbnailUrl || item.optimizedUrl || item.imageUrl),
    presignKey(storage, item.optimizedUrl || item.imageUrl),
    presignKey(storage, item.imageUrl),
    presignKey(storage, item.hdr?.optGainMapKey || item.hdr?.gainMapKey),
    presignKey(storage, item.hdr?.gainMapKey),
  ]);

  return {
    albumItemId: item.id,
    prompt: item.prompt ?? undefined,
    aspectRatio: item.aspectRatio ?? undefined,
    format: item.format ?? undefined,
    rawPurgedAt: item.rawPurgedAt ? item.rawPurgedAt.getTime() : undefined,
    createdAt: item.createdAt.getTime(),
    thumbnailUrl,
    optimizedUrl,
    imageUrl,
    hdr: item.hdr
      ? {
          id: item.hdr.id,
          albumItemId: item.hdr.albumItemId,
          preset: (item.hdr.preset as UltraHdrParams['preset']) ?? 'custom',
          stops: item.hdr.stops,
          knee: item.hdr.knee,
          curve: item.hdr.curve,
          sat: item.hdr.sat,
          gainMapQuality: item.hdr.gainMapQuality,
          gainMapScale: item.hdr.gainMapScale,
          paramsHash: item.hdr.paramsHash,
          status: item.hdr.status,
          optGainMapUrl,
          gainMapUrl,
          gainMapSize: item.hdr.gainMapSize != null ? Number(item.hdr.gainMapSize) : undefined,
          optGainMapSize: item.hdr.optGainMapSize != null ? Number(item.hdr.optGainMapSize) : undefined,
          gainMapMetadata: (item.hdr.gainMapMetadata as unknown as UltraHdrGainMapMetadata | null) ?? undefined,
          generatedHash: item.hdr.generatedHash ?? undefined,
          error: item.hdr.error ?? undefined,
          generatedAt: item.hdr.generatedAt ? item.hdr.generatedAt.getTime() : undefined,
          updatedAt: item.hdr.updatedAt.getTime(),
        }
      : null,
  };
}

async function presignKey(storage: S3Storage, key?: string | null): Promise<string | undefined> {
  if (!key) return undefined;
  if (key.startsWith('http://') || key.startsWith('https://')) return key;
  try {
    return await storage.getPresignedUrl(key);
  } catch {
    return undefined;
  }
}

/** The original's own file, by a signed link (or the link it already is). */
async function redirectToPlain(
  c: { redirect: (location: string, status: 302) => Response },
  storage: S3Storage,
  key: string,
): Promise<Response> {
  const location = /^https?:\/\//.test(key) ? key : await storage.getPresignedUrl(key);
  return c.redirect(location, 302);
}

/** The original's ASCII-safe file name with an `_HDR.jpg` suffix, safe in a Content-Disposition header. */
export function ultraHdrFileName(key: string): string {
  const rawName = key.split(/[?#]/)[0].split('/').pop() || '';
  const sanitized = rawName.replace(/[^\w.-]/g, '_');
  const candidate = ultraHdrExportFileName(sanitized);
  const stem = candidate.replace(/_HDR\.jpg$/, '');
  if (!/[A-Za-z0-9]/.test(stem)) return 'image_HDR.jpg';
  return candidate;
}

/** Content-Disposition header for an Ultra HDR response, adding RFC 6266 UTF-8 `filename*` when needed. */
export function ultraHdrContentDisposition(disposition: 'inline' | 'attachment', key: string): string {
  const asciiName = ultraHdrFileName(key);
  const rawName = key.split(/[?#]/)[0].split('/').pop() || '';
  if (/[^\x20-\x7e]/.test(rawName)) {
    const utf8Name = ultraHdrExportFileName(rawName);
    const encoded = encodeURIComponent(utf8Name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    return `${disposition}; filename="${asciiName}"; filename*=UTF-8''${encoded}`;
  }
  return `${disposition}; filename="${asciiName}"`;
}

export function createUltraHdrRouter(
  prisma: PrismaClient,
  storage: S3Storage,
  ultraHdrQueue: UltraHdrQueue,
  exportManager: ExportManager,
  presets: UltraHdrPresetService,
  projectEvents?: ProjectEventPublisher,
  exportStorageDeps?: { repository: IRepository; userRepository: UserRepository; exportStorage: S3Storage },
) {
  const router = new Hono<{ Variables: AppVariables }>();

  const presetErrorResponse = (c: { json: (body: unknown, status: 400 | 404 | 409) => Response }, e: unknown) =>
    e instanceof UltraHdrPresetError ? c.json({ error: e.message }, e.status) : null;

  // Built-in presets and the user's own.
  router.get('/api/ultra-hdr/presets', authMiddleware, async (c) => {
    const user = c.get('user');
    try {
      return c.json({ builtIn: builtInUltraHdrPresets(), custom: await presets.list(user.userId) });
    } catch (e) {
      console.error('[GET /api/ultra-hdr/presets]', e);
      return c.json({ error: 'Failed to load Ultra HDR presets' }, 500);
    }
  });

  router.post('/api/ultra-hdr/presets', authMiddleware, async (c) => {
    const user = c.get('user');
    try {
      const body = await c.req.json().catch(() => ({}));
      return c.json(await presets.create(user.userId, body), 201);
    } catch (e) {
      const handled = presetErrorResponse(c, e);
      if (handled) return handled;
      console.error('[POST /api/ultra-hdr/presets]', e);
      return c.json({ error: 'Failed to save Ultra HDR preset' }, 500);
    }
  });

  router.patch('/api/ultra-hdr/presets/:presetId', authMiddleware, async (c) => {
    const user = c.get('user');
    try {
      const body = await c.req.json().catch(() => ({}));
      return c.json(await presets.update(user.userId, c.req.param('presetId'), body));
    } catch (e) {
      const handled = presetErrorResponse(c, e);
      if (handled) return handled;
      console.error('[PATCH /api/ultra-hdr/presets/:presetId]', e);
      return c.json({ error: 'Failed to update Ultra HDR preset' }, 500);
    }
  });

  router.delete('/api/ultra-hdr/presets/:presetId', authMiddleware, async (c) => {
    const user = c.get('user');
    try {
      const deleted = await presets.delete(user.userId, c.req.param('presetId'));
      return c.json({ deleted: deleted.id });
    } catch (e) {
      const handled = presetErrorResponse(c, e);
      if (handled) return handled;
      console.error('[DELETE /api/ultra-hdr/presets/:presetId]', e);
      return c.json({ error: 'Failed to delete Ultra HDR preset' }, 500);
    }
  });

  // Global user-scoped HDR queue status (for QueueMonitor)
  router.get('/api/ultra-hdr/queue-status', authMiddleware, async (c) => {
    const user = c.get('user');
    try {
      const status = await ultraHdrQueue.getUserQueueStatus(user.userId);
      return c.json(status);
    } catch (e) {
      console.error('[GET /api/ultra-hdr/queue-status]', e);
      return c.json({ error: 'Failed to load Ultra HDR queue status' }, 500);
    }
  });

  router.post('/api/ultra-hdr/queue/retry-failed', authMiddleware, async (c) => {
    const user = c.get('user');
    try {
      const body = await c.req.json().catch(() => ({}));
      const projectId = typeof body?.projectId === 'string' ? body.projectId : undefined;
      const count = await ultraHdrQueue.retryFailedForUser(user.userId, projectId);
      return c.json({ retried: count });
    } catch (e) {
      console.error('[POST /api/ultra-hdr/queue/retry-failed]', e);
      return c.json({ error: 'Failed to retry Ultra HDR tasks' }, 500);
    }
  });

  // Get full Ultra HDR studio payload for a project album
  router.get('/api/projects/:projectId/hdr', authMiddleware, async (c) => {
    const user = c.get('user');
    const projectId = c.req.param('projectId');
    try {
      const project = await prisma.project.findFirst({
        where: { id: projectId, userId: user.userId, deletedAt: null },
        select: {
          id: true,
          name: true,
          type: true,
          hdrEnabled: true,
          hdrDefaultParams: true,
        },
      });
      if (!project) return c.json({ error: 'Project not found' }, 404);

      const albumItems = await prisma.albumItem.findMany({
        where: { projectId, userId: user.userId, ...STUDIO_ITEM_WHERE },
        orderBy: { createdAt: 'desc' },
        include: { hdr: true },
      });

      const defaultParams = projectDefaultUltraHdrParams(project.hdrDefaultParams, await presets.list(user.userId));

      const items = await Promise.all(albumItems.map((item) => toStudioItem(storage, item)));

      const summary = {
        total: items.length,
        ready: items.filter((i) => i.hdr?.status === 'ready').length,
        pending: items.filter((i) => i.hdr?.status === 'pending').length,
        processing: items.filter((i) => i.hdr?.status === 'processing').length,
        stale: items.filter((i) => i.hdr?.status === 'stale').length,
        failed: items.filter((i) => i.hdr?.status === 'failed').length,
        unset: items.filter((i) => !i.hdr).length,
      };

      return c.json({
        project: {
          id: project.id,
          name: project.name,
          type: project.type,
          hdrEnabled: project.hdrEnabled,
          hdrDefaultParams: defaultParams,
        },
        summary,
        concurrency: ultraHdrQueue.getConcurrency(),
        items,
      });
    } catch (e) {
      console.error('[GET /api/projects/:projectId/hdr]', e);
      return c.json({ error: 'Failed to load Ultra HDR studio' }, 500);
    }
  });

  // What changed since the studio last loaded, without signing any file:
  // polled while generation runs, so it stays two small indexed reads.
  router.get('/api/projects/:projectId/hdr/status', authMiddleware, async (c) => {
    const user = c.get('user');
    const projectId = c.req.param('projectId');
    try {
      const project = await prisma.project.findFirst({ where: { id: projectId, userId: user.userId, deletedAt: null }, select: { id: true } });
      if (!project) return c.json({ error: 'Project not found' }, 404);
      const [total, rows] = await Promise.all([
        prisma.albumItem.count({ where: { projectId, userId: user.userId, ...STUDIO_ITEM_WHERE } }),
        prisma.albumItemHdr.findMany({
          where: { projectId, userId: user.userId },
          select: { albumItemId: true, status: true, updatedAt: true },
        }),
      ]);
      return c.json({
        total,
        items: rows.map((row) => ({ albumItemId: row.albumItemId, status: row.status, updatedAt: row.updatedAt.getTime() })),
      });
    } catch (e) {
      console.error('[GET /api/projects/:projectId/hdr/status]', e);
      return c.json({ error: 'Failed to load Ultra HDR status' }, 500);
    }
  });

  // Full studio entries for some items: the ones the status poll saw change.
  router.get('/api/projects/:projectId/hdr/items', authMiddleware, async (c) => {
    const user = c.get('user');
    const projectId = c.req.param('projectId');
    const ids = (c.req.query('ids') ?? '').split(',').map((id) => id.trim()).filter(Boolean).slice(0, 200);
    if (ids.length === 0) return c.json({ items: [] });
    try {
      const albumItems = await prisma.albumItem.findMany({
        where: { id: { in: ids }, projectId, userId: user.userId, ...STUDIO_ITEM_WHERE },
        include: { hdr: true },
      });
      return c.json({ items: await Promise.all(albumItems.map((item) => toStudioItem(storage, item))) });
    } catch (e) {
      console.error('[GET /api/projects/:projectId/hdr/items]', e);
      return c.json({ error: 'Failed to load Ultra HDR items' }, 500);
    }
  });

  // Update project-level workflow Ultra HDR auto-generation settings
  router.patch('/api/projects/:projectId/hdr/settings', authMiddleware, async (c) => {
    const user = c.get('user');
    const projectId = c.req.param('projectId');
    try {
      const project = await prisma.project.findFirst({
        where: { id: projectId, userId: user.userId, deletedAt: null },
        select: { id: true, hdrEnabled: true, hdrDefaultParams: true },
      });
      if (!project) return c.json({ error: 'Project not found' }, 404);

      const body = await c.req.json().catch(() => null);
      if (!body || typeof body !== 'object') return c.json({ error: 'Ultra HDR settings must be an object.' }, 400);
      if (body.hdrEnabled !== undefined && typeof body.hdrEnabled !== 'boolean') {
        return c.json({ error: 'hdrEnabled must be true or false.' }, 400);
      }
      const customPresets = await presets.list(user.userId);
      const hdrEnabled = typeof body.hdrEnabled === 'boolean' ? body.hdrEnabled : project.hdrEnabled;
      const current = projectDefaultUltraHdrParams(project.hdrDefaultParams, customPresets);
      const hdrDefaultParams = body.hdrDefaultParams !== undefined
        ? parseUltraHdrSettings(body.hdrDefaultParams, { customPresets, current })
        : current;

      await prisma.project.update({
        where: { id: projectId },
        data: {
          hdrEnabled,
          hdrDefaultParams: hdrDefaultParams as any,
        },
      });

      projectEvents?.notifyProjectChanged({
        userId: user.userId,
        projectId,
        reason: 'hdr-settings-updated',
      });

      return c.json({ hdrEnabled, hdrDefaultParams });
    } catch (e) {
      if (e instanceof UltraHdrSettingsError) return c.json({ error: e.message }, e.status);
      console.error('[PATCH /api/projects/:projectId/hdr/settings]', e);
      return c.json({ error: 'Failed to update Ultra HDR settings' }, 500);
    }
  });

  // Update single album item HDR parameters (and optionally enqueue generation)
  router.patch('/api/projects/:projectId/hdr/items/:albumItemId', authMiddleware, async (c) => {
    const user = c.get('user');
    const projectId = c.req.param('projectId');
    const albumItemId = c.req.param('albumItemId');
    try {
      const albumItem = await prisma.albumItem.findFirst({
        where: { id: albumItemId, projectId, userId: user.userId },
        include: { hdr: true },
      });
      if (!albumItem) return c.json({ error: 'Album item not found' }, 404);

      const body = await c.req.json().catch(() => null);
      if (!body || typeof body !== 'object') return c.json({ error: 'Ultra HDR settings must be an object.' }, 400);

      // A writer that says which settings it started from is refused when they changed since,
      // so a page that is out of date can never overwrite newer settings.
      if ('ifParamsHash' in body && (body.ifParamsHash ?? null) !== (albumItem.hdr?.paramsHash ?? null)) {
        const saved = await savedUltraHdrParams(prisma, user.userId, projectId, [albumItemId]);
        return c.json({
          error: 'These Ultra HDR settings were changed elsewhere since they were loaded.',
          code: 'conflict',
          current: {
            ...saved.get(albumItemId),
            paramsHash: albumItem.hdr?.paramsHash ?? null,
            updatedAt: albumItem.hdr?.updatedAt.getTime() ?? null,
          },
        }, 409);
      }

      const [customPresets, saved] = await Promise.all([
        presets.list(user.userId),
        savedUltraHdrParams(prisma, user.userId, projectId, [albumItemId]),
      ]);
      const params = parseUltraHdrSettings(body, { customPresets, current: saved.get(albumItemId)! });
      const paramsHash = hashUltraHdrParams(params);
      const shouldEnqueue = Boolean(body.enqueue);

      const nextStatus = nextUltraHdrStatus(albumItem.hdr, paramsHash, shouldEnqueue);
      const columns = ultraHdrParamColumns(params, paramsHash);
      const updated = await prisma.albumItemHdr.upsert({
        where: { albumItemId },
        create: { albumItemId, projectId, userId: user.userId, ...columns, status: nextStatus, error: null },
        update: { ...columns, status: nextStatus, error: null },
      });

      if (shouldEnqueue) {
        ultraHdrQueue.kick();
      }
      projectEvents?.notifyProjectChanged({
        userId: user.userId,
        projectId,
        reason: 'hdr-params-updated',
      });

      return c.json({
        id: updated.id,
        albumItemId: updated.albumItemId,
        preset: updated.preset,
        stops: updated.stops,
        knee: updated.knee,
        curve: updated.curve,
        sat: updated.sat,
        gainMapQuality: updated.gainMapQuality,
        gainMapScale: updated.gainMapScale,
        paramsHash: updated.paramsHash,
        status: updated.status,
        updatedAt: updated.updatedAt.getTime(),
      });
    } catch (e) {
      if (e instanceof UltraHdrSettingsError) return c.json({ error: e.message }, e.status);
      console.error('[PATCH /api/projects/:projectId/hdr/items/:albumItemId]', e);
      return c.json({ error: 'Failed to update Ultra HDR parameters' }, 500);
    }
  });

  // Batch update parameters for multiple (or all) items in the project album
  router.post('/api/projects/:projectId/hdr/batch-params', authMiddleware, async (c) => {
    const user = c.get('user');
    const projectId = c.req.param('projectId');
    try {
      const project = await prisma.project.findFirst({
        where: { id: projectId, userId: user.userId, deletedAt: null },
        select: { id: true },
      });
      if (!project) return c.json({ error: 'Project not found' }, 404);

      const body = await c.req.json().catch(() => null);
      if (!body || typeof body !== 'object') return c.json({ error: 'Ultra HDR settings must be an object.' }, 400);
      const albumItemIds: string[] | undefined = Array.isArray(body.albumItemIds) ? body.albumItemIds : undefined;
      // One set of settings for many images: it must be complete, so no image is left with a value
      // it never asked for.
      const params = parseUltraHdrSettings(body.params ?? body, {
        customPresets: await presets.list(user.userId),
        current: DEFAULT_ULTRA_HDR_PARAMS,
        requireComplete: true,
      });
      if (albumItemIds && albumItemIds.length === 0) {
        return c.json({ updated: 0, params, enqueued: false });
      }
      const paramsHash = hashUltraHdrParams(params);
      const shouldEnqueue = Boolean(body.enqueue);

      const items = await prisma.albumItem.findMany({
        where: {
          projectId,
          userId: user.userId,
          imageUrl: { not: null },
          duration: null,
          ...(albumItemIds ? { id: { in: albumItemIds } } : {}),
        },
        include: { hdr: true },
      });

      let updatedCount = 0;
      const columns = ultraHdrParamColumns(params, paramsHash);
      for (const item of items) {
        const nextStatus = nextUltraHdrStatus(item.hdr, paramsHash, shouldEnqueue);
        await prisma.albumItemHdr.upsert({
          where: { albumItemId: item.id },
          create: { albumItemId: item.id, projectId, userId: user.userId, ...columns, status: nextStatus, error: null },
          update: { ...columns, status: nextStatus, error: null },
        });
        updatedCount++;
      }

      if (shouldEnqueue && updatedCount > 0) {
        ultraHdrQueue.kick();
      }
      projectEvents?.notifyProjectChanged({
        userId: user.userId,
        projectId,
        reason: 'hdr-batch-updated',
      });

      return c.json({ updated: updatedCount, params, enqueued: shouldEnqueue });
    } catch (e) {
      if (e instanceof UltraHdrSettingsError) return c.json({ error: e.message }, e.status);
      console.error('[POST /api/projects/:projectId/hdr/batch-params]', e);
      return c.json({ error: 'Failed to batch update Ultra HDR parameters' }, 500);
    }
  });

  // Delete / reset HDR gain maps for selected items (never touches original SDR images)
  router.delete('/api/projects/:projectId/hdr/items', authMiddleware, async (c) => {
    const user = c.get('user');
    const projectId = c.req.param('projectId');
    try {
      const body = await c.req.json().catch(() => ({}));
      const albumItemIds: string[] = Array.isArray(body.albumItemIds) ? body.albumItemIds : [];
      if (albumItemIds.length === 0) {
        return c.json({ error: 'albumItemIds is required' }, 400);
      }

      const rows = await prisma.albumItemHdr.findMany({
        where: { projectId, userId: user.userId, albumItemId: { in: albumItemIds } },
      });

      const keysToDelete = new Set<string>();
      for (const r of rows) {
        if (r.gainMapKey) keysToDelete.add(r.gainMapKey);
        if (r.optGainMapKey) keysToDelete.add(r.optGainMapKey);
      }
      await Promise.all(Array.from(keysToDelete).map((k) => storage.delete(k).catch(() => {})));

      const deleted = await prisma.albumItemHdr.deleteMany({
        where: { projectId, userId: user.userId, albumItemId: { in: albumItemIds } },
      });

      projectEvents?.notifyProjectChanged({
        userId: user.userId,
        projectId,
        reason: 'hdr-cleared',
      });

      return c.json({ deleted: deleted.count });
    } catch (e) {
      console.error('[DELETE /api/projects/:projectId/hdr/items]', e);
      return c.json({ error: 'Failed to clear Ultra HDR data' }, 500);
    }
  });

  // Fast 2K preview gain map(s) from opt image (~90ms per variant, no S3 persistence)
  router.post('/api/projects/:projectId/hdr/items/:albumItemId/preview', authMiddleware, async (c) => {
    const user = c.get('user');
    const projectId = c.req.param('projectId');
    const albumItemId = c.req.param('albumItemId');
    try {
      const albumItem = await prisma.albumItem.findFirst({
        where: { id: albumItemId, projectId, userId: user.userId },
        select: { optimizedUrl: true, imageUrl: true },
      });
      if (!albumItem) return c.json({ error: 'Album item not found' }, 404);

      const sourceKey = albumItem.optimizedUrl || albumItem.imageUrl;
      if (!sourceKey) return c.json({ error: 'No source image available' }, 400);

      const body = await c.req.json().catch(() => ({}));
      const sourceBuf = await storage.read(sourceKey);
      const customPresets = await presets.list(user.userId);

      if (Array.isArray(body.variants) && body.variants.length > 0) {
        const capped = body.variants.slice(0, 4);
        const results = [];
        for (const v of capped) {
          const params = normalizeUltraHdrParams(v, { customPresets });
          const gm = await generateGainMapFromBuffer(sourceBuf, params);
          results.push({
            params,
            metadata: gm.metadata,
            gainMapBase64: gm.gainMapBuffer.toString('base64'),
          });
        }
        return c.json({ variants: results });
      }

      const params = normalizeUltraHdrParams(body, { customPresets });
      const gm = await generateGainMapFromBuffer(sourceBuf, params);
      return c.json({
        params,
        metadata: gm.metadata,
        gainMapBase64: gm.gainMapBuffer.toString('base64'),
      });
    } catch (e) {
      console.error('[POST /api/projects/:projectId/hdr/items/:albumItemId/preview]', e);
      return c.json({ error: 'Failed to generate Ultra HDR preview' }, 500);
    }
  });

  // Enqueue full-res Raw + Opt gain map generation into global FIFO queue
  router.post('/api/projects/:projectId/hdr/generate', authMiddleware, async (c) => {
    const user = c.get('user');
    const projectId = c.req.param('projectId');
    try {
      const project = await prisma.project.findFirst({
        where: { id: projectId, userId: user.userId, deletedAt: null },
        select: { id: true },
      });
      if (!project) return c.json({ error: 'Project not found' }, 404);

      const body = await c.req.json().catch(() => ({}));
      const albumItemIds: string[] | undefined = Array.isArray(body.albumItemIds) ? body.albumItemIds : undefined;
      const force = Boolean(body.force);
      const result = await ultraHdrQueue.enqueueProjectItems(user.userId, projectId, albumItemIds, force);
      return c.json(result);
    } catch (e) {
      console.error('[POST /api/projects/:projectId/hdr/generate]', e);
      return c.json({ error: 'Failed to enqueue Ultra HDR generation' }, 500);
    }
  });

  // Single Ultra HDR JPEG, packaged with the image's saved settings (or the project's defaults).
  // The stored gain map is used when it was made with them; otherwise one is made on the spot and
  // not kept.
  router.get('/api/projects/:projectId/hdr/items/:albumItemId/download', authMiddleware, async (c) => {
    const user = c.get('user');
    const projectId = c.req.param('projectId');
    const albumItemId = c.req.param('albumItemId');
    try {
      const albumItem = await prisma.albumItem.findFirst({
        where: { id: albumItemId, projectId, userId: user.userId },
        include: { hdr: true },
      });
      if (!albumItem || !albumItem.imageUrl) return c.json({ error: 'Album item not found' }, 404);

      const params = (await savedUltraHdrParams(prisma, user.userId, projectId, [albumItem.id])).get(albumItem.id)!;

      const rawBuf = await storage.read(albumItem.imageUrl);
      let gainMapBuf: Buffer;
      let metadata: UltraHdrGainMapMetadata;
      const hdr = albumItem.hdr;
      if (
        hdr?.status === 'ready' &&
        hdr.gainMapKey &&
        hdr.gainMapMetadata &&
        hdr.generatedHash === hashUltraHdrParams(params)
      ) {
        gainMapBuf = await storage.read(hdr.gainMapKey);
        metadata = hdr.gainMapMetadata as unknown as UltraHdrGainMapMetadata;
      } else {
        const gm = await generateGainMapFromBuffer(rawBuf, params);
        gainMapBuf = gm.gainMapBuffer;
        metadata = gm.metadata;
      }

      const uhdrBuf = await packageUltraHdrBuffer(rawBuf, gainMapBuf, metadata);
      const sourceKey = albumItem.imageUrl || albumItemId.slice(0, 12);
      return new Response(new Uint8Array(uhdrBuf), {
        status: 200,
        headers: {
          'Content-Type': 'image/jpeg',
          'Content-Disposition': ultraHdrContentDisposition('attachment', sourceKey),
          'Content-Length': String(uhdrBuf.length),
        },
      });
    } catch (e) {
      console.error('[GET /api/projects/:projectId/hdr/items/:albumItemId/download]', e);
      return c.json({ error: 'Failed to export Ultra HDR image' }, 500);
    }
  });

  // The original to open in a browser tab: with a ready gain map it is sent as an Ultra HDR JPEG,
  // the stored full-size gain map spliced onto the original, so an HDR screen shows it in HDR.
  // Anything else gets the plain original file.
  router.get('/api/projects/:projectId/hdr/items/:albumItemId/original', authMiddleware, async (c) => {
    const user = c.get('user');
    const projectId = c.req.param('projectId');
    const albumItemId = c.req.param('albumItemId');
    let plainKey: string | null = null;
    try {
      const albumItem = await prisma.albumItem.findFirst({
        where: { id: albumItemId, projectId, userId: user.userId },
        select: { imageUrl: true, duration: true, hdr: { select: { status: true, gainMapKey: true, gainMapMetadata: true } } },
      });
      if (!albumItem?.imageUrl) return c.json({ error: 'Album item not found' }, 404);
      plainKey = albumItem.imageUrl;

      const hdr = albumItem.hdr;
      if (albumItem.duration != null || hdr?.status !== 'ready' || !hdr.gainMapKey || !hdr.gainMapMetadata || /^https?:\/\//.test(plainKey)) {
        return await redirectToPlain(c, storage, plainKey);
      }

      const [rawBuf, gainMapBuf] = await Promise.all([storage.read(plainKey), storage.read(hdr.gainMapKey)]);
      const uhdrBuf = await packageUltraHdrBuffer(rawBuf, gainMapBuf, hdr.gainMapMetadata as unknown as UltraHdrGainMapMetadata);
      return new Response(new Uint8Array(uhdrBuf), {
        status: 200,
        headers: {
          'Content-Type': 'image/jpeg',
          'Content-Disposition': ultraHdrContentDisposition('inline', plainKey),
          'Content-Length': String(uhdrBuf.length),
          'Cache-Control': 'private, no-store',
        },
      });
    } catch (e) {
      console.error('[GET /api/projects/:projectId/hdr/items/:albumItemId/original]', e);
      if (plainKey) {
        try {
          return await redirectToPlain(c, storage, plainKey);
        } catch {
          // Falls through to the error below.
        }
      }
      return c.json({ error: 'Failed to open the original' }, 500);
    }
  });

  // Export selected or all project album items as Ultra HDR ZIP via ExportManager
  router.post('/api/projects/:projectId/hdr/export', authMiddleware, async (c) => {
    const user = c.get('user');
    const projectId = c.req.param('projectId');
    try {
      const project = await prisma.project.findFirst({
        where: { id: projectId, userId: user.userId, deletedAt: null },
        select: { id: true, name: true },
      });
      if (!project) return c.json({ error: 'Project not found' }, 404);

      const body = await c.req.json().catch(() => ({}));
      const albumItemIds: string[] | undefined = Array.isArray(body.albumItemIds) ? body.albumItemIds : undefined;
      const packageName = typeof body.packageName === 'string' && body.packageName.trim()
        ? body.packageName.trim()
        : `${project.name} - Ultra HDR`;
      const exportVersion: 'raw' | 'optimized' = body.exportVersion === 'optimized' ? 'optimized' : 'raw';

      if (albumItemIds && albumItemIds.length === 0) {
        return c.json({ error: 'No images available to export' }, 400);
      }

      if (exportStorageDeps) {
        const { taskId } = await startProjectAlbumExport(
          {
            ...exportStorageDeps,
            storage,
            exportManager,
          },
          user.userId,
          {
            projectId: project.id,
            itemIds: albumItemIds,
            packageName,
            exportVersion,
            includeUltraHdr: true,
          },
        );
        return c.json({ taskId });
      }

      const dbItems = await prisma.albumItem.findMany({
        where: {
          projectId,
          userId: user.userId,
          imageUrl: { not: null },
          duration: null,
          ...(albumItemIds ? { id: { in: albumItemIds } } : {}),
        },
        orderBy: { createdAt: 'asc' },
      });
      if (dbItems.length === 0) {
        return c.json({ error: 'No images available to export' }, 400);
      }

      const exportItems = dbItems.map((it) => ({
        id: it.id,
        jobId: it.jobId ?? undefined,
        prompt: it.prompt ?? undefined,
        imageUrl: it.imageUrl ?? undefined,
        thumbnailUrl: it.thumbnailUrl ?? undefined,
        optimizedUrl: it.optimizedUrl ?? undefined,
        format: (it.format as any) ?? undefined,
        size: it.size != null ? Number(it.size) : undefined,
        optimizedSize: it.optimizedSize != null ? Number(it.optimizedSize) : undefined,
        thumbnailSize: it.thumbnailSize != null ? Number(it.thumbnailSize) : undefined,
        createdAt: it.createdAt.getTime(),
      }));

      const taskId = await exportManager.startExport(
        user.userId,
        project.id,
        project.name,
        exportItems,
        packageName,
        {
          exportVersion,
          includeUltraHdr: true,
        },
      );
      return c.json({ taskId });
    } catch (e) {
      if (e instanceof ProjectExportError) return c.json({ error: e.message }, e.status);
      console.error('[POST /api/projects/:projectId/hdr/export]', e);
      return c.json({ error: 'Failed to start Ultra HDR export' }, 500);
    }
  });

  return router;
}
