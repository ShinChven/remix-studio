import { Hono } from 'hono';
import { authMiddleware, type JwtPayload } from '../auth/auth';
import type { IRepository } from '../db/repository';
import {
  ProjectGroupNameConflictError,
  ProjectGroupNotFoundError,
  ProjectGroupValidationError,
} from '../db/project-group-repository';
import type { S3Storage } from '../storage/s3-storage';
import { stripToKey } from '../utils/storage-keys';
import type { LiveEventPublisher } from '../live/user-live-hub';
import type { ProjectEventPublisher } from '../live/project-live-hub';
import type { ProjectGroup } from '../../src/types';

type Variables = { user: JwtPayload };

async function presignGroupCovers(group: ProjectGroup, storage: S3Storage): Promise<ProjectGroup> {
  const bucket = storage.getBucketName();
  const covers = await Promise.all(
    group.covers.map(async (cover) => {
      if (!cover.coverUrl || cover.coverUrl.startsWith('data:')) return cover;
      if (!cover.coverUrl.startsWith('http')) {
        return { ...cover, coverUrl: await storage.getPresignedUrl(cover.coverUrl) };
      }
      const key = stripToKey(cover.coverUrl, bucket);
      if (key && key !== cover.coverUrl) {
        return { ...cover, coverUrl: await storage.getPresignedUrl(key) };
      }
      return cover;
    }),
  );
  return { ...group, covers };
}

function handleGroupError(c: any, error: unknown, logTag: string) {
  if (error instanceof ProjectGroupNameConflictError) {
    return c.json({ error: error.message, code: error.code }, 409);
  }
  if (error instanceof ProjectGroupNotFoundError) {
    return c.json({ error: error.message, code: error.code }, 404);
  }
  if (error instanceof ProjectGroupValidationError) {
    return c.json({ error: error.message, code: error.code }, 400);
  }
  console.error(`[${logTag}]`, error);
  return c.json({ error: 'Project group request failed' }, 500);
}

export function createProjectGroupsRouter(
  repository: IRepository,
  storage: S3Storage,
  liveEvents?: LiveEventPublisher,
  projectEvents?: ProjectEventPublisher,
) {
  const router = new Hono<{ Variables: Variables }>();

  router.get('/api/project-groups', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const page = parseInt(c.req.query('page') || '1', 10) || 1;
      const limit = parseInt(c.req.query('limit') || '24', 10) || 24;
      const q = c.req.query('q');
      const result = await repository.listProjectGroups(user.userId, { page, limit, q });
      const items = await Promise.all(result.items.map((g) => presignGroupCovers(g, storage)));
      return c.json({ ...result, items });
    } catch (error) {
      return handleGroupError(c, error, 'GET /api/project-groups');
    }
  });

  router.post('/api/project-groups', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const body = await c.req.json().catch(() => ({}));
      const group = await repository.createProjectGroup(user.userId, {
        name: body?.name,
        description: body?.description,
        projectIds: body?.projectIds,
      });
      liveEvents?.publishChange(user.userId, { resource: 'project_group', action: 'created', id: group.id });
      for (const projectId of group.projectIds ?? []) {
        projectEvents?.notifyProjectChanged({ userId: user.userId, projectId, reason: 'project.updated' });
      }
      return c.json(await presignGroupCovers(group, storage), 201);
    } catch (error) {
      return handleGroupError(c, error, 'POST /api/project-groups');
    }
  });

  router.get('/api/project-groups/:id', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const groupId = c.req.param('id');
      const group = await repository.getProjectGroup(user.userId, groupId);
      if (!group) return c.json({ error: 'Project group not found', code: 'group_not_found' }, 404);
      return c.json(await presignGroupCovers(group, storage));
    } catch (error) {
      return handleGroupError(c, error, 'GET /api/project-groups/:id');
    }
  });

  router.patch('/api/project-groups/:id', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const groupId = c.req.param('id');
      const body = await c.req.json().catch(() => ({}));
      const { group, affectedProjectIds } = await repository.updateProjectGroup(user.userId, groupId, {
        name: body?.name,
        description: body?.description,
        addProjectIds: body?.addProjectIds,
        removeProjectIds: body?.removeProjectIds,
        setProjectIds: body?.setProjectIds,
      });
      liveEvents?.publishChange(user.userId, { resource: 'project_group', action: 'updated', id: group.id });
      for (const projectId of affectedProjectIds) {
        projectEvents?.notifyProjectChanged({ userId: user.userId, projectId, reason: 'project.updated' });
      }
      return c.json(await presignGroupCovers(group, storage));
    } catch (error) {
      return handleGroupError(c, error, 'PATCH /api/project-groups/:id');
    }
  });

  router.delete('/api/project-groups/:id', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const groupId = c.req.param('id');
      const { affectedProjects, affectedProjectIds } = await repository.deleteProjectGroup(user.userId, groupId);
      liveEvents?.publishChange(user.userId, { resource: 'project_group', action: 'deleted', id: groupId });
      for (const projectId of affectedProjectIds) {
        projectEvents?.notifyProjectChanged({ userId: user.userId, projectId, reason: 'project.updated' });
      }
      return c.json({ success: true, affectedProjects });
    } catch (error) {
      return handleGroupError(c, error, 'DELETE /api/project-groups/:id');
    }
  });

  return router;
}
