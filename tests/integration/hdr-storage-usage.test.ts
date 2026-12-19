// Ultra HDR gain maps take storage outside the project folders: every size the
// app reports (project, album, account usage, trash) has to count them.
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createTestApp, uid, type TestApp, type TestClient, type TestUser } from '../support/test-app';

let ctx: TestApp;
let user: TestUser;
let api: TestClient;

beforeAll(async () => {
  ctx = await createTestApp();
  user = await ctx.createUser();
  api = ctx.client(user);
});
afterAll(async () => { await ctx?.close(); });

const MEDIA = { size: 1_000, optimizedSize: 100, thumbnailSize: 10 };
const mediaBytes = MEDIA.size + MEDIA.optimizedSize + MEDIA.thumbnailSize;

async function albumItem(projectId: string) {
  const id = uid('item');
  await ctx.prisma.albumItem.create({
    data: {
      id, projectId, userId: user.id, prompt: id, format: 'png',
      imageUrl: `${user.id}/${projectId}/${id}.png`,
      size: BigInt(MEDIA.size), optimizedSize: BigInt(MEDIA.optimizedSize), thumbnailSize: BigInt(MEDIA.thumbnailSize),
    },
  });
  return id;
}

function gainMapRow(projectId: string, albumItemId: string, raw: number, opt: number | null) {
  const gainMapKey = `hdr-gainmaps/${user.id}/${albumItemId}_raw.jpg`;
  return ctx.prisma.albumItemHdr.create({
    data: {
      albumItemId, projectId, userId: user.id, paramsHash: 'h', status: 'ready', generatedHash: 'h',
      gainMapKey, gainMapSize: BigInt(raw),
      // No separate optimized copy: the one gain map sits under both keys.
      optGainMapKey: opt == null ? gainMapKey : `hdr-gainmaps/${user.id}/${albumItemId}_opt.jpg`,
      optGainMapSize: BigInt(opt ?? raw),
    },
  });
}

function trashItem(projectId: string, hdr: Record<string, unknown> | null) {
  const id = uid('trash');
  return ctx.prisma.trashItem.create({
    data: {
      id, projectId, userId: user.id, projectName: 'HDR', prompt: id, imageUrl: `${user.id}/${projectId}/${id}.png`,
      size: BigInt(MEDIA.size), optimizedSize: BigInt(MEDIA.optimizedSize), thumbnailSize: BigInt(MEDIA.thumbnailSize),
      ...(hdr ? { hdr: hdr as any } : {}),
    },
  });
}

function trashedHdr(status: string, raw: number, opt: number) {
  return {
    id: uid('hdr'), preset: null, stops: 2.5, knee: 0.55, curve: 1.2, sat: 0.25, paramsHash: 'h', status,
    gainMapKey: 'hdr-gainmaps/x_raw.jpg', gainMapSize: String(raw),
    optGainMapKey: 'hdr-gainmaps/x_opt.jpg', optGainMapSize: String(opt),
    gainMapMetadata: null, generatedHash: 'h', error: null, generatedAt: null,
  };
}

describe('storage usage counts Ultra HDR gain maps', () => {
  test('in the project, its album, the account and the trash', async () => {
    const projectId = uid('proj');
    await ctx.prisma.project.create({ data: { id: projectId, userId: user.id, name: 'HDR sizes', type: 'image' } });

    await gainMapRow(projectId, await albumItem(projectId), 4_000, 600); // two files
    await gainMapRow(projectId, await albumItem(projectId), 3_000, null); // one file under both keys
    await albumItem(projectId); // no HDR
    const albumGainMaps = 4_000 + 600 + 3_000;
    const albumBytes = 3 * mediaBytes + albumGainMaps;

    const trashed = await trashItem(projectId, trashedHdr('ready', 2_000, 500));
    await trashItem(projectId, trashedHdr('processing', 9_000, 9_000)); // its run removed the files
    await trashItem(projectId, null);
    const trashBytes = 3 * mediaBytes + 2_000 + 500;

    const projects = await api.get('/api/projects?status=all&limit=100');
    expect(projects.status).toBe(200);
    expect(projects.body.items.find((p: any) => p.id === projectId).totalSize).toBe(albumBytes + trashBytes);

    const project = await api.get(`/api/projects/${projectId}`);
    expect(project.status).toBe(200);
    expect(project.body.totalSize).toBe(albumBytes + trashBytes);

    const album = await api.get(`/api/projects/${projectId}/album?limit=10`);
    expect(album.status).toBe(200);
    expect(album.body.totalSize).toBe(albumBytes);

    const quick = await api.get('/api/storage/analysis?includeProjects=false');
    expect(quick.status).toBe(200);
    const category = (body: any, id: string) => body.categories.find((c: any) => c.id === id).size;
    expect(category(quick.body, 'projects')).toBe(albumBytes);
    expect(category(quick.body, 'trash')).toBe(trashBytes);

    const full = await api.get('/api/storage/analysis');
    expect(full.status).toBe(200);
    expect(full.body.projects.find((p: any) => p.id === projectId).album).toBe(albumBytes);
    expect(category(full.body, 'trash')).toBe(trashBytes);
    expect(full.body.totalSize).toBe(quick.body.totalSize);

    const trash = await api.get('/api/trash');
    expect(trash.status).toBe(200);
    expect(trash.body.find((item: any) => item.id === trashed.id).hdrSize).toBe(2_500);
  });
});
