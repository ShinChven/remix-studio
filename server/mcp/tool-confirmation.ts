import crypto from 'crypto';
import { z } from 'zod';
import type { AssistantToolDefinition, ToolResult } from './tool-definitions';
import { toFilenamePrefix, trimPrefix } from '../services/album-rename';

const CONFIRMATION_FIELD_DESCRIPTIONS = {
  confirmed:
    'Set to true only after the user explicitly approves this exact action. When false or omitted, the server returns a confirmation preview without executing the tool.',
  confirmationHash:
    'Echo back the confirmationHash returned by the preview call. The server verifies it matches the exact normalized arguments before executing the tool.',
} as const;

export const MCP_CONFIRMATION_CONTROL_FIELDS = {
  confirmed: z.boolean().optional().describe(CONFIRMATION_FIELD_DESCRIPTIONS.confirmed),
  confirmationHash: z.string().min(1).optional().describe(CONFIRMATION_FIELD_DESCRIPTIONS.confirmationHash),
} satisfies z.ZodRawShape;

type ConfirmableTool = Pick<
  AssistantToolDefinition,
  'name' | 'title' | 'category' | 'annotations' | 'inputSchema' | 'requiresConfirmation'
>;

type ExternalResolution =
  | { kind: 'execute'; input: unknown }
  | { kind: 'return'; result: ToolResult };

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`).join(',')}}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stripConfirmationFields(value: unknown): unknown {
  if (!isPlainObject(value)) return value;
  const { confirmed: _confirmed, confirmationHash: _confirmationHash, ...rest } = value;
  return rest;
}

function confirmationHashFor(toolName: string, args: unknown): string {
  const normalized = stableStringify(args);
  return crypto.createHash('sha256').update(`${toolName}\x00${normalized}`).digest('hex');
}

/** How a watermarking tool call's watermark reads in its confirmation, after `with` / `without`. */
function watermarkNote(args: Record<string, unknown>, defaultMode: 'saved' | 'none'): string {
  const settings = (args.watermarkSettings ?? args.watermark_settings) as { text?: unknown } | undefined;
  if (settings && typeof settings === 'object') return `with the watermark "${String(settings.text ?? '')}"`;
  const mode = args.watermark === 'saved' || args.watermark === 'none' ? args.watermark : defaultMode;
  return mode === 'saved' ? 'with the saved post watermark' : 'without a watermark';
}

export function summarizeToolEffect(
  tool: Pick<AssistantToolDefinition, 'name' | 'title' | 'category'>,
  args: unknown,
  labels?: Record<string, string>,
): string {
  const objectArgs = isPlainObject(args) ? args : {};

  const getLabel = (id: string | unknown, type: string) => {
    if (typeof id !== 'string') return '';
    const label = labels?.[id];
    return label ? `'${label}'` : `ID "${id}"`;
  };

  switch (tool.name) {
    case 'create_provider': {
      const endpoint = typeof objectArgs.apiUrl === 'string' && objectArgs.apiUrl.trim() ? ` (${objectArgs.apiUrl.trim()})` : '';
      const modelCount = isPlainObject(objectArgs.modelSettings) ? Object.keys(objectArgs.modelSettings).length : 0;
      const modelNote = modelCount > 0 ? ` with ${modelCount} model setting${modelCount === 1 ? '' : 's'}` : '';
      return `Create ${String(objectArgs.type ?? '')} provider "${String(objectArgs.name ?? '')}"${endpoint}${modelNote} without credentials. You will add the API key in the UI afterward.`;
    }
    case 'update_provider': {
      const fields = ['name', 'apiUrl', 'concurrency', 'modelSettings', 'customModels'].filter((key) =>
        Object.prototype.hasOwnProperty.call(objectArgs, key),
      );
      return `Update provider ${getLabel(objectArgs.providerId, 'provider')}${fields.length ? ` (${fields.join(', ')})` : ''}. Credentials are never modified by agent tools.`;
    }
    case 'create_library':
      return `Create a ${String(objectArgs.type ?? 'text')} library named "${String(objectArgs.name ?? '')}".`;
    case 'update_library': {
      const fields = ['name', 'description'].filter((key) => Object.prototype.hasOwnProperty.call(objectArgs, key));
      return `Update library ${getLabel(objectArgs.library_id, 'library')}${fields.length ? ` (${fields.join(', ')})` : ''}.`;
    }
    case 'create_prompt':
      return `Create one prompt in library ${getLabel(objectArgs.library_id, 'library')}.`;
    case 'batch_create_prompts': {
      const count = Array.isArray(objectArgs.items) ? objectArgs.items.length : 0;
      return `Create ${count} prompt${count === 1 ? '' : 's'} in library ${getLabel(objectArgs.library_id, 'library')}.`;
    }
    case 'update_prompt': {
      const fields = ['content', 'title', 'tags'].filter((key) => Object.prototype.hasOwnProperty.call(objectArgs, key));
      return `Update prompt ${getLabel(objectArgs.item_id, 'prompt')} in library ${getLabel(objectArgs.library_id, 'library')}${fields.length ? ` (${fields.join(', ')})` : ''}.`;
    }
    case 'delete_library_items': {
      const count = Array.isArray(objectArgs.item_ids) ? new Set(objectArgs.item_ids).size : 0;
      return `Move ${count} item${count === 1 ? '' : 's'} from library ${getLabel(objectArgs.library_id, 'library')} to the Recycle Bin.`;
    }
    case 'update_library_item': {
      const fields = ['title', 'tags', 'content'].filter((key) => Object.prototype.hasOwnProperty.call(objectArgs, key));
      return `Update item ${getLabel(objectArgs.item_id, 'item')} in library ${getLabel(objectArgs.library_id, 'library')}${fields.length ? ` (${fields.join(', ')})` : ''}.`;
    }
    case 'batch_update_library_items': {
      const updates = Array.isArray(objectArgs.updates) ? objectArgs.updates : [];
      const fields = ['title', 'tags', 'content'].filter((key) =>
        updates.some((upd) => isPlainObject(upd) && Object.prototype.hasOwnProperty.call(upd, key)),
      );
      return `Update ${updates.length} item${updates.length === 1 ? '' : 's'} in library ${getLabel(objectArgs.library_id, 'library')}${fields.length ? ` (${fields.join(', ')})` : ''}.`;
    }
    case 'create_skill':
      return `Create assistant skill "${String(objectArgs.title ?? '')}".`;
    case 'update_skill': {
      const fields = ['title', 'content'].filter((key) => Object.prototype.hasOwnProperty.call(objectArgs, key));
      return `Update assistant skill ${getLabel(objectArgs.skill_id, 'skill')}${fields.length ? ` (${fields.join(', ')})` : ''}.`;
    }
    case 'delete_skill':
      return `Permanently delete assistant skill ${getLabel(objectArgs.skill_id, 'skill')}.`;
    case 'save_memory': {
      const content = String(objectArgs.content ?? '');
      return typeof objectArgs.memory_id === 'string' ? `Change a saved memory to "${content}".` : `Remember "${content}" in every chat.`;
    }
    case 'delete_memory':
      return `Permanently forget the memory ${getLabel(objectArgs.memory_id, 'memory')}.`;
    case 'create_project_note': {
      const title = typeof objectArgs.title === 'string' && objectArgs.title.trim() ? `"${objectArgs.title.trim()}"` : 'an untitled note';
      return `Create note ${title} in project ${getLabel(objectArgs.projectId, 'project')}.`;
    }
    case 'update_project_note':
      return `Update note ${getLabel(objectArgs.noteId, 'note')} in project ${getLabel(objectArgs.projectId, 'project')}.`;
    case 'append_project_note':
      return `Append content to note ${getLabel(objectArgs.noteId, 'note')} in project ${getLabel(objectArgs.projectId, 'project')}.`;
    case 'delete_project_note':
      return `Permanently delete note ${getLabel(objectArgs.noteId, 'note')} from project ${getLabel(objectArgs.projectId, 'project')}.`;
    case 'create_project_group': {
      const count = Array.isArray(objectArgs.projectIds) ? objectArgs.projectIds.length : 0;
      return count > 0
        ? `Create project group "${String(objectArgs.name ?? '')}" and assign ${count} project${count === 1 ? '' : 's'} to it.`
        : `Create project group "${String(objectArgs.name ?? '')}".`;
    }
    case 'update_project_group': {
      const parts: string[] = [];
      if (objectArgs.name !== undefined) parts.push(`rename to "${String(objectArgs.name)}"`);
      if (objectArgs.description !== undefined) parts.push('update description');
      if (Array.isArray(objectArgs.addProjectIds) && objectArgs.addProjectIds.length > 0) parts.push(`add ${objectArgs.addProjectIds.length} project(s)`);
      if (Array.isArray(objectArgs.removeProjectIds) && objectArgs.removeProjectIds.length > 0) parts.push(`remove ${objectArgs.removeProjectIds.length} project(s)`);
      return `Update project group ${getLabel(objectArgs.groupId, 'group')}${parts.length ? ` (${parts.join(', ')})` : ''}.`;
    }
    case 'delete_project_group':
      return `Disband project group ${getLabel(objectArgs.groupId, 'group')}. Projects inside it will NOT be deleted and will become ungrouped.`;
    case 'create_project_with_workflow': {
      const workflowCount = Array.isArray(objectArgs.workflowItems) ? objectArgs.workflowItems.length : 0;
      return `Create a ${String(objectArgs.type ?? 'new')} project named "${String(objectArgs.name ?? '')}" with ${workflowCount} workflow item${workflowCount === 1 ? '' : 's'}.`;
    }
    case 'update_project': {
      const workflowCount = Array.isArray(objectArgs.workflowItems) ? objectArgs.workflowItems.length : null;
      return workflowCount == null
        ? `Update project ${getLabel(objectArgs.projectId, 'project')}.`
        : `Update project ${getLabel(objectArgs.projectId, 'project')} and replace its workflow with ${workflowCount} item${workflowCount === 1 ? '' : 's'}. Existing workflow items not included in this replacement will be removed.`;
    }
    case 'draft_jobs': {
      const count = typeof objectArgs.count === 'number' ? objectArgs.count : 0;
      return `Stage ${count} draft job${count === 1 ? '' : 's'} on project ${getLabel(objectArgs.projectId, 'project')}. Drafts do not run until they are started.`;
    }
    case 'start_jobs': {
      const count = typeof objectArgs.count === 'number' ? objectArgs.count : null;
      return count == null
        ? `Start every draft job on project ${getLabel(objectArgs.projectId, 'project')}. This runs generation and spends provider credits.`
        : `Start ${count} draft job${count === 1 ? '' : 's'} on project ${getLabel(objectArgs.projectId, 'project')}. This runs generation and spends provider credits.`;
    }
    case 'clear_failed_jobs': {
      const suffix = 'Cleared failures are deleted for good and can no longer be retried.';
      if (typeof objectArgs.projectId === 'string' && objectArgs.projectId) {
        return `Delete every failed job on project ${getLabel(objectArgs.projectId, 'project')}. ${suffix}`;
      }
      if (typeof objectArgs.providerId === 'string' && objectArgs.providerId) {
        return `Delete every failed job on provider queue ${getLabel(objectArgs.providerId, 'provider')}. ${suffix}`;
      }
      return `Delete every failed job in the queue, across all projects and providers. ${suffix}`;
    }
    case 'export_project':
      return typeof objectArgs.task_id === 'string' && objectArgs.task_id
        ? `Check on export ${String(objectArgs.task_id)}.`
        : `Export project ${getLabel(objectArgs.project_id, 'project')} as a portable .zip bundle.`;
    case 'tag_album_items': {
      const asTags = (value: unknown) => (Array.isArray(value) ? value.map(String) : null);
      const add = asTags(objectArgs.add);
      const remove = asTags(objectArgs.remove);
      const replace = asTags(objectArgs.replace);
      const itemIds = Array.isArray(objectArgs.item_ids) ? objectArgs.item_ids : null;
      const filterTags = asTags(objectArgs.filter_tags);
      const scope = objectArgs.all_items === true
        ? filterTags && filterTags.length > 0
          ? `every album item tagged ${filterTags.map((tag) => `"${tag}"`).join(', ')}`
          : 'every album item'
        : `${itemIds?.length ?? 0} album item${itemIds?.length === 1 ? '' : 's'}`;
      const project = `project ${getLabel(objectArgs.project_id, 'project')}`;
      if (replace) {
        return replace.length === 0
          ? `Clear all tags from ${scope} on ${project}.`
          : `Replace the tags on ${scope} on ${project} with ${replace.map((tag) => `"${tag}"`).join(', ')}. Any other tags on those items are removed.`;
      }
      if (remove) {
        return `Remove the tags ${remove.map((tag) => `"${tag}"`).join(', ')} from ${scope} on ${project}.`;
      }
      return `Add the tags ${(add ?? []).map((tag) => `"${tag}"`).join(', ')} to ${scope} on ${project}.`;
    }
    case 'rename_album_items': {
      const project = `project ${getLabel(objectArgs.project_id, 'project')}`;
      const updates = Array.isArray(objectArgs.updates) ? objectArgs.updates : null;
      if (updates && updates.length > 0) {
        return `Rename ${updates.length} album item${updates.length === 1 ? '' : 's'} on ${project}.`;
      }
      const itemIds = Array.isArray(objectArgs.item_ids) ? objectArgs.item_ids : null;
      const filtered = (Array.isArray(objectArgs.filter_tags) && objectArgs.filter_tags.length > 0)
        || (Array.isArray(objectArgs.aspect_ratios) && objectArgs.aspect_ratios.length > 0);
      const scope = objectArgs.all_items === true
        ? filtered ? 'every album item matching the filters' : 'every album item'
        : `${itemIds?.length ?? 0} album item${itemIds?.length === 1 ? '' : 's'}`;
      // Matching takes the old prefix as typed; written names carry the new one
      // reduced to the characters file names keep.
      const oldPrefix = typeof objectArgs.old_prefix === 'string' ? trimPrefix(objectArgs.old_prefix) : '';
      const newPrefix = typeof objectArgs.new_prefix === 'string' ? toFilenamePrefix(objectArgs.new_prefix) : '';
      const projectPrefix = typeof objectArgs.new_prefix === 'string' ? trimPrefix(objectArgs.new_prefix) : '';
      const projectPrefixNote = objectArgs.update_project_prefix !== true
        ? ''
        : projectPrefix
          ? ` Also set the project prefix to "${projectPrefix}".`
          : ' Also clear the project prefix.';
      if (oldPrefix && newPrefix) {
        return `Replace filename prefix "${oldPrefix}" with "${newPrefix}" on ${scope} on ${project}.${projectPrefixNote}`;
      }
      if (oldPrefix) {
        return `Remove filename prefix "${oldPrefix}" from ${scope} on ${project}.${projectPrefixNote}`;
      }
      return `Prepend filename prefix "${newPrefix}" to ${scope} on ${project}.${projectPrefixNote}`;
    }
    case 'export_project_album': {
      if (typeof objectArgs.task_id === 'string' && objectArgs.task_id) {
        return `Check on export ${String(objectArgs.task_id)}.`;
      }
      const itemIds = Array.isArray(objectArgs.item_ids) ? objectArgs.item_ids : null;
      const scope = itemIds ? `${itemIds.length} selected item${itemIds.length === 1 ? '' : 's'}` : 'every item';
      const watermark = watermarkNote(objectArgs, 'none');
      const hdrNote = objectArgs.include_ultra_hdr === true
        ? ' as Ultra HDR'
        : objectArgs.include_ultra_hdr === false
          ? ' without Ultra HDR'
          : '';
      const maxDimNote = typeof objectArgs.max_dimension === 'number' && watermark !== 'without a watermark'
        ? `, max ${objectArgs.max_dimension}px`
        : '';
      return `Export ${scope} from the album of project ${getLabel(objectArgs.project_id, 'project')} as a .zip${hdrNote}${watermark === 'without a watermark' ? '' : `, ${watermark}`}${maxDimNote}.`;
    }
    case 'create_campaign':
      return `Create campaign named "${String(objectArgs.name ?? '')}".`;
    case 'update_campaign': {
      const fields = ['name', 'description', 'status', 'socialAccountIds'].filter((key) => Object.prototype.hasOwnProperty.call(objectArgs, key));
      return `Update campaign ${getLabel(objectArgs.campaignId, 'campaign')}${fields.length ? ` (${fields.join(', ')})` : ''}.`;
    }
    case 'create_post':
      return `Create a post in campaign ${getLabel(objectArgs.campaignId, 'campaign')}.`;
    case 'update_post': {
      const fields = ['textContent', 'aiGenerated', 'tags', 'scheduledAt', 'status'].filter((key) => Object.prototype.hasOwnProperty.call(objectArgs, key));
      return `Update post ${getLabel(objectArgs.postId, 'post')}${fields.length ? ` (${fields.join(', ')})` : ''}.`;
    }
    case 'update_post_text':
      return `Update text for post ${getLabel(objectArgs.postId, 'post')}.`;
    case 'add_media_to_post': {
      const source = objectArgs.source as { projectId?: unknown; libraryId?: unknown; itemId?: unknown } | undefined;
      const what = typeof objectArgs.uploadId === 'string' && objectArgs.uploadId
        ? `uploaded file ${String(objectArgs.uploadId)}`
        : source && typeof source === 'object'
          ? `${source.libraryId ? 'library' : 'album'} item ${String(source.itemId ?? '')}`
          : 'media';
      return `Add ${what} to post ${getLabel(objectArgs.postId, 'post')}, ${watermarkNote(objectArgs, 'saved')}.`;
    }
    case 'add_files_to_library': {
      const count = Array.isArray(objectArgs.files) ? objectArgs.files.length : 0;
      return `Add ${count} uploaded file${count === 1 ? '' : 's'} to library ${getLabel(objectArgs.library_id, 'library')}.`;
    }
    case 'create_posts_from_files': {
      const count = Array.isArray(objectArgs.files) ? objectArgs.files.length : 0;
      return `Create ${count} draft post${count === 1 ? '' : 's'} in campaign ${getLabel(objectArgs.campaignId, 'campaign')}, one per uploaded file, with the post watermark applied.`;
    }
    case 'create_posts_from_album_items': {
      if (typeof objectArgs.taskId === 'string' && objectArgs.taskId) {
        return `Check on post batch ${String(objectArgs.taskId)}.`;
      }
      const posts = Array.isArray(objectArgs.posts) ? objectArgs.posts : [];
      const mediaCount = posts.reduce((sum: number, post: any) => sum + (Array.isArray(post?.media) ? post.media.length : 0), 0);
      return `Create ${posts.length} draft post${posts.length === 1 ? '' : 's'} (${mediaCount} media item${mediaCount === 1 ? '' : 's'} in all) in campaign ${getLabel(objectArgs.campaignId, 'campaign')}, ${watermarkNote(objectArgs, 'saved')}.`;
    }
    case 'schedule_post':
      return `Schedule post ${getLabel(objectArgs.postId, 'post')}.`;
    default:
      return tool.category === 'destructive'
        ? `Run destructive tool "${tool.title}".`
        : `Run write tool "${tool.title}".`;
  }
}

function confirmationPreview(tool: ConfirmableTool, normalizedArgs: unknown): ToolResult {
  const confirmationHash = confirmationHashFor(tool.name, normalizedArgs);
  const payload = {
    requiresConfirmation: true,
    confirmationLevel: tool.category === 'destructive' ? 'destructive' : 'write',
    tool: {
      name: tool.name,
      title: tool.title,
      category: tool.category,
    },
    summary: summarizeToolEffect(tool, normalizedArgs),
    normalizedArguments: normalizedArgs,
    confirmationHash,
    message:
      `Review this action with the user. To execute it, re-call ${tool.name} with the exact same arguments plus confirmed: true and the returned confirmationHash.`,
  };

  return {
    text: JSON.stringify(payload, null, 2),
    structuredContent: payload,
  };
}

function confirmationError(message: string): ToolResult {
  return {
    text: JSON.stringify({ error: message }),
    structuredContent: { error: message },
    isError: true,
  };
}

export function toolRequiresConfirmation(tool: ConfirmableTool): boolean {
  if (typeof tool.requiresConfirmation === 'boolean') return tool.requiresConfirmation;
  return tool.category !== 'read' || tool.annotations.readOnlyHint === false;
}

export function getTransportInputSchema(tool: ConfirmableTool): z.ZodRawShape {
  if (!toolRequiresConfirmation(tool)) return tool.inputSchema;
  return {
    ...tool.inputSchema,
    ...MCP_CONFIRMATION_CONTROL_FIELDS,
  };
}

export function resolveExternalToolCall(tool: ConfirmableTool, input: unknown): ExternalResolution {
  const normalizedArgs = stripConfirmationFields(input);
  if (!toolRequiresConfirmation(tool)) {
    return { kind: 'execute', input: normalizedArgs };
  }

  const rawInput = isPlainObject(input) ? input : {};
  const confirmed = rawInput.confirmed === true;
  const providedHash =
    typeof rawInput.confirmationHash === 'string' && rawInput.confirmationHash.trim()
      ? rawInput.confirmationHash.trim()
      : null;

  if (!confirmed) {
    return { kind: 'return', result: confirmationPreview(tool, normalizedArgs) };
  }

  if (!providedHash) {
    return {
      kind: 'return',
      result: confirmationError(
        `Tool ${tool.name} requires a confirmationHash from a prior preview call before it can execute.`,
      ),
    };
  }

  const expectedHash = confirmationHashFor(tool.name, normalizedArgs);
  if (providedHash !== expectedHash) {
    return {
      kind: 'return',
      result: confirmationError(
        `Tool ${tool.name} confirmationHash did not match the supplied arguments. Re-run the preview step and confirm the exact same arguments.`,
      ),
    };
  }

  return { kind: 'execute', input: normalizedArgs };
}
