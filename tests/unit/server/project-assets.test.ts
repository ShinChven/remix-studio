import { describe, expect, test, vi } from 'vitest';
import { ProjectAssetsService, inferAssetKind } from '../../../server/services/project-assets';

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

    // Picking for a workflow item: used and unused files alike, but nothing the recycle bin holds.
    const pickable = await service.listAssets(userId, projectId, { kind: 'image', pickable: true, sort: 'oldest' });
    const pickableKeys = pickable.items.map((i) => i.primaryKey);
    expect(pickableKeys).toContain(`${prefix}unused.png`);
    expect(pickableKeys).toContain(`${prefix}snap.png`);
    expect(pickableKeys).not.toContain(`${prefix}trash.png`);
    const local = pickableKeys.filter((key) => key.startsWith(prefix));
    expect(local).toEqual(['album.png', 'snap.png', 'comfy.png', 'unused.png'].map((name) => prefix + name));
    const byNameDesc = await service.listAssets(userId, projectId, { sort: 'name-desc' });
    expect(byNameDesc.items[0].name).toBe('unused.png');

    // An unused upload's copies come with it rather than as cards of their own.
    objects.push(
      { key: `${prefix}unused.thumb.png`, size: 10, lastModified: new Date(500) },
      { key: `${prefix}unused.opt.png`, size: 20, lastModified: new Date(500) },
      { key: `${prefix}lone.opt.png`, size: 30, lastModified: new Date(600) },
    );
    const grouped = await service.listAssets(userId, projectId, { tab: 'unused', pickable: true, sort: 'oldest', refresh: true });
    expect(grouped.items.map((i) => i.name)).toEqual(['unused.png', 'lone.opt.png']);
    expect(grouped.items[0].primaryKey).toBe(`${prefix}unused.png`);
    expect(grouped.items[0].previewUrl).toBe(`https://signed/${prefix}unused.thumb.png`);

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
