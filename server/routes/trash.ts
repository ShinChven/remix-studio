import { Hono } from 'hono';
import { authMiddleware, JwtPayload } from '../auth/auth';
import { IRepository } from '../db/repository';
import { S3Storage } from '../storage/s3-storage';
import type { ProjectEventPublisher } from '../live/project-live-hub';
import type { LiveEventPublisher } from '../live/user-live-hub';
import type { ProjectDeletion } from '../services/project-deletion';

type Variables = { user: JwtPayload };

export function createTrashRouter(
  repository: IRepository,
  storage: S3Storage,
  projectDeletion: ProjectDeletion,
  projectEvents?: ProjectEventPublisher,
  liveEvents?: LiveEventPublisher,
  ultraHdrQueue?: { kick(): void },
) {
  const router = new Hono<{ Variables: Variables }>();

  const deleteKeys = async (keys: string[]) => {
    for (const key of keys) {
      try {
        await storage.delete(key);
      } catch (s3Err) {
        console.error(`[Trash] Failed to delete S3 key ${key}:`, s3Err);
      }
    }
  };

  const readIds = async (c: { req: { json: () => Promise<any> } }): Promise<string[] | null> => {
    const body = await c.req.json().catch(() => null);
    const ids = body?.ids;
    return Array.isArray(ids) && ids.every((id) => typeof id === 'string') ? ids : null;
  };

  // ─── Library items ───
  // Kept apart from album items: their own table, and their own routes under /api/library-trash.

  router.get('/api/library-trash', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const items = await repository.getLibraryTrashItems(user.userId);
      const signed = await Promise.all(items.map(async (item) => ({
        ...item,
        imageUrl: item.imageUrl ? await storage.getPresignedUrl(item.imageUrl) : item.imageUrl,
        thumbnailUrl: item.thumbnailUrl ? await storage.getPresignedUrl(item.thumbnailUrl) : item.thumbnailUrl,
        optimizedUrl: item.optimizedUrl ? await storage.getPresignedUrl(item.optimizedUrl) : item.optimizedUrl,
      })));
      return c.json(signed);
    } catch (e) {
      console.error('[GET /api/library-trash]', e);
      return c.json({ error: 'Failed to fetch trash' }, 500);
    }
  });

  router.post('/api/library-trash/restore', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const ids = await readIds(c);
      if (!ids) return c.json({ error: 'Invalid IDs' }, 400);
      const { restored, libraryIds } = await repository.restoreLibraryTrashItems(user.userId, ids);
      for (const id of libraryIds) liveEvents?.publishChange(user.userId, { resource: 'library', action: 'updated', id });
      return c.json({ success: true, count: restored });
    } catch (e) {
      console.error('[POST /api/library-trash/restore]', e);
      return c.json({ error: 'Failed to restore items' }, 500);
    }
  });

  router.delete('/api/library-trash/empty', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      await deleteKeys(await repository.deleteLibraryTrashPermanently(user.userId));
      return c.json({ success: true });
    } catch (e) {
      console.error('[DELETE /api/library-trash/empty]', e);
      return c.json({ error: 'Failed to empty trash' }, 500);
    }
  });

  router.delete('/api/library-trash/batch', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const ids = await readIds(c);
      if (!ids) return c.json({ error: 'Invalid IDs' }, 400);
      await deleteKeys(await repository.deleteLibraryTrashPermanently(user.userId, ids));
      return c.json({ success: true });
    } catch (e) {
      console.error('[DELETE /api/library-trash/batch]', e);
      return c.json({ error: 'Failed to delete items' }, 500);
    }
  });

  // ─── Projects ───
  // A deleted project waits here whole, with its album, until it is restored
  // or deleted for good. Registered before the album item routes below.

  const presign = async (key?: string) => (key ? storage.getPresignedUrl(key) : undefined);

  /** Delete projects in the bin for good, one at a time. Ids not in the bin are left alone. */
  const purgeProjects = async (userId: string, ids?: string[]): Promise<number> => {
    const binned = await repository.getTrashedProjectIds(userId, ids);
    for (const projectId of binned) await projectDeletion.deleteForever(userId, projectId);
    return binned.length;
  };

  router.get('/api/trash/projects', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projects = await repository.getTrashedProjects(user.userId);
      const signed = await Promise.all(projects.map(async (project) => ({
        ...project,
        ...(project.cover
          ? {
              cover: {
                thumbnailUrl: await presign(project.cover.thumbnailUrl),
                optimizedUrl: await presign(project.cover.optimizedUrl),
                imageUrl: await presign(project.cover.imageUrl),
              },
            }
          : {}),
      })));
      return c.json(signed);
    } catch (e) {
      console.error('[GET /api/trash/projects]', e);
      return c.json({ error: 'Failed to fetch projects in the recycle bin' }, 500);
    }
  });

  router.post('/api/trash/projects/restore', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const ids = await readIds(c);
      if (!ids) return c.json({ error: 'Invalid IDs' }, 400);
      const restored = await repository.restoreTrashedProjects(user.userId, ids);
      // Ultra HDR items left waiting while the project was in the bin go on.
      if (restored.length) ultraHdrQueue?.kick();
      for (const projectId of restored) {
        projectEvents?.notifyProjectChanged({ userId: user.userId, projectId, reason: 'project.created' });
      }
      return c.json({ success: true, count: restored.length, ids: restored });
    } catch (e) {
      console.error('[POST /api/trash/projects/restore]', e);
      return c.json({ error: 'Failed to restore projects' }, 500);
    }
  });

  router.delete('/api/trash/projects/batch', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const ids = await readIds(c);
      if (!ids) return c.json({ error: 'Invalid IDs' }, 400);
      return c.json({ success: true, count: await purgeProjects(user.userId, ids) });
    } catch (e) {
      console.error('[DELETE /api/trash/projects/batch]', e);
      return c.json({ error: 'Failed to delete projects' }, 500);
    }
  });

  router.delete('/api/trash/projects/:id', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const count = await purgeProjects(user.userId, [c.req.param('id')]);
      if (count === 0) return c.json({ error: 'Project not found in the recycle bin' }, 404);
      return c.json({ success: true, count });
    } catch (e) {
      console.error('[DELETE /api/trash/projects/:id]', e);
      return c.json({ error: 'Failed to delete project' }, 500);
    }
  });

  // ─── Album items ───

  router.get('/api/trash', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const items = await repository.getTrashItems(user.userId);
      
      // Presign URLs for viewing in the trash
      const signed = await Promise.all(items.map(async (item) => {
        // Self-heal missing sizes from S3
        let size = item.size;
        if (!size && item.imageUrl) {
          try {
            const s3Size = await storage.getSize(item.imageUrl);
            if (s3Size) size = s3Size;
          } catch (e) {
            console.warn(`Failed to recover size for trash item ${item.id}:`, e);
          }
        }

        const imageUrl = item.imageUrl ? await storage.getPresignedUrl(item.imageUrl) : item.imageUrl;
        const thumbnailUrl = item.thumbnailUrl ? await storage.getPresignedUrl(item.thumbnailUrl) : item.thumbnailUrl;
        const optimizedUrl = item.optimizedUrl ? await storage.getPresignedUrl(item.optimizedUrl) : item.optimizedUrl;
        return { ...item, imageUrl, thumbnailUrl, optimizedUrl, size };
      }));
      
      return c.json(signed);
    } catch (e) {
      console.error('[GET /api/trash]', e);
      return c.json({ error: 'Failed to fetch trash' }, 500);
    }
  });

  router.post('/api/trash/:id/restore', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const itemId = c.req.param('id');
      const item = (await repository.getTrashItems(user.userId)).find((trashItem) => trashItem.id === itemId);
      if (item?.projectInTrash) return c.json({ error: 'Restore its project from the recycle bin first', code: 'project_in_trash' }, 409);
      const restored = await repository.restoreTrashItem(user.userId, itemId);
      if (restored.hdrQueued) ultraHdrQueue?.kick();
      if (item?.projectId) {
        projectEvents?.notifyProjectChanged({
          userId: user.userId,
          projectId: item.projectId,
          itemId,
          reason: 'album.restored',
        });
      }
      return c.json({ success: true });
    } catch (e) {
      console.error('[POST /api/trash/:id/restore]', e);
      return c.json({ error: 'Failed to restore item' }, 500);
    }
  });

  router.post('/api/trash/restore-batch', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const { ids } = await c.req.json();
      if (!Array.isArray(ids)) return c.json({ error: 'Invalid IDs' }, 400);

      const trashItems = await repository.getTrashItems(user.userId);
      const projectIds = new Set<string>();
      let hdrQueued = false;
      let skipped = 0;
      for (const id of ids) {
        const item = trashItems.find((trashItem) => trashItem.id === id);
        // Items whose project is gone, or in the bin itself, have nowhere to go back to yet.
        if (item && (item.projectExists === false || item.projectInTrash)) {
          skipped++;
          continue;
        }
        if (item?.projectId) projectIds.add(item.projectId);
        const restored = await repository.restoreTrashItem(user.userId, id);
        if (restored.hdrQueued) hdrQueued = true;
      }
      if (hdrQueued) ultraHdrQueue?.kick();
      for (const projectId of projectIds) {
        projectEvents?.notifyProjectChanged({
          userId: user.userId,
          projectId,
          reason: 'album.restored',
        });
      }
      return c.json({ success: true, skipped });
    } catch (e) {
      console.error('[POST /api/trash/restore-batch]', e);
      return c.json({ error: 'Failed to restore items' }, 500);
    }
  });

  router.delete('/api/trash/empty', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      // Projects in the bin first, each with its own album items in the bin.
      await purgeProjects(user.userId);
      const s3Keys = await repository.emptyTrash(user.userId);
      
      // Cleanup S3 files
      for (const key of s3Keys) {
        try {
          await storage.delete(key);
        } catch (s3Err) {
          console.error(`[Trash] Failed to delete S3 key ${key}:`, s3Err);
        }
      }
      
      return c.json({ success: true });
    } catch (e) {
      console.error('[DELETE /api/trash/empty]', e);
      return c.json({ error: 'Failed to empty trash' }, 500);
    }
  });

  router.delete('/api/trash/batch', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const { ids } = await c.req.json();
      if (!Array.isArray(ids)) return c.json({ error: 'Invalid IDs' }, 400);

      for (const id of ids) {
        const s3Keys = await repository.deleteTrashPermanently(user.userId, id);
        for (const key of s3Keys) {
          try {
            await storage.delete(key);
          } catch (s3Err) {
            console.error(`[Trash] Failed to delete S3 key ${key}:`, s3Err);
          }
        }
      }
      
      return c.json({ success: true });
    } catch (e) {
      console.error('[DELETE /api/trash/batch]', e);
      return c.json({ error: 'Failed to delete items' }, 500);
    }
  });

  router.delete('/api/trash/:id', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const s3Keys = await repository.deleteTrashPermanently(user.userId, c.req.param('id'));
      for (const key of s3Keys) {
        try {
          await storage.delete(key);
        } catch (s3Err) {
          console.error(`[Trash] Failed to delete S3 key ${key}:`, s3Err);
        }
      }
      return c.json({ success: true });
    } catch (e) {
      console.error('[DELETE /api/trash/:id]', e);
      return c.json({ error: 'Failed to delete item' }, 500);
    }
  });

  router.post('/api/projects/:id/album/:itemId/trash', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      const itemId = c.req.param('itemId');
      await repository.moveToTrash(user.userId, projectId, itemId);
      projectEvents?.notifyProjectChanged({
        userId: user.userId,
        projectId,
        itemId,
        reason: 'album.deleted',
      });
      return c.json({ success: true });
    } catch (e) {
      console.error('[POST /api/projects/:id/album/:itemId/trash]', e);
      return c.json({ error: 'Failed to move item to trash' }, 500);
    }
  });

  router.post('/api/projects/:id/album/trash-batch', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const { ids } = await c.req.json();
      const projectId = c.req.param('id');
      if (!Array.isArray(ids)) return c.json({ error: 'Invalid IDs' }, 400);

      for (const id of ids) {
        await repository.moveToTrash(user.userId, projectId, id);
      }
      projectEvents?.notifyProjectChanged({
        userId: user.userId,
        projectId,
        reason: 'album.deleted',
      });
      return c.json({ success: true });
    } catch (e) {
      console.error('[POST /api/projects/:id/album/trash-batch]', e);
      return c.json({ error: 'Failed to move items to trash' }, 500);
    }
  });

  return router;
}
