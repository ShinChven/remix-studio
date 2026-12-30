import { z } from 'zod';
import {
  ProjectGroupNameConflictError,
  ProjectGroupNotFoundError,
  ProjectGroupValidationError,
} from '../db/project-group-repository';
import { findBlockedProjectIds } from '../services/agent-access';
import { createAppUrlBuilder } from './app-urls';
import type { AssistantToolDefinition, ToolDependencies } from './tool-definitions';

function errorResult(error: unknown, fallback: string) {
  if (
    error instanceof ProjectGroupNameConflictError ||
    error instanceof ProjectGroupNotFoundError ||
    error instanceof ProjectGroupValidationError
  ) {
    return { text: JSON.stringify({ error: error.message, code: error.code }), isError: true };
  }
  console.error(`[MCP project-group] ${fallback}:`, error);
  return { text: JSON.stringify({ error: fallback }), isError: true };
}

export function createProjectGroupTools(deps: ToolDependencies): AssistantToolDefinition[] {
  const { repository, prisma, projectEvents, liveEvents, appBaseUrl } = deps;
  const appUrls = createAppUrlBuilder(appBaseUrl);

  return [
    {
      name: 'list_project_groups',
      title: 'List Project Groups',
      description: 'List project groups for the authenticated user, with active/archived project counts, project type counts, total storage size, and the URL that opens each group filtered in Remix Studio.',
      inputSchema: {
        q: z.string().max(200).optional().describe('Optional search query matching group name or description'),
        page: z.number().int().min(1).default(1).describe('Page number (default 1)'),
        limit: z.number().int().min(1).max(100).default(24).describe('Items per page (default 24)'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      category: 'read',
      handler: async (userId, input) => {
        const { q, page, limit } = input as { q?: string; page: number; limit: number };
        const result = await repository.listProjectGroups(userId, { page, limit, q, excludeAgentBlocked: true });
        const payload = {
          groups: result.items.map((g) => ({
            id: g.id,
            name: g.name,
            description: g.description ?? null,
            projectCount: g.projectCount,
            activeProjectCount: g.activeProjectCount,
            archivedProjectCount: g.archivedProjectCount,
            typeCounts: g.typeCounts,
            totalSize: g.totalSize,
            url: appUrls.projectsByGroup(g.id),
            createdAt: g.createdAt,
            updatedAt: g.updatedAt,
          })),
          total: result.total,
          page: result.page,
          pages: result.pages,
        };
        return { text: JSON.stringify(payload, null, 2), structuredContent: payload };
      },
    },
    {
      name: 'create_project_group',
      title: 'Create Project Group',
      description: 'Create a single-membership project group (container for binding related projects, e.g., audio + image + video) and optionally assign existing projects to it. Group names are unique per user (case-insensitive).',
      inputSchema: {
        name: z.string().min(1).max(80).describe('Unique group display name (case-insensitive per user)'),
        description: z.string().max(2000).optional().describe('Optional description for the group'),
        projectIds: z.array(z.string().min(1)).optional().describe('Optional existing project IDs to assign to this group'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      category: 'mutate',
      handler: async (userId, input) => {
        const { name, description, projectIds } = input as { name: string; description?: string; projectIds?: string[] };
        try {
          const group = await repository.createProjectGroup(userId, { name, description, projectIds });
          liveEvents?.publishChange(userId, { resource: 'project_group', action: 'created', id: group.id });
          for (const projectId of group.projectIds ?? []) {
            projectEvents?.notifyProjectChanged({ userId, projectId, reason: 'project.updated' });
          }
          const payload = {
            id: group.id,
            name: group.name,
            description: group.description ?? null,
            projectIds: group.projectIds ?? [],
            projectCount: group.projectCount,
            url: appUrls.projectsByGroup(group.id),
          };
          return { text: JSON.stringify(payload, null, 2), structuredContent: payload };
        } catch (error) {
          return errorResult(error, 'Failed to create project group');
        }
      },
    },
    {
      name: 'update_project_group',
      title: 'Update Project Group',
      description: 'Rename/update a project group or incrementally add/remove projects. Uses incremental addProjectIds and removeProjectIds so existing members are never accidentally removed.',
      inputSchema: {
        groupId: z.string().min(1).describe('The project group ID to update'),
        name: z.string().min(1).max(80).optional().describe('New unique group name'),
        description: z.string().max(2000).optional().describe('New description, or pass an empty string to clear.'),
        addProjectIds: z.array(z.string().min(1)).optional().describe('Project IDs to assign to this group'),
        removeProjectIds: z.array(z.string().min(1)).optional().describe('Project IDs to remove from this group (they become ungrouped, never deleted)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      category: 'mutate',
      handler: async (userId, input) => {
        const { groupId, name, description, addProjectIds, removeProjectIds } = input as {
          groupId: string;
          name?: string;
          description?: string;
          addProjectIds?: string[];
          removeProjectIds?: string[];
        };
        try {
          const { group, affectedProjectIds } = await repository.updateProjectGroup(userId, groupId, {
            name,
            description,
            addProjectIds,
            removeProjectIds,
          });
          liveEvents?.publishChange(userId, { resource: 'project_group', action: 'updated', id: group.id });
          for (const projectId of affectedProjectIds) {
            projectEvents?.notifyProjectChanged({ userId, projectId, reason: 'project.updated' });
          }
          const hidden = await findBlockedProjectIds(prisma, userId, { projectIds: group.projectIds ?? [] });
          const projectIds = (group.projectIds ?? []).filter((id) => !hidden.has(id));
          const payload = {
            id: group.id,
            name: group.name,
            description: group.description ?? null,
            projectIds,
            projectCount: projectIds.length,
            url: appUrls.projectsByGroup(group.id),
          };
          return { text: JSON.stringify(payload, null, 2), structuredContent: payload };
        } catch (error) {
          return errorResult(error, 'Failed to update project group');
        }
      },
    },
    {
      name: 'delete_project_group',
      title: 'Delete Project Group',
      description: 'Disband a project group. Projects inside the group are NOT deleted — they simply become ungrouped.',
      inputSchema: {
        groupId: z.string().min(1).describe('The project group ID to disband'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      category: 'destructive',
      requiresConfirmation: true,
      handler: async (userId, input) => {
        const { groupId } = input as { groupId: string };
        try {
          const { affectedProjects, affectedProjectIds } = await repository.deleteProjectGroup(userId, groupId);
          liveEvents?.publishChange(userId, { resource: 'project_group', action: 'deleted', id: groupId });
          for (const projectId of affectedProjectIds) {
            projectEvents?.notifyProjectChanged({ userId, projectId, reason: 'project.updated' });
          }
          const payload = { success: true, groupId, affectedProjects };
          return { text: JSON.stringify(payload, null, 2), structuredContent: payload };
        } catch (error) {
          return errorResult(error, 'Failed to delete project group');
        }
      },
    },
  ];
}
