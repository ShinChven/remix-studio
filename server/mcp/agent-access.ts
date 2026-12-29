import {
  findBlockedAlbumIds,
  findBlockedCampaignIds,
  findBlockedLibraryIds,
  findBlockedProjectIds,
  findWorkflowLibraryIds,
} from '../services/agent-access';
import type { AssistantToolDefinition, ToolDependencies, ToolResult } from './tool-definitions';

/** Lets the caller tell a block from a missing record. */
export const AGENT_BLOCKED_CODE = 'agent_access_blocked';

/**
 * Tools that take a project id and work on the project itself, so a block on
 * only the album does not stop them. Any other tool given a project id is taken to
 * reach the album: a new tool is refused until it is listed here.
 */
export const ALBUM_FREE_TOOLS: ReadonlySet<string> = new Set([
  'get_project',
  'update_project',
  'update_project_hdr_settings',
  'get_project_job_counts',
  'clear_failed_jobs',
  'draft_jobs',
  'start_jobs',
  'list_project_notes',
  'get_project_note',
  'create_project_note',
  'update_project_note',
  'append_project_note',
  'delete_project_note',
]);

/** Every id an input holds under one of `names`, by itself or in a list, at any depth. */
export function idsInToolInput(input: unknown, names: readonly string[]): string[] {
  const ids = new Set<string>();
  const visit = (value: unknown, depth: number) => {
    if (depth > 4 || value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry, depth + 1);
      return;
    }
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (!names.includes(key)) {
        visit(entry, depth + 1);
        continue;
      }
      // Some tools trim the ids they are given, so an id counts without its padding.
      for (const id of Array.isArray(entry) ? entry : [entry]) if (typeof id === 'string' && id.trim()) ids.add(id.trim());
    }
  };
  visit(input, 0);
  return [...ids];
}

export function agentBlockedResult(what: string): ToolResult {
  return {
    text: JSON.stringify({
      error: `${what} is hidden from AI agents. Only the user can change that, in its settings in Remix Studio.`,
      code: AGENT_BLOCKED_CODE,
    }),
    isError: true,
  };
}

/**
 * Refuses a call that names a library, project, album or campaign the user blocked,
 * whichever input names it, before the tool itself runs. Tools that list
 * things or take storage keys leave blocked ones out themselves.
 */
export function withAgentAccess(tool: AssistantToolDefinition, { prisma }: Pick<ToolDependencies, 'prisma'>): AssistantToolDefinition {
  const handler = tool.handler;

  async function findBlock(userId: string, input: unknown): Promise<ToolResult | null> {
    const libraryIds = idsInToolInput(input, ['library_id', 'libraryId']);
    const projectIds = idsInToolInput(input, ['project_id', 'projectId']);
    const taskIds = idsInToolInput(input, ['task_id', 'taskId']);
    const campaignIds = idsInToolInput(input, ['campaign_id', 'campaignId']);
    const postIds = idsInToolInput(input, ['post_id', 'postId']);
    const batchIds = idsInToolInput(input, ['batchId']);

    if (taskIds.length > 0) {
      const tasks = await prisma.exportTask.findMany({ where: { id: { in: taskIds }, userId }, select: { projectId: true } });
      for (const task of tasks) if (task.projectId) projectIds.push(task.projectId);
    }
    const memberIds = idsInToolInput(input, ['projectIds', 'addProjectIds', 'removeProjectIds']);
    for (const id of await findBlockedProjectIds(prisma, userId, { projectIds: [...projectIds, ...memberIds], batchIds })) {
      return agentBlockedResult(`Project "${id}"`);
    }
    if (tool.name === 'delete_project_group') {
      // Disbanding a group takes every project out of it.
      const held = await findBlockedProjectIds(prisma, userId, { groupIds: idsInToolInput(input, ['groupId']) });
      if (held.size > 0) return agentBlockedResult('A project in this group');
    }

    const blockedLibraries = await findBlockedLibraryIds(prisma, userId, libraryIds);
    if (blockedLibraries.size > 0 && tool.name === 'update_project') {
      // Steps the workflow already has can be carried forward, or the agent could not edit the rest of it.
      for (const projectId of projectIds) {
        for (const id of await findWorkflowLibraryIds(prisma, userId, projectId)) blockedLibraries.delete(id);
      }
    }
    for (const id of blockedLibraries) return agentBlockedResult(`Library "${id}"`);

    if (tool.name === 'draft_jobs') {
      // Drafts are written out of the library's items and shown to the caller.
      for (const projectId of projectIds) {
        const used = await findWorkflowLibraryIds(prisma, userId, projectId, { enabledOnly: true });
        for (const id of await findBlockedLibraryIds(prisma, userId, used)) {
          return agentBlockedResult(`Library "${id}", which this project's workflow uses,`);
        }
      }
    }

    if (!ALBUM_FREE_TOOLS.has(tool.name)) {
      for (const id of await findBlockedAlbumIds(prisma, userId, projectIds)) return agentBlockedResult(`The album of project "${id}"`);
    }

    for (const id of await findBlockedCampaignIds(prisma, userId, { campaignIds, postIds })) return agentBlockedResult(`Campaign "${id}"`);
    return null;
  }

  return {
    ...tool,
    handler: async (userId, input, context) => (await findBlock(userId, input)) ?? handler(userId, input, context),
  };
}
