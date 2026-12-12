import { Hono } from 'hono';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { authMiddleware, JwtPayload } from '../auth/auth';
import { IRepository } from '../db/repository';
import { S3Storage } from '../storage/s3-storage';
import { UserRepository } from '../auth/user-repository';
import { checkStorageLimit } from '../utils/storage-check';
import { formatError } from '../utils/error-handler';
import { ExportManager } from '../queue/export-manager';
import type { LiveEventPublisher } from '../live/user-live-hub';
import type { ProjectEventPublisher } from '../live/project-live-hub';
import {
  describeQuickWatermarkSource,
  QuickWatermarkError,
  renderQuickWatermark,
  toStorageKey,
  type QuickWatermarkSource,
} from '../services/quick-watermark';
import type { AlbumItem, LibraryItem, Library, LibraryType } from '../../src/types';
import { filterItemsByTags } from '../../src/lib/remixEngine';

const LIBRARY_TYPES: LibraryType[] = ['text', 'image', 'video', 'audio'];

type Variables = { user: JwtPayload };

function toSafeStorageKeyPart(value: string): string {
  return value.replace(/[^a-zA-Z0-9-_]/g, '_');
}

function getKeyBasename(key: string): string {
  const parts = key.split('/');
  return parts[parts.length - 1] || key;
}

function mediaKeyFromItem(item: LibraryItem): string | null {
  const candidates = [item.content, item.optimizedUrl, item.thumbnailUrl];
  for (const value of candidates) {
    if (typeof value === 'string' && value && !value.startsWith('http') && !value.startsWith('data:')) {
      return value;
    }
  }
  return null;
}

async function estimateLibraryCopySize(library: Library, storage: S3Storage): Promise<number> {
  let total = 0;

  for (const item of library.items) {
    total += item.size || 0;

    if (library.type !== 'image' && library.type !== 'video' && library.type !== 'audio') continue;

    const contentKey = item.content && !item.content.startsWith('http') && !item.content.startsWith('data:')
      ? item.content
      : undefined;
    const thumbnailKey = item.thumbnailUrl && !item.thumbnailUrl.startsWith('http') && !item.thumbnailUrl.startsWith('data:')
      ? item.thumbnailUrl
      : undefined;
    const optimizedKey = item.optimizedUrl && !item.optimizedUrl.startsWith('http') && !item.optimizedUrl.startsWith('data:')
      ? item.optimizedUrl
      : undefined;

    if (!item.size && contentKey) {
      total += (await storage.getSize(contentKey)) || 0;
    }

    if (thumbnailKey) {
      total += (await storage.getSize(thumbnailKey)) || 0;
    }

    if (optimizedKey) {
      total += (await storage.getSize(optimizedKey)) || 0;
    }
  }

  return total;
}

async function cloneLibraryItems(
  userId: string,
  sourceLibrary: Library,
  destinationLibraryId: string,
  storage: S3Storage
): Promise<LibraryItem[]> {
  if (sourceLibrary.type !== 'image' && sourceLibrary.type !== 'video' && sourceLibrary.type !== 'audio') {
    return sourceLibrary.items.map((item) => ({
      ...item,
      id: randomUUID(),
    }));
  }

  const safeLibraryId = toSafeStorageKeyPart(destinationLibraryId);

  return Promise.all(
    sourceLibrary.items.map(async (item) => {
      const clonedItem: LibraryItem = {
        ...item,
        id: randomUUID(),
      };

      const keyFields: Array<'content' | 'thumbnailUrl' | 'optimizedUrl'> = ['content', 'thumbnailUrl', 'optimizedUrl'];
      for (const field of keyFields) {
        const sourceKey = clonedItem[field];
        if (!sourceKey || sourceKey.startsWith('http') || sourceKey.startsWith('data:')) continue;

        const destinationKey = `${userId}/${safeLibraryId}/${getKeyBasename(sourceKey)}`;
        await storage.copy(sourceKey, destinationKey);
        clonedItem[field] = destinationKey;
      }

      return clonedItem;
    })
  );
}

