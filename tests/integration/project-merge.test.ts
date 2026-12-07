// Merging one project into another: rows, file keys and storage objects.
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { ProjectMergeConflictError } from '../../server/db/project-repository';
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

const bytes = (label: string) => Buffer.from(`file:${label}`);

async function createProject(type = 'image') {
  const id = uid('proj');
  await ctx.prisma.project.create({ data: { id, userId: user.id, name: `Project ${id.slice(-4)}`, type } });
  return id;
}

/**
 * A source project the way a long-used one looks: a reference upload used by
 * its workflow and its jobs, a finished job with its album item, a draft, a
 * failed job, a trashed item, and a context pointing into a library.
 */
async function seedSource(sourceId: string) {
  const dir = `${user.id}/${sourceId}`;
  const keys = {
    ref: `${dir}/ref.png`,
    workflowOnly: `${dir}/workflow-only.png`,
    result: `${dir}/result.png`,
    resultThumb: `${dir}/result.thumb.jpg`,
    trashed: `${dir}/trashed.png`,
    library: `${user.id}/library-x/shared.png`,
  };
  for (const key of Object.values(keys)) await ctx.storage.save(key, bytes(key));

  await ctx.prisma.workflowItem.createMany({
    data: [
      { projectId: sourceId, type: 'image', value: keys.ref, order: 0 },
      { projectId: sourceId, type: 'image', value: keys.workflowOnly, order: 1 },
    ],
  });
  const batch = await ctx.prisma.jobBatch.create({ data: { userId: user.id, projectId: sourceId, totalCount: 1 } });
  const snapshot = [{ id: 'step-1', type: 'image', value: keys.ref, order: 0 }];
  const completed = await ctx.prisma.job.create({
    data: {
      projectId: sourceId, userId: user.id, batchId: batch.id, prompt: 'done', status: 'completed',
      imageUrl: keys.result, thumbnailUrl: keys.resultThumb,
      imageContexts: [keys.ref, keys.library], workflowSnapshot: snapshot,
    },
  });
  const draft = await ctx.prisma.job.create({
    data: { projectId: sourceId, userId: user.id, prompt: 'draft', status: 'draft', imageContexts: [keys.ref], workflowSnapshot: snapshot },
  });
  const failed = await ctx.prisma.job.create({
    data: { projectId: sourceId, userId: user.id, prompt: 'failed', status: 'failed', error: 'boom' },
  });
  const item = await ctx.prisma.albumItem.create({
    data: {
      projectId: sourceId, userId: user.id, jobId: completed.id, batchId: batch.id, prompt: 'done',
      imageUrl: keys.result, thumbnailUrl: keys.resultThumb, imageContexts: [keys.ref, keys.library],
    },
  });
  const trash = await ctx.prisma.trashItem.create({
    data: { userId: user.id, projectId: sourceId, projectName: 'Source', imageUrl: keys.trashed },
  });
  return { keys, batch, completed, draft, failed, item, trash };
}

const rewrite = (key: string, sourceId: string, targetId: string) => key.replace(`/${sourceId}/`, `/${targetId}/`);

