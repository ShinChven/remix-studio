import { describe, expect, it, vi } from 'vitest';
import { createAssistantToolDefinitions } from '../../../server/mcp/tool-definitions';
import { MCP_APP_TOOL_NAMES } from '../../../server/mcp/apps/mcp-apps';
import { toProjectView } from '../../../src/mcp-apps/project-model';
import { createTranslator } from '../../../src/mcp-apps/shared/i18n';
import type { ProjectViewResult } from '../../../src/mcp-apps/shared/contracts';

const t = createTranslator('en');
const userId = 'user-1';
const projectId = 'project-1';

const project = {
  id: projectId,
  name: 'EVE Skin Suit',
  type: 'image',
  status: 'archived',
  modelConfigId: 'nano-banana',
  aspectRatio: '16:9',
  format: 'jpeg',
  createdAt: 0,
  workflow: [],
  jobs: [],
  album: [],
};

/** One step of each kind the project view has to tell apart. */
const workflow = [
  { id: 's1', type: 'text', value: 'a portrait in a skin suit', order: 0 },
  { id: 's2', type: 'library', value: 'lib-poses', order: 1, selectedTags: ['standing'] },
  { id: 's3', type: 'library', value: 'lib-gone', order: 2 },
  { id: 's4', type: 'image', value: 'u/ref.png', thumbnailUrl: 'u/ref-thumb.jpg', order: 3 },
  { id: 's5', type: 'image', value: '', order: 4, disabled: true },
  {
    id: 's6', type: 'model', value: '', order: 5,
    civitai: { slot: 'lora', options: [{ air: 'urn:air:lora:1', name: 'Glossy', type: 'LORA', strength: 0.8 }] },
  },
];

function createTools() {
  const repository = {
    getProject: vi.fn(async () => project),
    getTrashedProjectIds: vi.fn(async () => [] as string[]),
    getProjectWorkflowState: vi.fn(async () => ({ items: workflow, workflowHash: 'hash-1' })),
    getLibrarySummary: vi.fn(async (_user: string, id: string) =>
      id === 'lib-poses' ? { id, name: 'Poses', type: 'text', itemCount: 120 } : null),
    countProjectJobsByStatus: vi.fn(async () => ({ draft: 4, pending: 2, processing: 1, completed: 680, failed: 4 })),
    getProjectAlbum: vi.fn(async () => ({ items: [], total: 212, page: 1, pages: 212 })),
    updateProject: vi.fn(async () => ({})),
  };
  const prisma = {
    campaign: { findMany: vi.fn(async () => []) },
    project: { findMany: vi.fn(async () => []) },
    post: {
      findFirst: vi.fn(async () => ({
        id: 'post-1',
        campaignId: 'campaign-1',
        userId,
        textContent: 'Launch day',
        status: 'draft',
        scheduledAt: null,
        createdAt: new Date(0),
        updatedAt: new Date(0),
        media: [{
          id: 'm1', postId: 'post-1', sourceUrl: 'u/a.png', processedUrl: 'u/a.jpg', thumbnailUrl: 'u/a-t.jpg',
          type: 'image', status: 'ready', quality: 'high', mimeType: 'image/jpeg', width: 10, height: 10,
          size: BigInt(123456), position: 0, errorMsg: null, createdAt: new Date(0),
        }],
        executions: [],
      })),
    },
  };
  const tools = createAssistantToolDefinitions({
    repository,
    prisma,
    appBaseUrl: 'https://studio.test',
  } as any);
  const run = async (name: string, input: Record<string, unknown>) => {
    const tool = tools.find((candidate) => candidate.name === name);
    if (!tool) throw new Error(`No tool ${name}`);
    return tool.handler(userId, input as any, {} as any);
  };
  return { tools, run, repository };
}

describe('tools with an MCP App view', () => {
  it('all exist', () => {
    const names = new Set(createTools().tools.map((tool) => tool.name));
    expect(MCP_APP_TOOL_NAMES.filter((name) => !names.has(name))).toEqual([]);
  });
});