/** Sign S3 keys in library item content fields */
async function signLibraryImages(items: LibraryItem[], storage: S3Storage, libraryType: string): Promise<LibraryItem[]> {
  if (libraryType !== 'image' && libraryType !== 'video' && libraryType !== 'audio') return items;
  return Promise.all(
    items.map(async (item) => {
      let size = item.size;
      if (!size && item.content && !item.content.startsWith('http') && !item.content.startsWith('data:')) {
        try {
          const s3Size = await storage.getSize(item.content);
          if (s3Size) size = s3Size;
        } catch (e) {
          console.warn(`Failed to recover size for library item ${item.id}:`, e);
        }
      }

      const content = (item.content && !item.content.startsWith('http') && !item.content.startsWith('data:'))
        ? await storage.getPresignedUrl(item.content)
        : item.content;
      const thumbnailUrl = (item.thumbnailUrl && !item.thumbnailUrl.startsWith('http'))
        ? await storage.getPresignedUrl(item.thumbnailUrl)
        : item.thumbnailUrl;
      const optimizedUrl = (item.optimizedUrl && !item.optimizedUrl.startsWith('http'))
        ? await storage.getPresignedUrl(item.optimizedUrl)
        : item.optimizedUrl;
      return { ...item, content, thumbnailUrl, optimizedUrl, size };
    })
  );
}

async function signLibrary(lib: Library, storage: S3Storage): Promise<Library> {
  return { ...lib, items: await signLibraryImages(lib.items, storage, lib.type) };
}