describe('POST /api/projects/:id/merge-into', () => {
  test('moves every job, album item, batch and trashed item with the files they use, and leaves the workflow', async () => {
    const sourceId = await createProject();
    const targetId = await createProject();
    const seed = await seedSource(sourceId);
    // A name already taken in the target folder renames the whole group.
    await ctx.storage.save(`${user.id}/${targetId}/result.png`, bytes('existing'));

    const res = await api.post(`/api/projects/${sourceId}/merge-into`, { targetProjectId: targetId });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ mergedJobs: 3, mergedItems: 1, mergedBatches: 1, mergedTrash: 1, missingFiles: 0, sourceDeleted: false });

    expect(await ctx.prisma.job.count({ where: { projectId: sourceId } })).toBe(0);
    expect(await ctx.prisma.albumItem.count({ where: { projectId: sourceId } })).toBe(0);
    expect(await ctx.prisma.workflowItem.count({ where: { projectId: sourceId } })).toBe(2);
    expect(await ctx.prisma.workflowItem.count({ where: { projectId: targetId } })).toBe(0);
    expect((await ctx.prisma.jobBatch.findUnique({ where: { id: seed.batch.id } }))?.projectId).toBe(targetId);

    const targetRef = rewrite(seed.keys.ref, sourceId, targetId);
    const renamedResult = `${user.id}/${targetId}/result_2.png`;
    const renamedThumb = `${user.id}/${targetId}/result_2.thumb.jpg`;

    const completed = await ctx.prisma.job.findUniqueOrThrow({ where: { id: seed.completed.id } });
    expect(completed.projectId).toBe(targetId);
    expect(completed.imageUrl).toBe(renamedResult);
    expect(completed.thumbnailUrl).toBe(renamedThumb);
    // The reference upload follows the job; the library file stays shared.
    expect(completed.imageContexts).toEqual([targetRef, seed.keys.library]);
    expect((completed.workflowSnapshot as any[])[0].value).toBe(targetRef);

    const draft = await ctx.prisma.job.findUniqueOrThrow({ where: { id: seed.draft.id } });
    expect(draft.status).toBe('draft');
    expect(draft.imageContexts).toEqual([targetRef]);
    expect((await ctx.prisma.job.findUniqueOrThrow({ where: { id: seed.failed.id } })).projectId).toBe(targetId);

    const item = await ctx.prisma.albumItem.findUniqueOrThrow({ where: { id: seed.item.id } });
    expect(item).toMatchObject({ projectId: targetId, jobId: seed.completed.id, imageUrl: renamedResult, thumbnailUrl: renamedThumb });
    expect(item.imageContexts).toEqual([targetRef, seed.keys.library]);

    const trash = await ctx.prisma.trashItem.findUniqueOrThrow({ where: { id: seed.trash.id } });
    expect(trash.projectId).toBe(targetId);
    expect(trash.imageUrl).toBe(rewrite(seed.keys.trashed, sourceId, targetId));

    for (const key of [targetRef, renamedResult, renamedThumb, trash.imageUrl!]) expect(await ctx.storage.exists(key)).toBe(true);
    expect((await ctx.storage.read(`${user.id}/${targetId}/result.png`)).toString()).toBe('file:existing');

    // Source copies go, except what the remaining workflow still uses.
    expect(await ctx.storage.exists(seed.keys.result)).toBe(false);
    expect(await ctx.storage.exists(seed.keys.resultThumb)).toBe(false);
    expect(await ctx.storage.exists(seed.keys.trashed)).toBe(false);
    expect(await ctx.storage.exists(seed.keys.ref)).toBe(true);
    expect(await ctx.storage.exists(seed.keys.workflowOnly)).toBe(true);
    expect(await ctx.storage.exists(seed.keys.library)).toBe(true);
  });

  test('deleteSource removes the source project and its folder once everything has moved', async () => {
    const sourceId = await createProject();
    const targetId = await createProject();
    const seed = await seedSource(sourceId);

    const res = await api.post(`/api/projects/${sourceId}/merge-into`, { targetProjectId: targetId, deleteSource: true });
    expect(res.status).toBe(200);
    expect(res.body.sourceDeleted).toBe(true);

    expect(await ctx.prisma.project.findUnique({ where: { id: sourceId } })).toBeNull();
    expect(await ctx.storage.listObjects(`${user.id}/${sourceId}/`)).toEqual([]);
    expect(await ctx.prisma.job.count({ where: { projectId: targetId } })).toBe(3);
    expect(await ctx.prisma.albumItem.count({ where: { projectId: targetId } })).toBe(1);
    expect(await ctx.prisma.jobBatch.findUnique({ where: { id: seed.batch.id } })).not.toBeNull();
    expect(await ctx.storage.exists(rewrite(seed.keys.ref, sourceId, targetId))).toBe(true);
  });

  test('a queued or running job blocks the merge and nothing moves', async () => {
    const sourceId = await createProject();
    const targetId = await createProject();
    const seed = await seedSource(sourceId);
    await ctx.prisma.job.create({ data: { projectId: sourceId, userId: user.id, prompt: 'queued', status: 'pending' } });

    const res = await api.post(`/api/projects/${sourceId}/merge-into`, { targetProjectId: targetId });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'merge_blocked', pending: 1, processing: 0 });
    expect(await ctx.prisma.job.count({ where: { projectId: sourceId } })).toBe(4);
    expect(await ctx.prisma.albumItem.count({ where: { projectId: sourceId } })).toBe(1);
    expect(await ctx.storage.listObjects(`${user.id}/${targetId}/`)).toEqual([]);
    expect(await ctx.storage.exists(seed.keys.result)).toBe(true);
  });

  test('refuses a project of another type, itself, or one that is not there', async () => {
    const sourceId = await createProject('image');
    const videoId = await createProject('video');
    expect((await api.post(`/api/projects/${sourceId}/merge-into`, { targetProjectId: videoId })).status).toBe(400);
    expect((await api.post(`/api/projects/${sourceId}/merge-into`, { targetProjectId: sourceId })).status).toBe(400);
    expect((await api.post(`/api/projects/${sourceId}/merge-into`, { targetProjectId: uid('missing') })).status).toBe(404);
    expect((await api.post(`/api/projects/${sourceId}/merge-into`, {})).status).toBe(400);
  });

  test('another user cannot merge into or out of a project they do not own', async () => {
    const sourceId = await createProject();
    const targetId = await createProject();
    const other = ctx.client(await ctx.createUser());
    expect((await other.post(`/api/projects/${sourceId}/merge-into`, { targetProjectId: targetId })).status).toBe(404);
  });
});

describe('repository.mergeProjectInto', () => {
  test('rolls back when the source holds a row the plan did not name', async () => {
    const sourceId = await createProject();
    const targetId = await createProject();
    const seed = await seedSource(sourceId);

    await expect(ctx.repository.mergeProjectInto(user.id, sourceId, targetId, {
      // The draft is missing: it was added after the files were planned.
      plan: { jobIds: [seed.completed.id, seed.failed.id], itemIds: [seed.item.id], trashIds: [seed.trash.id] },
      keyMap: {},
      destinationName: 'Target',
    })).rejects.toBeInstanceOf(ProjectMergeConflictError);

    expect(await ctx.prisma.job.count({ where: { projectId: sourceId } })).toBe(3);
    expect(await ctx.prisma.albumItem.count({ where: { projectId: sourceId } })).toBe(1);
    expect(await ctx.prisma.trashItem.count({ where: { projectId: sourceId } })).toBe(1);
    expect((await ctx.prisma.jobBatch.findUnique({ where: { id: seed.batch.id } }))?.projectId).toBe(sourceId);
  });
});
