import { Hono } from 'hono';
import { authMiddleware, JwtPayload } from '../auth/auth';
import { IRepository } from '../db/repository';
import { S3Storage } from '../storage/s3-storage';
import { UserRepository } from '../auth/user-repository';

type Variables = { user: JwtPayload };

export function createStorageRouter(repository: IRepository, userRepository: UserRepository, storage: S3Storage, exportStorage: S3Storage) {
  const router = new Hono<{ Variables: Variables }>();

  router.get('/api/storage/analysis', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const userId = user.userId;
      const includeProjects = c.req.query('includeProjects') !== 'false';

      // Fast path: when the caller only needs overall storage usage and limits
      // (e.g. navigation rail footer, storage indicator, account header),
      // use single-pass SQL aggregate query. 0 S3 roundtrips, <5ms response, cannot 502.
      if (!includeProjects) {
        const [usage, userRecord] = await Promise.all([
          repository.getStorageUsageAggregate(userId),
          userRepository.findById(userId),
        ]);
        const storageLimit = userRecord?.storageLimit || 5 * 1024 * 1024 * 1024;
        const totalProjectsSize = usage.projects;
        const totalSize = usage.projects + usage.campaigns + usage.libraries + usage.archives + usage.trash + usage.staging;

        return c.json({
          totalSize,
          limit: storageLimit,
          categories: [
            {
              id: 'projects',
              name: 'Projects',
              size: totalProjectsSize,
              subCategories: [
                { id: 'album', name: 'Album', size: totalProjectsSize },
                { id: 'workflow', name: 'Workflow', size: 0 },
                { id: 'orphans', name: 'Orphans', size: 0 },
              ],
            },
            { id: 'libraries', name: 'Libraries', size: usage.libraries },
            { id: 'campaigns', name: 'Campaigns', size: usage.campaigns },
            { id: 'archives', name: 'Archives (Exports)', size: usage.archives },
            { id: 'trash', name: 'Recycle Bin', size: usage.trash },
          ],
          projects: [],
        });
      }

      // 1. Fetch all metadata from DB in a single pass
      const [allItems, trashItems, libraryTrashItems, userRecord, gainMaps, binnedProjectIds] = await Promise.all([
        repository.getAllUserItems(userId),
        repository.getTrashItems(userId),
        repository.getLibraryTrashItems(userId),
        userRepository.findById(userId),
        repository.getHdrGainMapBytes(userId),
        repository.getTrashedProjectIds(userId),
      ]);

      // 2. List all objects in main storage for this user with safety fallback
      let allObjects: Array<{ key: string; size?: number }> = [];
      try {
        allObjects = await storage.listObjectsWithMetadata(`${userId}/`);
      } catch (err) {
        console.warn(`[storage-router] S3 listObjects failed for user ${userId}, falling back to DB data only:`, err);
      }
      const storageLimit = userRecord?.storageLimit || 5 * 1024 * 1024 * 1024; // Default to 5GB

      // 3. Build project/library breakdown from DB size fields.
      //    This is the authoritative source — same as what project pages and trash page display.
      const projectBreakdown: Record<string, { total: number; album: number; drafts: number; workflow: number; orphans: number; name: string }> = {};
      const exportTasks: any[] = [];
      let totalLibrarySize = 0;
      let totalCampaignSize = 0;

      // Trash: sum size + optimizedSize + thumbnailSize (+ kept gain maps) from DB records (same as Trash page)
      let totalTrashSize = [...trashItems, ...libraryTrashItems].reduce((sum, item) => {
        return sum + (item.size || 0) + (item.optimizedSize || 0) + (item.thumbnailSize || 0) + ((item as { hdrSize?: number }).hdrSize || 0);
      }, 0);

      let totalExportSize = 0;

      // Track all S3 keys referenced by DB records (used for orphan detection only)
      const referencedKeys = new Set<string>();
      const markKey = (url?: string) => {
        if (url && !url.startsWith('http') && !url.startsWith('data:')) referencedKeys.add(url);
      };

      // Deleted library items still own their files until the bin is emptied.
      for (const item of libraryTrashItems) {
        markKey(item.imageUrl);
        markKey(item.thumbnailUrl);
        markKey(item.optimizedUrl);
      }

      for (const item of allItems) {
        const type = item._type;
        const projectId = item.projectId;
        const itemSize = Number(item.size || 0) + Number(item.optimizedSize || 0) + Number(item.thumbnailSize || 0);

        if (type === 'JOB' || type === 'ALBUM' || type === 'WORKFLOW_ITEM') {
          if (projectId) {
            if (!projectBreakdown[projectId]) {
              projectBreakdown[projectId] = { total: 0, album: 0, drafts: 0, workflow: 0, orphans: 0, name: 'Unknown Project' };
            }

            if (type === 'ALBUM') {
              projectBreakdown[projectId].album += itemSize;
              projectBreakdown[projectId].total += itemSize;
              markKey(item.imageUrl);
              markKey(item.thumbnailUrl);
              markKey(item.optimizedUrl);
              (item.videoContexts || []).forEach(markKey);
              (item.audioContexts || []).forEach(markKey);
            } else if (type === 'JOB') {
              // Jobs are transient execution records and do not count against storage usage.
              markKey(item.imageUrl);
              markKey(item.thumbnailUrl);
              markKey(item.optimizedUrl);
              (item.videoContexts || []).forEach(markKey);
              (item.audioContexts || []).forEach(markKey);
            } else if (type === 'WORKFLOW_ITEM') {
              // Workflow items currently don't have size fields in schema, but URLs exist
              projectBreakdown[projectId].workflow += itemSize;
              projectBreakdown[projectId].total += itemSize;
              if ((item.type === 'image' || item.type === 'video' || item.type === 'audio') && item.value) markKey(item.value);
              markKey(item.thumbnailUrl);
              markKey(item.optimizedUrl);
            }
          }
        } else if (type === 'LIBRARY_ITEM') {
          totalLibrarySize += itemSize;
          markKey(item.content);
          markKey(item.thumbnailUrl);
          markKey(item.optimizedUrl);
        } else if (type === 'POST_MEDIA') {
          totalCampaignSize += itemSize;
          markKey(item.sourceUrl);
          markKey(item.processedUrl);
          markKey(item.thumbnailUrl);
        } else if (type === 'TRASH') {
          // Trash size is already calculated from trashItems fetch, just mark keys for orphan detection
          markKey(item.imageUrl);
          markKey(item.thumbnailUrl);
          markKey(item.optimizedUrl);
          (item.videoContexts || []).forEach(markKey);
          (item.audioContexts || []).forEach(markKey);
        } else if (type === 'EXPORT') {
          // Export tasks are handled in a separate loop for size (via lookup) or via size field
          // but we still want to mark the key to avoid orphan detection
          exportTasks.push(item);
          if (item.data?.s3Key) markKey(item.data.s3Key);
          if (item.downloadUrl) markKey(item.downloadUrl);
        }
      }

      // Also mark names for projects that were fetched
      if (includeProjects) {
        // Names only: the summary list skips every project's cover and size scan.
        const allProjectsRes = await repository.getUserProjects(userId, 1, 100000, undefined, 'all', false, true);
        for (const p of allProjectsRes.items) {
          if (projectBreakdown[p.id]) {
            projectBreakdown[p.id].name = p.name;
          } else {
            // Ensure project is represented even if it has no items
            projectBreakdown[p.id] = { total: 0, album: 0, drafts: 0, workflow: 0, orphans: 0, name: p.name };
          }
        }
      }

      // Ultra HDR gain maps sit outside the project folders, under their own prefix.
      for (const [projectId, size] of gainMaps.album) {
        if (!projectBreakdown[projectId]) continue;
        projectBreakdown[projectId].album += size;
        projectBreakdown[projectId].total += size;
      }

      // Projects in the recycle bin count as the bin's, and their folders are not scanned for orphans.
      for (const projectId of binnedProjectIds) {
        const binned = projectBreakdown[projectId];
        if (!binned) continue;
        totalTrashSize += binned.total;
        delete projectBreakdown[projectId];
      }

      // 4. Scan S3 objects to find orphans (files in storage not referenced by any DB record)
      for (const obj of allObjects) {
        if (referencedKeys.has(obj.key)) continue; // Already accounted for via DB

        const size = obj.size || 0;

        // Assign orphan to its project folder if recognizable
        let matched = false;
        for (const projectId in projectBreakdown) {
          if (obj.key.startsWith(`${userId}/${projectId}/`)) {
            projectBreakdown[projectId].total += size;
            projectBreakdown[projectId].orphans += size;
            matched = true;
            break;
          }
        }
        // Truly unclassified files are ignored from total to avoid double-counting
        void matched;
      }

      // 5. Categorize Archives (Exports) via DB size field or S3 size lookup as fallback
      for (const task of exportTasks) {
        if (task.status === 'completed') {
          if (task.size != null && Number(task.size) > 0) {
            totalExportSize += Number(task.size);
          } else if (task.s3Key) {
            try {
              const size = await exportStorage.getSize(task.s3Key);
              if (size) totalExportSize += size;
            } catch (e) {
              console.warn(`Failed to get size for export ${task.id}:`, e);
            }
          }
        }
      }

      // 6. Aggregate final results
      const totalProjectsSize = Object.values(projectBreakdown).reduce((acc, p) => acc + p.total, 0);
      const totalAlbumSize = Object.values(projectBreakdown).reduce((acc, p) => acc + p.album, 0);
      const totalDraftsSize = Object.values(projectBreakdown).reduce((acc, p) => acc + p.drafts, 0);
      const totalWorkflowSize = Object.values(projectBreakdown).reduce((acc, p) => acc + p.workflow, 0);
      const totalOrphansSize = Object.values(projectBreakdown).reduce((acc, p) => acc + p.orphans, 0);

      const totalSize = totalProjectsSize + totalCampaignSize + totalLibrarySize + totalExportSize + totalTrashSize;

      return c.json({
        totalSize,
        limit: storageLimit,
        categories: [
          { id: 'projects', name: 'Projects', size: totalProjectsSize, subCategories: [
            { id: 'album', name: 'Album', size: totalAlbumSize },
            { id: 'workflow', name: 'Workflow', size: totalWorkflowSize },
            { id: 'orphans', name: 'Orphans', size: totalOrphansSize },
          ]},
          { id: 'libraries', name: 'Libraries', size: totalLibrarySize },
          { id: 'campaigns', name: 'Campaigns', size: totalCampaignSize },
          { id: 'archives', name: 'Archives (Exports)', size: totalExportSize },
          { id: 'trash', name: 'Recycle Bin', size: totalTrashSize },
        ],
        projects: includeProjects ? Object.entries(projectBreakdown).map(([id, stats]) => ({
          id,
          ...stats
        })).sort((a, b) => b.total - a.total) : []
      });
    } catch (e) {
      console.error('[GET /api/storage/analysis]', e);
      return c.json({ error: 'Failed to analyze storage' }, 500);
    }
  });

  return router;
}
