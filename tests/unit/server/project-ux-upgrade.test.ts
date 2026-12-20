import { describe, expect, test, vi } from 'vitest';
import {
  PROJECT_BUNDLE_KIND,
  PROJECT_BUNDLE_VERSION,
  buildProjectBundleManifest,
  parseProjectBundleManifest,
} from '../../../server/services/project-bundle';
import { ProjectAssetsService, inferAssetKind } from '../../../server/services/project-assets';
import { createProjectGroupTools } from '../../../server/mcp/project-group-tools';
import { createProjectNoteTools } from '../../../server/mcp/project-note-tools';
import { summarizeToolEffect } from '../../../server/mcp/tool-confirmation';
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

describe('ProjectAssetsService', () => {
  test('infers media kinds accurately', () => {
    expect(inferAssetKind('u/p/a.png')).toBe('image');
    expect(inferAssetKind('u/p/b.mp4')).toBe('video');
    expect(inferAssetKind('u/p/c.wav')).toBe('audio');
    expect(inferAssetKind('u/p/d.json')).toBe('other');
  });

  test('protects workflowSnapshot, comfyInputs, hdr, trash and skips deleting referenced keys', async () => {
    const userId = 'user-1';
    const projectId = 'proj-a';
    const prefix = `${userId}/${projectId}/`;
    const deleted: string[] = [];

    const objects = [
      { key: `${prefix}album.png`, size: 1000, lastModified: new Date(100) },
      { key: `${prefix}album.thumb.webp`, size: 200, lastModified: new Date(100) },
      { key: `${prefix}snap.png`, size: 300, lastModified: new Date(200) },
      { key: `${prefix}comfy.png`, size: 400, lastModified: new Date(300) },
      { key: `${prefix}trash.png`, size: 500, lastModified: new Date(400) },
      { key: `${prefix}unused.png`, size: 600, lastModified: new Date(500) },
    ];

    const storage = {
      getBucketName: () => 'bucket',
      listObjectsWithMetadata: vi.fn(async () => objects),
      getPresignedUrl: vi.fn(async (k: string) => `https://signed/${k}`),
      delete: vi.fn(async (k: string) => { deleted.push(k); }),
    } as any;

    const repository = {
      getProjectWorkflow: vi.fn(async () => [
        { id: 'w1', type: 'image', value: `${userId}/shared-library/ref.png` },
      ]),
      getProjectJobs: vi.fn(async () => [
        {
          id: 'j1',
          workflowSnapshot: [{ id: 'sw1', type: 'image', value: `${prefix}snap.png` }],
          comfyInputs: [{ nodeId: '1', input: 'image', kind: 'image', value: `${prefix}comfy.png` }],
        },
      ]),
      getProjectAlbum: vi.fn(async () => ({
        items: [{ id: 'a1', imageUrl: `${prefix}album.png`, thumbnailUrl: `${prefix}album.thumb.webp` }],
      })),
      getTrashItems: vi.fn(async () => [
        { id: 't1', projectId, imageUrl: `${prefix}trash.png`, hdr: { gainMapKey: 'hdr/trash-gm.bin', gainMapSize: 70 } },
      ]),
    } as any;

    const prisma = {
      albumItemHdr: {
        findMany: vi.fn(async () => [
          { albumItemId: 'a1', gainMapKey: 'hdr/album-gm.bin', optGainMapKey: null, gainMapSize: BigInt(50), optGainMapSize: null },
        ]),
      },
    } as any;

    const service = new ProjectAssetsService(repository, storage, prisma);
    const listed = await service.listAssets(userId, projectId, { tab: 'all', refresh: true });

    expect(listed.summary.unusedCount).toBe(1);
    expect(listed.summary.unusedBytes).toBe(600);
    expect(listed.summary.bySourceBytes.hdr).toBe(120);
    const ext = listed.items.find((i) => i.primaryKey === `${userId}/shared-library/ref.png`);
    expect(ext?.external).toBe(true);
    expect(ext?.totalSize).toBe(0);

    const outcome = await service.deleteUnusedKeys(userId, projectId, [
      `${prefix}album.png`,
      `${prefix}snap.png`,
      `${prefix}comfy.png`,
      `${prefix}trash.png`,
      'other-user/proj-a/unused.png',
      `${prefix}unused.png`,
    ]);

    expect(outcome.deletedKeys).toEqual([`${prefix}unused.png`]);
    expect(outcome.freedBytes).toBe(600);
    expect(outcome.skippedReferencedKeys).toHaveLength(5);
    expect(deleted).toEqual([`${prefix}unused.png`]);
  });
});

describe('MCP group & note tools', () => {
  test('stamps actorSource server-side and marks delete tools destructive', async () => {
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

    const groupTools = createProjectGroupTools({ repository } as any);
    expect(groupTools.find((t) => t.name === 'delete_project_group')?.requiresConfirmation).toBe(true);
    expect(summarizeToolEffect({ name: 'delete_project_group', title: 'Delete Project Group', category: 'destructive' }, { groupId: 'g1' })).toMatch(/NOT be deleted/);
  });
});
