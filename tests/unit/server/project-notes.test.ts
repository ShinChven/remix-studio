import { describe, expect, test, vi } from 'vitest';
import {
  PROJECT_BUNDLE_KIND,
  PROJECT_BUNDLE_VERSION,
  buildProjectBundleManifest,
  parseProjectBundleManifest,
} from '../../../server/services/project-bundle';
import { createProjectNoteTools } from '../../../server/mcp/project-note-tools';
import type { Project, ProjectNote } from '../../../src/types';

describe('project-bundle notes support', () => {
  const baseProject: Project = {
    id: 'proj-1',
    name: 'Test Project',
    groupId: 'group-secret',
    group: { id: 'group-secret', name: 'My Group' },
    type: 'image',
    status: 'active',
    createdAt: 1700000000000,
    workflow: [],
    jobs: [],
    album: [],
  };

  test('exports notes and excludes groupId', () => {
    const notes: ProjectNote[] = [
      {
        id: 'n1',
        projectId: 'proj-1',
        title: 'Recipe',
        content: '# Seed 42',
        pinned: true,
        source: 'mcp',
        updatedBySource: 'assistant',
        createdAt: 100,
        updatedAt: 200,
      },
    ];
    const manifest = buildProjectBundleManifest({ project: baseProject, workflow: [], album: [], notes });
    expect((manifest.project as any).groupId).toBeUndefined();
    expect(manifest.notes).toHaveLength(1);
    expect(manifest.notes?.[0]).toMatchObject({ title: 'Recipe', content: '# Seed 42', pinned: true, source: 'mcp', updatedBySource: 'assistant' });

    const parsed = parseProjectBundleManifest(manifest);
    expect(parsed.notes).toHaveLength(1);
  });

  test('stays backwards-compatible with v1 manifests lacking notes', () => {
    const parsed = parseProjectBundleManifest({
      kind: PROJECT_BUNDLE_KIND,
      formatVersion: PROJECT_BUNDLE_VERSION,
      exportedAt: 1,
      project: { name: 'Legacy', type: 'image' },
      workflow: [],
      album: [],
      media: [],
    });
    expect(parsed.notes).toBeUndefined();
  });

  test('sanitizes invalid sources and enforces note count limit', () => {
    const parsed = parseProjectBundleManifest({
      kind: PROJECT_BUNDLE_KIND,
      formatVersion: PROJECT_BUNDLE_VERSION,
      project: { name: 'WithNotes' },
      workflow: [],
      album: [],
      media: [],
      notes: [{ content: 'hi', source: 'hacker' }],
    });
    expect(parsed.notes?.[0].source).toBe('manual');

    expect(() =>
      parseProjectBundleManifest({
        kind: PROJECT_BUNDLE_KIND,
        formatVersion: PROJECT_BUNDLE_VERSION,
        project: { name: 'TooMany' },
        workflow: [],
        album: [],
        media: [],
        notes: Array.from({ length: 1001 }, () => ({ content: 'x' })),
      }),
    ).toThrow(/too many notes/i);
  });
});

describe('MCP project note tools', () => {
  test('stamps actorSource server-side and marks delete_project_note destructive', async () => {
    const createProjectNote = vi.fn(async (_u, _p, input) => ({
      id: 'n1',
      projectId: 'p1',
      title: input.title,
      content: input.content,
      pinned: false,
      source: input.source,
      createdAt: 1,
      updatedAt: 1,
    }));
    const repository = { createProjectNote } as any;

    const assistantTools = createProjectNoteTools({ repository, actorSource: 'assistant' } as any);
    const mcpTools = createProjectNoteTools({ repository, actorSource: 'mcp' } as any);

    await assistantTools.find((t) => t.name === 'create_project_note')!.handler('u1', { projectId: 'p1', content: 'hi' });
    await mcpTools.find((t) => t.name === 'create_project_note')!.handler('u1', { projectId: 'p1', content: 'yo' });

    expect(createProjectNote.mock.calls[0][2].source).toBe('assistant');
    expect(createProjectNote.mock.calls[1][2].source).toBe('mcp');
    expect(mcpTools.find((t) => t.name === 'delete_project_note')?.requiresConfirmation).toBe(true);
  });
});
