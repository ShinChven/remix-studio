import type { IRepository } from '../db/repository';
import type { S3Storage } from '../storage/s3-storage';
import type { ProjectEventPublisher } from '../live/project-live-hub';
import { isOwnStorageKey } from '../utils/storage-ownership';

/** What deleting a project needs from the queues and the export manager. */
export interface ProjectDeletionDeps {
  repository: IRepository;
  storage: S3Storage;
  exportManager: { removeTaskFiles(userId: string, taskId: string, s3Key?: string): Promise<void> };
  queueManager: {
    cancelRemoteTasks(userId: string, projectId: string): Promise<void>;
    dropQueuedProjectJobs(userId: string, projectId: string): number;
  };
  projectEvents?: ProjectEventPublisher;
}

export interface ProjectDeletion {
  /** Put a project in the recycle bin. False when there is no such project outside the bin. */
  moveToTrash(userId: string, projectId: string): Promise<boolean>;
  /** Delete a project for good, with its files and its album items in the bin. */
  deleteForever(userId: string, projectId: string): Promise<void>;
}

export function createProjectDeletion({ repository, storage, exportManager, queueManager, projectEvents }: ProjectDeletionDeps): ProjectDeletion {
  /**
   * Remove a project's export archives: the record first, so an export still
   * building sees it gone and stops, then every file in its folder. They are
   * built again on request, so a project in the bin does not keep them.
   */
  async function removeExports(userId: string, projectId: string, logTag: string) {
    try {
      const exports = await repository.getExportTasks(userId, projectId);
      for (const task of exports) {
        await repository.deleteExportTask(userId, task.id);
        try {
          await exportManager.removeTaskFiles(userId, task.id, task.s3Key);
        } catch (s3Err) {
          console.warn(`[${logTag}] Failed to delete export files for ${task.id}:`, s3Err);
        }
      }
    } catch (e) {
      console.warn(`[${logTag}] Failed to clean up exports for project ${projectId}:`, e);
    }
  }

  async function deleteKeys(userId: string, keys: string[], logTag: string) {
    for (const key of keys) {
      if (!isOwnStorageKey(userId, key)) continue;
      await storage.delete(key).catch((s3Err) => {
        console.warn(`[${logTag}] Failed to delete ${key}:`, s3Err);
      });
    }
  }

  return {
    async moveToTrash(userId, projectId) {
      // Queued jobs go back to drafts in the same step, so none starts for a project in the bin.
      if (!(await repository.moveProjectToTrash(userId, projectId))) return false;
      queueManager.dropQueuedProjectJobs(userId, projectId);
      // Generators that can stop a running task (Civitai refunds work that has
      // not started) are asked to; other running jobs finish into the album.
      await queueManager.cancelRemoteTasks(userId, projectId).catch((e) => {
        console.warn(`[ProjectTrash] Failed to cancel remote tasks for project ${projectId}:`, e);
      });
      await removeExports(userId, projectId, 'ProjectTrash');
      // Everywhere but the recycle bin, the project is gone.
      projectEvents?.notifyProjectChanged({ userId, projectId, reason: 'project.deleted' });
      return true;
    },

    async deleteForever(userId, projectId) {
      const safeProjectId = projectId.replace(/[^a-zA-Z0-9-_]/g, '_');
      const projectPrefix = `${userId}/${safeProjectId}/`;

      // 1. Every file in the project's folder: originals, optimized copies,
      //    thumbnails, and those of its album items in the bin.
      try {
        const objects = await storage.listObjects(projectPrefix);
        for (const key of objects) {
          await storage.delete(key);
        }
      } catch (s3Err) {
        console.warn(`[ProjectDelete] Failed to cleanup main storage for project ${projectId}:`, s3Err);
      }

      // 2. Export archives.
      await removeExports(userId, projectId, 'ProjectDelete');

      // 3. Stop running remote tasks that can be stopped, then delete the
      //    project, its album items in the bin, and the rows that cascade.
      queueManager.dropQueuedProjectJobs(userId, projectId);
      await queueManager.cancelRemoteTasks(userId, projectId).catch((e) => {
        console.warn(`[ProjectDelete] Failed to cancel remote tasks for project ${projectId}:`, e);
      });
      const hdrKeys = await repository.getHdrGainMapKeys(userId, { projectId }).catch((e) => {
        console.warn(`[ProjectDelete] Failed to list Ultra HDR gain maps for project ${projectId}:`, e);
        return [] as string[];
      });
      const binnedKeys = await repository.deleteProjectTrashItems(userId, projectId).catch((e) => {
        console.warn(`[ProjectDelete] Failed to remove the binned album items of project ${projectId}:`, e);
        return [] as string[];
      });
      await repository.deleteProject(userId, projectId);

      // 4. Ultra HDR gain maps live outside the project folder; the other keys
      //    of binned items were in it and are already gone.
      await deleteKeys(userId, [...new Set([...hdrKeys, ...binnedKeys.filter((key) => !key.startsWith(projectPrefix))])], 'ProjectDelete');
      projectEvents?.notifyProjectChanged({ userId, projectId, reason: 'project.deleted' });
    },
  };
}
