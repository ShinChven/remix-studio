import { z } from 'zod';
import { ProjectNoteNotFoundError, ProjectNoteValidationError } from '../db/project-note-repository';
import { resourceRef } from '../../src/lib/resource-ref';
import { createAppUrlBuilder } from './app-urls';
import type { AssistantToolDefinition, ToolDependencies } from './tool-definitions';

function noteError(error: unknown, fallback: string) {
  if (error instanceof ProjectNoteNotFoundError || error instanceof ProjectNoteValidationError) {
    return { text: JSON.stringify({ error: error.message, code: error.code }), isError: true };
  }
  if ((error as any)?.code === 'project_not_found') {
    return { text: JSON.stringify({ error: 'Project not found' }), isError: true };
  }
  console.error(`[MCP project-note] ${fallback}:`, error);
  return { text: JSON.stringify({ error: fallback }), isError: true };
}

export function createProjectNoteTools(deps: ToolDependencies): AssistantToolDefinition[] {
  const { repository, projectEvents, appBaseUrl } = deps;
  const appUrls = createAppUrlBuilder(appBaseUrl);
  const actorSource = deps.actorSource ?? 'mcp';

  return [
    {
      name: 'list_project_notes',
      title: 'List Project Notes',
      description: 'List multi-entry Markdown notes/logs for a project (creative concepts, workflow recipes, used assets, experiments). Pinned notes appear first.',
      inputSchema: {
        projectId: z.string().min(1).describe('The project ID'),
        q: z.string().max(200).optional().describe('Optional search query matching title or content'),
        pinned: z.boolean().optional().describe('Filter by pinned status'),
        sort: z.enum(['updated', 'created']).default('updated').describe('Sort order within pinned/unpinned (default "updated")'),
        page: z.number().int().min(1).default(1).describe('Page number (default 1)'),
        limit: z.number().int().min(1).max(100).default(20).describe('Items per page (default 20)'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      category: 'read',
      handler: async (userId, input) => {
        const { projectId, q, pinned, sort, page, limit } = input as {
          projectId: string;
          q?: string;
          pinned?: boolean;
          sort: 'updated' | 'created';
          page: number;
          limit: number;
        };
        try {
          const result = await repository.listProjectNotes(userId, projectId, { q, pinned, sort, page, limit });
          const payload = {
            notesUrl: appUrls.projectNotes(projectId),
            notes: result.items.map((note) => ({
              id: note.id,
              projectId: note.projectId,
              resourceRef: resourceRef.projectNote(note.projectId, note.id),
              title: note.title ?? null,
              excerpt: note.content.slice(0, 240),
              pinned: note.pinned,
              source: note.source,
              updatedBySource: note.updatedBySource ?? null,
              createdAt: note.createdAt,
              updatedAt: note.updatedAt,
            })),
            total: result.total,
            page: result.page,
            pages: result.pages,
          };
          return { text: JSON.stringify(payload, null, 2), structuredContent: payload };
        } catch (error) {
          return noteError(error, 'Failed to list project notes');
        }
      },
    },
    {
      name: 'get_project_note',
      title: 'Get Project Note',
      description: 'Read the full Markdown content and metadata of one project note.',
      inputSchema: {
        projectId: z.string().min(1).describe('The project ID'),
        noteId: z.string().min(1).describe('The note ID'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      category: 'read',
      handler: async (userId, input) => {
        const { projectId, noteId } = input as { projectId: string; noteId: string };
        const note = await repository.getProjectNote(userId, projectId, noteId);
        if (!note) {
          return { text: JSON.stringify({ error: `Note "${noteId}" not found in project "${projectId}".` }), isError: true };
        }
        const payload = {
          ...note,
          title: note.title ?? null,
          updatedBySource: note.updatedBySource ?? null,
          resourceRef: resourceRef.projectNote(note.projectId, note.id),
          notesUrl: `${appUrls.projectNotes(projectId)}?note=${encodeURIComponent(note.id)}`,
        };
        return { text: JSON.stringify(payload, null, 2), structuredContent: payload };
      },
    },
    {
      name: 'create_project_note',
      title: 'Create Project Note',
      description: 'Create a new Markdown note/log entry inside a project. The source is automatically stamped by the server ("assistant" or "mcp").',
      inputSchema: {
        projectId: z.string().min(1).describe('The project ID'),
        title: z.string().max(200).optional().describe('Optional short title; omit for quick notes'),
        content: z.string().min(1).max(100_000).describe('Markdown content (GFM supported: tables, checklists, code blocks)'),
        pinned: z.boolean().optional().describe('Pin this note to the top (e.g. for a canonical recipe)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      category: 'mutate',
      handler: async (userId, input) => {
        const { projectId, title, content, pinned } = input as {
          projectId: string;
          title?: string;
          content: string;
          pinned?: boolean;
        };
        try {
          const note = await repository.createProjectNote(userId, projectId, { title, content, pinned, source: actorSource });
          projectEvents?.notifyProjectChanged({ userId, projectId, reason: 'notes.changed', itemId: note.id });
          const payload = {
            ...note,
            title: note.title ?? null,
            resourceRef: resourceRef.projectNote(note.projectId, note.id),
            notesUrl: `${appUrls.projectNotes(projectId)}?note=${encodeURIComponent(note.id)}`,
          };
          return { text: JSON.stringify(payload, null, 2), structuredContent: payload };
        } catch (error) {
          return noteError(error, 'Failed to create project note');
        }
      },
    },
    {
      name: 'update_project_note',
      title: 'Update Project Note',
      description: 'Update the title, full Markdown content, or pinned flag of an existing project note. Prefer append_project_note when adding new log entries.',
      inputSchema: {
        projectId: z.string().min(1).describe('The project ID'),
        noteId: z.string().min(1).describe('The note ID'),
        title: z.string().max(200).nullable().optional().describe('New title, or null / empty string to clear'),
        content: z.string().min(1).max(100_000).optional().describe('Replacement Markdown content'),
        pinned: z.boolean().optional().describe('Pin or unpin the note'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      category: 'mutate',
      handler: async (userId, input) => {
        const { projectId, noteId, title, content, pinned } = input as {
          projectId: string;
          noteId: string;
          title?: string | null;
          content?: string;
          pinned?: boolean;
        };
        try {
          const note = await repository.updateProjectNote(userId, projectId, noteId, {
            title,
            content,
            pinned,
            actorSource,
          });
          projectEvents?.notifyProjectChanged({ userId, projectId, reason: 'notes.changed', itemId: note.id });
          const payload = {
            ...note,
            title: note.title ?? null,
            resourceRef: resourceRef.projectNote(note.projectId, note.id),
            notesUrl: `${appUrls.projectNotes(projectId)}?note=${encodeURIComponent(note.id)}`,
          };
          return { text: JSON.stringify(payload, null, 2), structuredContent: payload };
        } catch (error) {
          return noteError(error, 'Failed to update project note');
        }
      },
    },
    {
      name: 'append_project_note',
      title: 'Append to Project Note',
      description: 'Atomically append a new Markdown section to the end of an existing project note. Safer and cheaper than rewriting the full note.',
      inputSchema: {
        projectId: z.string().min(1).describe('The project ID'),
        noteId: z.string().min(1).describe('The note ID'),
        content: z.string().min(1).max(100_000).describe('Markdown text to append'),
        separator: z.string().max(64).optional().describe('Separator inserted between existing content and appended text (default "\\n\\n")'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      category: 'mutate',
      handler: async (userId, input) => {
        const { projectId, noteId, content, separator } = input as {
          projectId: string;
          noteId: string;
          content: string;
          separator?: string;
        };
        try {
          const note = await repository.appendProjectNote(userId, projectId, noteId, {
            content,
            separator,
            actorSource,
          });
          projectEvents?.notifyProjectChanged({ userId, projectId, reason: 'notes.changed', itemId: note.id });
          const payload = {
            ...note,
            title: note.title ?? null,
            resourceRef: resourceRef.projectNote(note.projectId, note.id),
            notesUrl: `${appUrls.projectNotes(projectId)}?note=${encodeURIComponent(note.id)}`,
          };
          return { text: JSON.stringify(payload, null, 2), structuredContent: payload };
        } catch (error) {
          return noteError(error, 'Failed to append to project note');
        }
      },
    },
    {
      name: 'delete_project_note',
      title: 'Delete Project Note',
      description: 'Permanently delete one note from a project.',
      inputSchema: {
        projectId: z.string().min(1).describe('The project ID'),
        noteId: z.string().min(1).describe('The note ID to delete'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      category: 'destructive',
      requiresConfirmation: true,
      handler: async (userId, input) => {
        const { projectId, noteId } = input as { projectId: string; noteId: string };
        const deleted = await repository.deleteProjectNote(userId, projectId, noteId);
        if (!deleted) {
          return { text: JSON.stringify({ error: `Note "${noteId}" not found in project "${projectId}".` }), isError: true };
        }
        projectEvents?.notifyProjectChanged({ userId, projectId, reason: 'notes.changed', itemId: noteId });
        const payload = { success: true, projectId, noteId };
        return { text: JSON.stringify(payload, null, 2), structuredContent: payload };
      },
    },
  ];
}