describe('the project view', () => {
  it('names every workflow step get_project returns', async () => {
    const result = await createTools().run('get_project', { projectId });
    const data = result.structuredContent as unknown as ProjectViewResult;
    expect(data.action).toBe('read');

    const view = toProjectView(data, { 'u/ref-thumb.jpg': 'https://signed/ref-thumb.jpg' }, t);
    const steps = view.steps!;
    expect(steps.map((step) => step.label)).toEqual(['Text', 'Library', 'Library', 'Image', 'Image', 'LoRA']);
    expect(steps[0].text).toBe('a portrait in a skin suit');
    expect(steps[1].library).toEqual({ name: 'Poses', missing: false, itemCount: 120 });
    expect(steps[1].tags).toEqual(['standing']);
    expect(steps[2].library).toEqual({ name: 'Library not found', missing: true, itemCount: null });
    expect(steps[3].preview).toEqual({ kind: 'image', url: 'https://signed/ref-thumb.jpg' });
    expect(steps[4]).toMatchObject({ emptySlot: true, disabled: true });
    expect(steps[5].models).toEqual(['Glossy ×0.8']);
  });

  it('counts what is waiting, not every job the project ever ran', async () => {
    const result = await createTools().run('get_project', { projectId });
    const view = toProjectView(result.structuredContent as unknown as ProjectViewResult, {}, t);
    expect(view.stats).toEqual([
      { label: 'Drafts', value: 4 },
      { label: 'Queued', value: 3, tone: 'info' },
      { label: 'Completed', value: 680, tone: 'success' },
      { label: 'Album', value: 212 },
      { label: 'Failed', value: 4, tone: 'danger' },
    ]);
  });

  it('shows the saved project after update_project', async () => {
    const { run } = createTools();
    const result = await run('update_project', { projectId, name: 'EVE Skin Suit' });
    const data = result.structuredContent as unknown as ProjectViewResult;
    expect(data).toMatchObject({ action: 'updated', projectId, name: 'EVE Skin Suit', updatedFields: ['name'] });

    const view = toProjectView(data, {}, t);
    expect(view.summary).toBe('Changes saved');
    expect(view.steps).toHaveLength(workflow.length);
    // The model still reads the short summary, not the workflow.
    expect(JSON.parse(result.text)).not.toHaveProperty('workflowItems');
  });

  it('shows the stage counts from get_project_job_counts', async () => {
    const result = await createTools().run('get_project_job_counts', { projectId });
    const data = result.structuredContent as unknown as ProjectViewResult;
    expect(data.action).toBe('counted');
    expect(toProjectView(data, {}, t).stats.map((stat) => stat.label)).toEqual(['Drafts', 'Queued', 'Completed', 'Album', 'Failed']);
    // Its documented top-level fields stay where callers read them.
    expect(JSON.parse(result.text)).toMatchObject({ drafts: 4, queued: 3, albumItems: 212 });
  });

  it('says how many drafts draft_jobs staged and shows their prompts', () => {
    const data: ProjectViewResult = {
      action: 'drafted',
      projectId,
      name: 'EVE Skin Suit',
      url: 'https://studio.test/projects/project-1',
      drafted: 12,
      promptPreviews: ['a portrait'],
      counts: { drafts: 12, pending: 0, processing: 0, queued: 0, completed: 0, failed: 0, totalJobs: 12, albumItems: 0 },
    };
    const view = toProjectView(data, {}, t);
    expect(view.summary).toBe('New drafts: 12');
    expect(view.promptPreviews).toEqual(['a portrait']);
    expect(view.stats[0]).toEqual({ label: 'Drafts', value: 12 });
    expect(view.steps).toBeNull();
  });

  it('labels a step type it does not know by its own name', () => {
    const view = toProjectView({
      action: 'read', projectId, name: 'P', url: 'u',
      workflowItems: [{ itemType: 'depth_map', disabled: false }],
    }, {}, t);
    expect(view.steps![0].label).toBe('Depth Map');
  });
});

describe('the post view', () => {
  it('gets a post whose media has a stored size', async () => {
    const result = await createTools().run('get_post', { postId: 'post-1' });
    expect(JSON.parse(result.text).media[0].size).toBe(123456);
    expect((result.structuredContent as any).media[0].size).toBe(123456);
  });
});