export function createLibraryRouter(
  repository: IRepository,
  storage: S3Storage,
  userRepository: UserRepository,
  exportStorage: S3Storage,
  exportManager: ExportManager,
  liveEvents?: LiveEventPublisher,
  projectEvents?: ProjectEventPublisher,
) {
  const router = new Hono<{ Variables: Variables }>();

  function isNotFoundError(error: any) {
    return error?.message === 'Library not found' || error?.message === 'Library item not found';
  }

  /**
   * Store the sizes signing had to read from storage, so later loads skip
   * that lookup. Runs in the background, one item at a time.
   */
  function storeRecoveredSizes(userId: string, libraryId: string, stored: LibraryItem[], signed: LibraryItem[]) {
    const recovered = signed.filter((item, index) => item.size && !stored[index].size);
    if (recovered.length === 0) return;
    void (async () => {
      for (const item of recovered) {
        await repository.updateLibraryItem(userId, libraryId, item.id, { size: item.size });
      }
    })().catch((e) => console.warn(`Failed to store recovered sizes for library ${libraryId}:`, e));
  }

  async function signLibraryForUser(userId: string, lib: Library): Promise<Library> {
    const signed = await signLibrary(lib, storage);
    storeRecoveredSizes(userId, lib.id, lib.items, signed.items);
    return signed;
  }

  /** Give image and video libraries the URL of their newest item's picture. */
  async function addLibraryCovers<T extends { id: string; type: string }>(userId: string, libraries: T[]): Promise<Array<T & { coverUrl?: string }>> {
    const visual = libraries.filter((lib) => lib.type === 'image' || lib.type === 'video');
    const covers = await repository.getLibraryCoverItems(userId, visual.map((lib) => lib.id));
    return Promise.all(libraries.map(async (lib) => {
      const item = covers.get(lib.id);
      const key = lib.type === 'image' ? (item?.thumbnailUrl || item?.content) : item?.thumbnailUrl;
      if (!key) return lib;
      const coverUrl = key.startsWith('http') || key.startsWith('data:') ? key : await storage.getPresignedUrl(key);
      return { ...lib, coverUrl };
    }));
  }

  // === Libraries ===

  router.get('/api/libraries', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const page = parseInt(c.req.query('page') || '1', 10);
      const limit = parseInt(c.req.query('limit') || '50', 10);
      const q = c.req.query('q');
      const includeItems = c.req.query('includeItems') === 'true';
      const includeCover = c.req.query('cover') === 'true';
      const nameOnly = c.req.query('nameOnly') === 'true';
      const typeParam = c.req.query('type');
      const type = LIBRARY_TYPES.includes(typeParam as LibraryType) ? (typeParam as LibraryType) : undefined;

      const result = await repository.getUserLibraries(user.userId, page, limit, q, includeItems, type, nameOnly);

      if (!includeItems) {
        if (!includeCover) return c.json(result);
        return c.json({
          ...result,
          items: await addLibraryCovers(user.userId, result.items),
        });
      }

      const signedItems = await Promise.all(result.items.map((lib) => signLibraryForUser(user.userId, lib)));
      return c.json({
        ...result,
        items: signedItems,
      });
    } catch (e) {
      console.error('[GET /api/libraries]', e);
      return c.json({ error: 'Failed to list libraries' }, 500);
    }
  });

  // What a project workflow shows for its library steps: each library's
  // summary, and how many of its items each step's tag filter keeps. The
  // counting happens here so the page never loads the items themselves.
  router.post('/api/libraries/match-counts', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const body = await c.req.json().catch(() => ({}));
      const rawFilters: unknown[] = Array.isArray(body?.filters) ? body.filters : [];
      if (rawFilters.length > 500) return c.json({ error: 'Too many filters' }, 400);
      const filters = rawFilters
        .filter((filter): filter is { libraryId: string } => typeof (filter as any)?.libraryId === 'string')
        .map((filter: any) => ({
          libraryId: filter.libraryId as string,
          tags: Array.isArray(filter.tags) ? filter.tags.filter((tag: unknown): tag is string => typeof tag === 'string') : [],
          tagMatchMode: (filter.tagMatchMode === 'and' ? 'and' : 'or') as 'and' | 'or',
        }));

      const libraries = await repository.getLibraryItemRefs(user.userId, Array.from(new Set(filters.map((filter) => filter.libraryId))));
      const byId = new Map(libraries.map((lib) => [lib.id, lib]));
      const counts = filters.map((filter) => {
        const lib = byId.get(filter.libraryId);
        return lib ? filterItemsByTags(lib.items, filter.tags, filter.tagMatchMode).length : 0;
      });
      const summaries = libraries.map(({ items, ...lib }) => ({ ...lib, items: [], itemCount: items.length }));
      return c.json({ libraries: await addLibraryCovers(user.userId, summaries), counts });
    } catch (e) {
      console.error('[POST /api/libraries/match-counts]', e);
      return c.json({ error: 'Failed to count library items' }, 500);
    }
  });

  router.get('/api/libraries/:id', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const library = await repository.getLibrary(user.userId, c.req.param('id'));
      if (!library) return c.json({ error: 'Not found' }, 404);
      return c.json(await signLibraryForUser(user.userId, library));
    } catch (e) {
      console.error('[GET /api/libraries/:id]', e);
      return c.json({ error: 'Failed to get library' }, 500);
    }
  });

  router.post('/api/libraries', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const body = await c.req.json();
      const id = typeof body?.id === 'string' ? body.id.trim() : null;
      const name = typeof body?.name === 'string' ? body.name.trim() : null;
      const description = typeof body?.description === 'string' ? body.description.trim() : undefined;
      const type = typeof body?.type === 'string' ? body.type.trim() : null;

      if (!id || !name || !type) return c.json({ error: 'id, name, and type are required' }, 400);
      if (id.length > 128 || name.length > 256) return c.json({ error: 'Field too long' }, 400);
      if (description && description.length > 2000) return c.json({ error: 'Description too long' }, 400);

      await repository.createLibrary(user.userId, { id, name, description: description || undefined, type });
      liveEvents?.publishChange(user.userId, { resource: 'library', action: 'created', id });
      return c.json({ success: true }, 201);
    } catch (e) {
      console.error('[POST /api/libraries]', e);
      return c.json({ error: 'Failed to create library' }, 500);
    }
  });

  router.put('/api/libraries/:id', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const body = await c.req.json();
      const updates: { name?: string; description?: string | null; type?: string } = {};
      if (typeof body?.name === 'string') updates.name = body.name.trim();
      if (typeof body?.description === 'string') {
        const description = body.description.trim();
        if (description.length > 2000) return c.json({ error: 'Description too long' }, 400);
        updates.description = description || null;
      }
      if (typeof body?.type === 'string') updates.type = body.type.trim();

      await repository.updateLibrary(user.userId, c.req.param('id'), updates);
      liveEvents?.publishChange(user.userId, { resource: 'library', action: 'updated', id: c.req.param('id') });
      return c.json({ success: true });
    } catch (e: any) {
      if (isNotFoundError(e)) return c.json({ error: 'Not found' }, 404);
      console.error('[PUT /api/libraries/:id]', e);
      return c.json({ error: 'Failed to update library' }, 500);
    }
  });

  // Check which projects reference this library
  router.get('/api/libraries/:id/references', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const libraryId = c.req.param('id');
      const projectsResult = await repository.getUserProjects(user.userId, 1, 10000);
      const workflowByProject = await Promise.all(
        projectsResult.items.map(async (project) => ({
          project,
          workflow: await repository.getProjectWorkflow(user.userId, project.id),
        }))
      );
      const referencingProjects = workflowByProject
        .filter(({ workflow }) => workflow.some((item) => item.type === 'library' && item.value === libraryId))
        .map(({ project }) => project);
      return c.json(referencingProjects.map((p) => ({ id: p.id, name: p.name })));
    } catch (e) {
      console.error('[GET /api/libraries/:id/references]', e);
      return c.json({ error: 'Failed to check references' }, 500);
    }
  });

  // Remove library references from specified projects (or all)
  router.post('/api/libraries/:id/remove-references', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const libraryId = c.req.param('id');
      const body = await c.req.json();
      const projectIds: string[] | undefined = body?.projectIds; // undefined = all

      const projectsResult = await repository.getUserProjects(user.userId, 1, 10000);
      const targets = projectIds
        ? projectsResult.items.filter((p) => projectIds.includes(p.id))
        : projectsResult.items;

      for (const project of targets) {
        const workflow = await repository.getProjectWorkflow(user.userId, project.id);
        const filtered = workflow.filter(
          (item) => !(item.type === 'library' && item.value === libraryId)
        );
        if (filtered.length !== workflow.length) {
          // Removing a deleted library's steps may empty a workflow on purpose.
          await repository.updateProject(user.userId, project.id, { workflow: filtered }, { allowEmpty: true });
          projectEvents?.notifyProjectChanged({ userId: user.userId, projectId: project.id, reason: 'workflow.updated' });
        }
      }
      return c.json({ success: true });
    } catch (e) {
      console.error('[POST /api/libraries/:id/remove-references]', e);
      return c.json({ error: 'Failed to remove references' }, 500);
    }
  });

  const MAX_PINNED_LIBRARIES = 6;

  router.put('/api/libraries/:id/pin', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const libraryId = c.req.param('id');
      const body = await c.req.json().catch(() => ({}));
      const pinned = body?.pinned !== false;

      if (pinned) {
        const existing = await repository.getLibrarySummary(user.userId, libraryId);
        if (!existing) return c.json({ error: 'Not found' }, 404);
        if (!existing.pinnedAt) {
          const count = await repository.countPinnedLibraries(user.userId);
          if (count >= MAX_PINNED_LIBRARIES) {
            return c.json({ error: `You can pin at most ${MAX_PINNED_LIBRARIES} libraries.` }, 400);
          }
        }
      }

      await repository.setLibraryPinned(user.userId, libraryId, pinned);
      liveEvents?.publishChange(user.userId, { resource: 'library', action: 'updated', id: libraryId });
      return c.json({ success: true });
    } catch (e: any) {
      if (isNotFoundError(e)) return c.json({ error: 'Not found' }, 404);
      console.error('[PUT /api/libraries/:id/pin]', e);
      return c.json({ error: 'Failed to update pin state' }, 500);
    }
  });

  router.delete('/api/libraries/:id', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      await repository.deleteLibrary(user.userId, c.req.param('id'));
      liveEvents?.publishChange(user.userId, { resource: 'library', action: 'deleted', id: c.req.param('id') });
      return c.json({ success: true });
    } catch (e: any) {
      if (isNotFoundError(e)) return c.json({ error: 'Not found' }, 404);
      console.error('[DELETE /api/libraries/:id]', e);
      return c.json({ error: 'Failed to delete library' }, 500);
    }
  });

  router.post('/api/libraries/:id/duplicate', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const sourceLibraryId = c.req.param('id');
      const body = await c.req.json().catch(() => ({}));
      const name = typeof body?.name === 'string' ? body.name.trim() : '';

      if (!name) return c.json({ error: 'name is required' }, 400);
      if (name.length > 256) return c.json({ error: 'Field too long' }, 400);

      const sourceLibrary = await repository.getLibrary(user.userId, sourceLibraryId);
      if (!sourceLibrary) return c.json({ error: 'Not found' }, 404);

      const copySize = await estimateLibraryCopySize(sourceLibrary, storage);
      if (copySize > 0) {
        const { allowed, currentUsage, limit } = await checkStorageLimit(
          user.userId,
          copySize,
          userRepository,
          storage,
          exportStorage,
          repository
        );

        if (!allowed) {
          return c.json({
            error: `Storage limit exceeded. Remaining: ${((limit - currentUsage) / (1024 * 1024)).toFixed(1)}MB. Required: ${(copySize / (1024 * 1024)).toFixed(1)}MB.`
          }, 403);
        }
      }

      const duplicatedLibraryId = randomUUID();
      const duplicatedItems = await cloneLibraryItems(user.userId, sourceLibrary, duplicatedLibraryId, storage);

      await repository.createLibrary(user.userId, {
        id: duplicatedLibraryId,
        name,
        description: sourceLibrary.description,
        type: sourceLibrary.type,
      });

      if (duplicatedItems.length > 0) {
        await repository.createLibraryItemsBatch(user.userId, duplicatedLibraryId, duplicatedItems);
      }

      liveEvents?.publishChange(user.userId, { resource: 'library', action: 'created', id: duplicatedLibraryId });

      const duplicatedLibrary = await repository.getLibrary(user.userId, duplicatedLibraryId);
      if (!duplicatedLibrary) {
        return c.json({ error: 'Failed to duplicate library' }, 500);
      }

      return c.json(await signLibrary(duplicatedLibrary, storage), 201);
    } catch (e: any) {
      if (isNotFoundError(e)) return c.json({ error: 'Not found' }, 404);
      console.error('[POST /api/libraries/:id/duplicate]', e);
      return c.json({ error: formatError(e, 'Failed to duplicate library') }, 500);
    }
  });

  router.post('/api/libraries/:id/export', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const library = await repository.getLibrary(user.userId, c.req.param('id'));
      const body = await c.req.json().catch(() => ({}));
      const packageName = typeof body?.packageName === 'string' ? body.packageName : undefined;

      if (!library) return c.json({ error: 'Not found' }, 404);
      if (library.type !== 'image' && library.type !== 'video' && library.type !== 'audio') {
        return c.json({ error: 'Only image, video, and audio libraries can be exported as ZIP.' }, 400);
      }

      const exportableItems = library.items
        .map((item, index) => ({ item, key: mediaKeyFromItem(item), index }))
        .filter((entry): entry is { item: LibraryItem; key: string; index: number } => Boolean(entry.key));

      if (exportableItems.length === 0) {
        return c.json({ error: 'This library has no exportable media files.' }, 400);
      }

      const estimatedZipSize = (
        await Promise.all(
          exportableItems.map(async ({ item, key }) => item.size || (await storage.getSize(key)) || 5 * 1024 * 1024)
        )
      ).reduce((acc, size) => acc + size, 0);

      const { allowed, currentUsage, limit } = await checkStorageLimit(
        user.userId,
        estimatedZipSize,
        userRepository,
        storage,
        exportStorage,
        repository
      );

      if (!allowed) {
        return c.json({
          error: `Storage limit exceeded. Cannot export library. Remaining: ${((limit - currentUsage) / (1024 * 1024)).toFixed(1)}MB. Required: ~${(estimatedZipSize / (1024 * 1024)).toFixed(1)}MB.`
        }, 403);
      }

      const now = Date.now();
      const itemsToExport: AlbumItem[] = exportableItems.map(({ item, key, index }) => ({
        id: item.id,
        jobId: item.id,
        prompt: item.title || `Library item ${index + 1}`,
        imageUrl: key,
        thumbnailUrl: item.thumbnailUrl,
        optimizedUrl: item.optimizedUrl,
        size: item.size,
        createdAt: now,
      }));

      const taskId = await exportManager.startExport(
        user.userId,
        undefined,
        library.name,
        itemsToExport,
        packageName,
        {
          sourceType: 'library',
          libraryId: library.id,
        }
      );

      return c.json({ taskId });
    } catch (e) {
      console.error('[POST /api/libraries/:id/export]', e);
      return c.json({ error: formatError(e, 'Failed to export library') }, 500);
    }
  });

  // === Library Items ===

  router.get('/api/libraries/:libId/items', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const libId = c.req.param('libId');
      const page = parseInt(c.req.query('page') || '1', 10);
      const limit = parseInt(c.req.query('limit') || '25', 10);
      const q = c.req.query('q');
      const tags = c.req.queries('tag');
      const sortBy = c.req.query('sortBy') as 'time' | 'name' || 'time';
      const sortOrder = c.req.query('sortOrder') as 'asc' | 'desc' || 'desc';

      const libraryType = await repository.getLibraryType(user.userId, libId);
      if (!libraryType) return c.json({ error: 'Not found' }, 404);

      const result = await repository.getLibraryItemsPaginated(user.userId, libId, page, limit, q, tags, sortBy, sortOrder);
      const signedItems = await signLibraryImages(result.items, storage, libraryType);
      storeRecoveredSizes(user.userId, libId, result.items, signedItems);

      return c.json({
        ...result,
        items: signedItems,
      });
    } catch (e) {
      console.error('[GET /api/libraries/:libId/items]', e);
      return c.json({ error: 'Failed to list items' }, 500);
    }
  });

  router.post('/api/libraries/:libId/items', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const item = await c.req.json();

      // Estimate size from item fields (image libraries store size in DB fields)
      const estimatedSize = (item.size || 0) + (item.optimizedSize || 0) + (item.thumbnailSize || 0);
      if (estimatedSize > 0) {
        const { allowed, currentUsage, limit } = await checkStorageLimit(
          user.userId,
          estimatedSize,
          userRepository,
          storage,
          exportStorage,
          repository
        );
        if (!allowed) {
          return c.json({
            error: `Storage limit exceeded. Remaining: ${((limit - currentUsage) / (1024 * 1024)).toFixed(1)}MB. Required: ${(estimatedSize / (1024 * 1024)).toFixed(1)}MB.`
          }, 403);
        }
      }

      await repository.createLibraryItem(user.userId, c.req.param('libId'), item);
      liveEvents?.publishChange(user.userId, { resource: 'library', action: 'updated', id: c.req.param('libId') });
      return c.json({ success: true }, 201);
    } catch (e: any) {
      if (isNotFoundError(e)) return c.json({ error: 'Not found' }, 404);
      console.error('[POST /api/libraries/:libId/items]', e);
      return c.json({ error: formatError(e, 'Failed to create item') }, 500);
    }
  });

  router.post('/api/libraries/:libId/items/batch', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const items = await c.req.json();
      if (!Array.isArray(items)) {
        return c.json({ error: 'Expected an array of items' }, 400);
      }

      // Sum sizes across all items in the batch
      const batchSize = items.reduce((acc: number, item: any) =>
        acc + (item.size || 0) + (item.optimizedSize || 0) + (item.thumbnailSize || 0), 0);
      if (batchSize > 0) {
        const { allowed, currentUsage, limit } = await checkStorageLimit(
          user.userId,
          batchSize,
          userRepository,
          storage,
          exportStorage,
          repository
        );
        if (!allowed) {
          return c.json({
            error: `Storage limit exceeded. Remaining: ${((limit - currentUsage) / (1024 * 1024)).toFixed(1)}MB. Required: ${(batchSize / (1024 * 1024)).toFixed(1)}MB.`
          }, 403);
        }
      }

      await repository.createLibraryItemsBatch(user.userId, c.req.param('libId'), items);
      liveEvents?.publishChange(user.userId, { resource: 'library', action: 'updated', id: c.req.param('libId') });
      return c.json({ success: true }, 201);
    } catch (e: any) {
      if (isNotFoundError(e)) return c.json({ error: 'Not found' }, 404);
      console.error('[POST /api/libraries/:libId/items/batch]', e);
      return c.json({ error: formatError(e, 'Failed to create items batch') }, 500);
    }
  });

  router.post('/api/libraries/:libId/items/copy', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const libId = c.req.param('libId');
      const body = await c.req.json();
      const { itemIds, destinationLibraryId } = body;

      if (!Array.isArray(itemIds) || !destinationLibraryId) {
        return c.json({ error: 'itemIds array and destinationLibraryId are required' }, 400);
      }

      if (libId === destinationLibraryId) {
        return c.json({ error: 'Destination library must be different' }, 400);
      }

      const sourceLibraryType = await repository.getLibraryType(user.userId, libId);
      const destinationLibraryType = await repository.getLibraryType(user.userId, destinationLibraryId);

      if (!sourceLibraryType || !destinationLibraryType) {
        return c.json({ error: 'Source or destination library not found' }, 404);
      }

      if (sourceLibraryType !== destinationLibraryType) {
        return c.json({ error: 'Libraries must be of the same type' }, 400);
      }

      const itemsToCopy = await repository.getLibraryItemsByIds(user.userId, libId, itemIds);
      if (itemsToCopy.length === 0) {
        return c.json({ success: true, count: 0 }, 200);
      }

      // Check storage limits for copied media assets
      if (sourceLibraryType === 'image' || sourceLibraryType === 'video' || sourceLibraryType === 'audio') {
        const copySize = itemsToCopy.reduce((acc, item) => acc + (item.size || 0), 0);
        if (copySize > 0) {
          const { allowed, currentUsage, limit } = await checkStorageLimit(
            user.userId,
            copySize,
            userRepository,
            storage,
            exportStorage,
            repository
          );

          if (!allowed) {
            return c.json({
              error: `Storage limit exceeded. Remaining: ${((limit - currentUsage) / (1024 * 1024)).toFixed(1)}MB. Required: ${(copySize / (1024 * 1024)).toFixed(1)}MB.`
            }, 403);
          }
        }
      }

      // Clone items and S3 objects using the same logic as cloneLibraryItems
      const safeLibraryId = toSafeStorageKeyPart(destinationLibraryId);
      const clonedItems = await Promise.all(
        itemsToCopy.map(async (item) => {
          const clonedItem: LibraryItem = {
            ...item,
            id: randomUUID(),
          };

          if (sourceLibraryType === 'image' || sourceLibraryType === 'video' || sourceLibraryType === 'audio') {
            const keyFields: Array<'content' | 'thumbnailUrl' | 'optimizedUrl'> = ['content', 'thumbnailUrl', 'optimizedUrl'];
            for (const field of keyFields) {
              const sourceKey = clonedItem[field];
              if (!sourceKey || sourceKey.startsWith('http') || sourceKey.startsWith('data:')) continue;

              const destinationKey = `${user.userId}/${safeLibraryId}/${getKeyBasename(sourceKey)}`;
              await storage.copy(sourceKey, destinationKey);
              clonedItem[field] = destinationKey;
            }
          }

          return clonedItem;
        })
      );

      await repository.createLibraryItemsBatch(user.userId, destinationLibraryId, clonedItems);
      liveEvents?.publishChange(user.userId, { resource: 'library', action: 'updated', id: destinationLibraryId });
      return c.json({ success: true, count: clonedItems.length }, 201);
    } catch (e: any) {
      console.error('[POST /api/libraries/:libId/items/copy]', e);
      return c.json({ error: formatError(e, 'Failed to copy items') }, 500);
    }
  });

  router.post('/api/libraries/:libId/items/move', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const libId = c.req.param('libId');
      const body = await c.req.json();
      const { itemIds, destinationLibraryId } = body;

      if (!Array.isArray(itemIds) || !destinationLibraryId) {
        return c.json({ error: 'itemIds array and destinationLibraryId are required' }, 400);
      }

      if (libId === destinationLibraryId) {
        return c.json({ error: 'Destination library must be different' }, 400);
      }

      const sourceLibraryType = await repository.getLibraryType(user.userId, libId);
      const destinationLibraryType = await repository.getLibraryType(user.userId, destinationLibraryId);

      if (!sourceLibraryType || !destinationLibraryType) {
        return c.json({ error: 'Source or destination library not found' }, 404);
      }

      if (sourceLibraryType !== destinationLibraryType) {
        return c.json({ error: 'Libraries must be of the same type' }, 400);
      }

      const itemsToMove = await repository.getLibraryItemsByIds(user.userId, libId, itemIds);
      if (itemsToMove.length === 0) {
        return c.json({ success: true, count: 0 }, 200);
      }

      for (const item of itemsToMove) {
        // Use Prisma directly to update the libraryId since the repository interface
        // doesn't support changing the libraryId through updateLibraryItem.
        // Or we can delete and create. Since Prisma schema cascades, delete/create is safer?
        // Wait, repository.updateLibraryItem doesn't allow changing libraryId.
        // Let's just delete from source and create in destination.
        await repository.deleteLibraryItem(user.userId, libId, item.id);
        await repository.createLibraryItem(user.userId, destinationLibraryId, item);
      }

      liveEvents?.publishChange(user.userId, { resource: 'library', action: 'updated', id: libId });
      liveEvents?.publishChange(user.userId, { resource: 'library', action: 'updated', id: destinationLibraryId });
      return c.json({ success: true, count: itemsToMove.length });
    } catch (e: any) {
      console.error('[POST /api/libraries/:libId/items/move]', e);
      return c.json({ error: formatError(e, 'Failed to move items') }, 500);
    }
  });



  router.put('/api/libraries/:libId/items/:itemId', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const body = await c.req.json();
      const updates: { content?: string; title?: string; tags?: string[] } = {};
      if (typeof body?.content === 'string') updates.content = body.content;
      if (typeof body?.title === 'string') updates.title = body.title;
      if (Array.isArray(body?.tags)) updates.tags = body.tags;

      await repository.updateLibraryItem(user.userId, c.req.param('libId'), c.req.param('itemId'), updates);
      liveEvents?.publishChange(user.userId, { resource: 'library', action: 'updated', id: c.req.param('libId') });
      return c.json({ success: true });
    } catch (e: any) {
      if (isNotFoundError(e)) return c.json({ error: 'Not found' }, 404);
      console.error('[PUT /api/libraries/:libId/items/:itemId]', e);
      return c.json({ error: 'Failed to update item' }, 500);
    }
  });

  const findLibraryWatermarkSource = async (userId: string, libId: string, itemId: string): Promise<QuickWatermarkSource> => {
    const library = await repository.getLibrarySummary(userId, libId);
    if (!library) throw new QuickWatermarkError('Library not found', 404);
    if (library.type !== 'image') {
      throw new QuickWatermarkError('Watermarking is only available for image libraries', 400);
    }
    const [item] = await repository.getLibraryItemsByIds(userId, libId, [itemId]);
    if (!item) throw new QuickWatermarkError('Library item not found', 404);
    const rawKey = toStorageKey(item.content, storage);
    return {
      containerName: library.name,
      filename: item.title?.trim() || (rawKey ? getKeyBasename(rawKey) : item.id),
      rawKey,
      optimizedKey: toStorageKey(item.optimizedUrl, storage),
      size: item.size,
    };
  };

  /**
   * GET /api/libraries/:libId/items/:itemId/watermark
   *
   * Describe one library image for the quick watermark page.
   */
  router.get('/api/libraries/:libId/items/:itemId/watermark', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const source = await findLibraryWatermarkSource(user.userId, c.req.param('libId'), c.req.param('itemId'));
      return c.json(await describeQuickWatermarkSource(source, storage));
    } catch (e) {
      if (e instanceof QuickWatermarkError) return c.json({ error: e.message }, e.status);
      console.error('[GET /api/libraries/:libId/items/:itemId/watermark]', e);
      return c.json({ error: 'Failed to load library item' }, 500);
    }
  });

  /**
   * POST /api/libraries/:libId/items/:itemId/watermark
   *
   * Watermark one library image and return the JPEG in the response. Nothing
   * is written to storage.
   */
  router.post('/api/libraries/:libId/items/:itemId/watermark', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const source = await findLibraryWatermarkSource(user.userId, c.req.param('libId'), c.req.param('itemId'));
      return await renderQuickWatermark(source, await c.req.json().catch(() => null), storage);
    } catch (e) {
      if (e instanceof QuickWatermarkError) return c.json({ error: e.message }, e.status);
      console.error('[POST /api/libraries/:libId/items/:itemId/watermark]', e);
      return c.json({ error: 'Failed to watermark image' }, 500);
    }
  });

  // Deleting an item moves it to the recycle bin.
  router.delete('/api/libraries/:libId/items/:itemId', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const moved = await repository.moveLibraryItemsToTrash(user.userId, c.req.param('libId'), [c.req.param('itemId')]);
      if (moved === 0) return c.json({ error: 'Not found' }, 404);
      liveEvents?.publishChange(user.userId, { resource: 'library', action: 'updated', id: c.req.param('libId') });
      return c.json({ success: true });
    } catch (e: any) {
      if (isNotFoundError(e)) return c.json({ error: 'Not found' }, 404);
      console.error('[DELETE /api/libraries/:libId/items/:itemId]', e);
      return c.json({ error: 'Failed to delete item' }, 500);
    }
  });

  router.post('/api/libraries/:libId/items/trash-batch', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const libId = c.req.param('libId');
      const { ids } = await c.req.json().catch(() => ({}));
      if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string')) return c.json({ error: 'Invalid IDs' }, 400);
      const count = await repository.moveLibraryItemsToTrash(user.userId, libId, ids);
      liveEvents?.publishChange(user.userId, { resource: 'library', action: 'updated', id: libId });
      return c.json({ success: true, count });
    } catch (e: any) {
      if (isNotFoundError(e)) return c.json({ error: 'Not found' }, 404);
      console.error('[POST /api/libraries/:libId/items/trash-batch]', e);
      return c.json({ error: 'Failed to move items to trash' }, 500);
    }
  });

  return router;
}
