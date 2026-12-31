import { Prisma, PrismaClient } from '@prisma/client';
import crypto from 'crypto';
import { Project, ProjectStatus, Job, WorkflowItem, AlbumItem, TrashItem, TrashedProject, ComfyBinding, ComfyJobInput, CivitaiGenerationConfig, SourceLibraryItem } from '../../src/types';
import { civitaiModelItemValue, sanitizeCivitaiBinding, sanitizeCivitaiConfig } from '../../src/lib/civitai';
import { runnerLoraValue, sanitizeLoras, sanitizeRunnerLora } from '../../src/lib/runnerLoras';
import { stripToKey } from '../utils/storage-keys';
import { ForeignFileError, jobFiles, workflowFiles, type StorageOwnership } from '../utils/storage-ownership';
import { normalizeUltraHdrParams } from '../../src/lib/ultra-hdr-params';
import { jobHdrSnapshot } from '../services/ultra-hdr/constants';
import { checkWorkflowSave, workflowHash, type SaveWorkflowOptions } from './workflow-guard';
import type { AlbumItemSort } from '../../src/types';

/**
 * Bytes an Ultra HDR row's gain maps take in storage. An image with no
 * separate optimized copy keeps one file under both keys: it counts once.
 */
const HDR_ROW_BYTES = Prisma.sql`(
  CASE WHEN "gainMapKey" IS NOT NULL THEN COALESCE("gainMapSize", 0) ELSE 0 END
  + CASE WHEN "optGainMapKey" IS NOT NULL AND "optGainMapKey" IS DISTINCT FROM "gainMapKey"
      THEN COALESCE("optGainMapSize", 0) ELSE 0 END
)`;

/**
 * The same for the Ultra HDR row a trash entry keeps. One trashed mid-run
 * has no files: the run removed what it wrote (see `restoredHdrRow`).
 */
const TRASHED_HDR_BYTES = Prisma.sql`(
  CASE WHEN "hdr"->>'status' = 'processing' THEN 0 ELSE
    CASE WHEN "hdr"->>'gainMapKey' IS NOT NULL THEN COALESCE(("hdr"->>'gainMapSize')::bigint, 0) ELSE 0 END
    + CASE WHEN "hdr"->>'optGainMapKey' IS NOT NULL AND "hdr"->>'optGainMapKey' IS DISTINCT FROM "hdr"->>'gainMapKey'
        THEN COALESCE(("hdr"->>'optGainMapSize')::bigint, 0) ELSE 0 END
  END
)`;

/** Jobs per insert statement: well under Postgres's bound-parameter limit at ~23 columns each. */
const JOB_INSERT_BATCH_SIZE = 1000;

/**
 * Album items carry no title, so `name-*` orders on the prompt — the same
 * field the UI shows as an item's label. Ties fall back to newest-first.
 */
function albumOrderBy(sort: AlbumItemSort) {
  const newestFirst = [{ createdAt: 'desc' as const }, { id: 'desc' as const }];
  if (sort === 'oldest') return [{ createdAt: 'asc' as const }, { id: 'asc' as const }];
  if (sort === 'name-asc') return [{ prompt: 'asc' as const }, ...newestFirst];
  if (sort === 'name-desc') return [{ prompt: 'desc' as const }, ...newestFirst];
  return newestFirst;
}

function normalizeAspectRatio(value: string | null | undefined): string {
  const ratio = value?.trim();
  if (!ratio) return '';
  const exactSizeMatch = ratio.match(/^(\d+)\s*x\s*(\d+)$/i);
  if (!exactSizeMatch) return ratio.replace(/\s+/g, '');
  const width = Number(exactSizeMatch[1]);
  const height = Number(exactSizeMatch[2]);
  if (!width || !height) return ratio;
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  const divisor = gcd(width, height);
  return `${width / divisor}:${height / divisor}`;
}

/**
 * Rewrites the storage keys on album and job rows through an old-key → new-key
 * map, for rows that follow their files into another project folder.
 *
 * The map is keyed by bare storage keys, but a row can hold a full presigned
 * URL for the same object — `presignIfKey` exists because that happens.
 * Normalising first means such a row is rewritten like any other instead of
 * keeping a URL that points back at the source folder.
 */
function createStorageKeyRemapper(keyMap: Record<string, string>, bucket?: string) {
  const lookup = (value: string): string | undefined => {
    const direct = keyMap[value];
    if (direct) return direct;
    if (!bucket) return undefined;
    const key = stripToKey(value, bucket);
    return key ? keyMap[key] : undefined;
  };
  const remapKey = (value: unknown): string | null => {
    if (typeof value !== 'string' || !value) return (value as string) ?? null;
    return lookup(value) ?? value;
  };
  const remapKeyList = (values: unknown): Prisma.InputJsonValue | typeof Prisma.DbNull => {
    if (!Array.isArray(values)) return Prisma.DbNull;
    return values.map((value) => (typeof value === 'string' ? (lookup(value) ?? value) : value)) as Prisma.InputJsonValue;
  };
  const remapSnapshot = (snapshot: unknown): Prisma.InputJsonValue | typeof Prisma.DbNull => {
    if (!Array.isArray(snapshot)) return Prisma.DbNull;
    return snapshot.map((entry) => {
      if (!entry || typeof entry !== 'object') return entry;
      const item = entry as Record<string, unknown>;
      return {
        ...item,
        value: remapKey(item.value),
        thumbnailUrl: remapKey(item.thumbnailUrl),
        optimizedUrl: remapKey(item.optimizedUrl),
      };
    }) as Prisma.InputJsonValue;
  };
  return { remapKey, remapKeyList, remapSnapshot };
}

/** A JSON column read back from one row, in the shape a create on another row takes. */
function copyJsonColumn(value: Prisma.JsonValue | null): Prisma.InputJsonValue | typeof Prisma.DbNull {
  return value === null ? Prisma.DbNull : (value as Prisma.InputJsonValue);
}

/**
 * Keep the well-formed `{ libraryId, itemId }` entries of a stored or sent
 * source list, each item once; none left reads as no sources.
 */
export function normalizeSourceItems(value: unknown): SourceLibraryItem[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = new Map<string, SourceLibraryItem>();
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const { libraryId, itemId } = entry as Record<string, unknown>;
    if (typeof libraryId !== 'string' || typeof itemId !== 'string' || !libraryId || !itemId) continue;
    if (!items.has(itemId)) items.set(itemId, { libraryId, itemId });
  }
  return items.size > 0 ? Array.from(items.values()) : undefined;
}

function sourceItemsColumn(value: unknown): Prisma.InputJsonValue | typeof Prisma.DbNull {
  return (normalizeSourceItems(value) as unknown as Prisma.InputJsonValue | undefined) ?? Prisma.DbNull;
}

/** An album item carries at most this many tags, each at most this long. */
export const ALBUM_TAG_MAX_COUNT = 30;
export const ALBUM_TAG_MAX_LENGTH = 64;

/**
 * Trim, drop empties, cap length, de-duplicate case-insensitively (keeping the
 * first spelling seen) and cap the count. Album tags are compared and filtered
 * as exact strings, so normalising on write is what keeps "Hero" and "hero "
 * from becoming two facets of the same thing.
 */
export function normalizeAlbumTags(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const tag = value.trim().slice(0, ALBUM_TAG_MAX_LENGTH);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
    if (tags.length >= ALBUM_TAG_MAX_COUNT) break;
  }
  return tags;
}

type AlbumCover = Pick<Prisma.AlbumItemGetPayload<{}>, 'id' | 'thumbnailUrl' | 'optimizedUrl' | 'imageUrl'>;

/** Job states a merge cannot carry: the queue still owns these rows and would write back into the source. */
const MERGE_BLOCKING_JOB_STATUSES = ['pending', 'processing'];

/** The rows a merge planned its file copies for, by id. */
export interface ProjectMergePlan {
  jobIds: string[];
  itemIds: string[];
  trashIds: string[];
  noteIds?: string[];
}

export interface ProjectMergeResult {
  mergedJobs: number;
  mergedItems: number;
  mergedBatches: number;
  mergedTrash: number;
  mergedNotes: number;
}

export interface SaveAlbumItemHdrInput {
  preset?: string | null;
  stops: number;
  knee: number;
  curve: number;
  sat: number;
  gainMapQuality: number;
  gainMapScale: number;
  paramsHash: string;
  status: string;
  gainMapKey?: string | null;
  gainMapSize?: number | null;
  optGainMapKey?: string | null;
  optGainMapSize?: number | null;
  gainMapMetadata?: unknown;
  generatedHash?: string | null;
  error?: string | null;
  generatedAt?: number | null;
}

/** The source still has queued or running jobs, so it cannot be merged yet. */
export class ProjectMergeBlockedError extends Error {
  constructor(public readonly pending: number, public readonly processing: number) {
    super('Project has queued or running jobs');
    this.name = 'ProjectMergeBlockedError';
  }
}

/** The source changed between planning the merge and running it; nothing was moved. */
export class ProjectMergeConflictError extends Error {
  constructor() {
    super('Project changed while it was being merged');
    this.name = 'ProjectMergeConflictError';
  }
}

function sameIdSet(rows: { id: string }[], ids: string[]): boolean {
  if (rows.length !== new Set(ids).size) return false;
  const planned = new Set(ids);
  return rows.every((row) => planned.has(row.id));
}

/** A remapped JSON column as a plain value for a `jsonb_to_recordset` payload, where SQL NULL is JSON null. */
function payloadJson(value: unknown): unknown {
  return value === Prisma.DbNull || value === Prisma.JsonNull ? null : value;
}

/**
 * A job being worked on by a cloud provider stays until it finishes. One on the
 * user's own runner can go at any time: its task goes with it, and the runner stops.
 */
const DELETABLE_JOB = {
  OR: [{ status: { not: 'processing' } }, { provider: { is: { type: 'RemixRunner' } } }],
} satisfies Prisma.JobWhereInput;

export class ProjectRepository {
  constructor(private prisma: PrismaClient, private ownership: StorageOwnership) {}

  /**
   * Refuses values that name files outside the account. Values the project
   * already holds pass, so one bad step from an earlier version does not block
   * every later save.
   */
  private async assertOwnFiles(userId: string, projectId: string, values: readonly unknown[]): Promise<void> {
    const foreign = await this.ownership.foreign(userId, values);
    if (foreign.length === 0) return;

    const [steps, jobs] = await Promise.all([
      this.prisma.workflowItem.findMany({
        where: { projectId, project: { userId } },
        select: { type: true, value: true, thumbnailUrl: true, optimizedUrl: true },
      }),
      this.prisma.job.findMany({
        where: { projectId, userId },
        select: { imageContexts: true, videoContexts: true, audioContexts: true, workflowSnapshot: true, comfyInputs: true },
      }),
    ]);
    const held = new Set<unknown>([...workflowFiles(steps), ...jobs.flatMap(jobFiles)]);
    if (foreign.some((value) => !held.has(value))) throw new ForeignFileError();
  }

  private toNullableJsonArray(value: string[] | null | undefined): Prisma.InputJsonValue | typeof Prisma.DbNull {
    return value == null ? Prisma.DbNull : value;
  }

  private async assertOwnedProject(userId: string, projectId: string): Promise<void> {
    const project = await this.prisma.project.findFirst({
      where: { id: projectId, userId, deletedAt: null },
      select: { id: true },
    });

    if (!project) {
      throw new Error('Project not found');
    }
  }

  /**
   * `summary` leaves out each project's cover item and storage total, which a
   * plain list of names and album counts has no use for and which cost a scan
   * of every album, trash and export row the listed projects own.
   */
  async getUserProjects(userId: string, page: number = 1, limit: number = 50, q?: string, status?: ProjectStatus | 'all', nameOnly: boolean = false, summary: boolean = false, groupId?: string, excludeAgentBlocked: boolean = false): Promise<{ items: Project[], total: number, page: number, pages: number }> {
    const skip = (page - 1) * limit;

    const where: any = { userId, deletedAt: null, ...(excludeAgentBlocked ? { agentBlocked: false } : {}) };
    if (groupId === 'none') {
      where.groupId = null;
    } else if (groupId) {
      const groupExists = await this.prisma.projectGroup.findFirst({ where: { id: groupId, userId }, select: { id: true } });
      if (!groupExists) {
        const err = new Error('Project group not found.');
        (err as any).code = 'group_not_found';
        throw err;
      }
      where.groupId = groupId;
    }
    if (status && status !== 'all') {
      where.status = status;
    }
    if (q) {
      where.OR = nameOnly
        ? [
            { name: { contains: q, mode: 'insensitive' } },
          ]
        : [
            { name: { contains: q, mode: 'insensitive' } },
            { id: { contains: q, mode: 'insensitive' } },
            { description: { contains: q, mode: 'insensitive' } },
          ];
    }

    const [total, projects] = await Promise.all([
      this.prisma.project.count({ where }),
      this.prisma.project.findMany({
        where,
        skip,
        take: limit,
        include: {
          group: { select: { id: true, name: true } },
          _count: { select: { jobs: true, albumItems: true } },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      }),
    ]);

    const projectIds = projects.map((p) => p.id);
    const projectSizes: Record<string, number> = {};
    let covers = new Map<string, AlbumCover>();

    if (projectIds.length > 0 && !summary) {
      const [latestItems, sizes] = await Promise.all([
        this.getAlbumCovers(projectIds),
        this.getProjectSizes(userId, projectIds),
      ]);
      covers = latestItems;
      Object.assign(projectSizes, sizes);
    }

    const mappedProjects = projects.map((p) => ({
      id: p.id,
      name: p.name,
      description: (p as any).description ?? undefined,
      groupId: p.groupId ?? null,
      group: p.group ? { id: p.group.id, name: p.group.name } : null,
      type: (p as any).type ?? 'image',
      status: ((p as any).status ?? 'active') as ProjectStatus,
      albumAgentBlocked: p.albumAgentBlocked,
      agentBlocked: p.agentBlocked,
      createdAt: p.createdAt.getTime(),
      workflow: [],
      jobs: [],
      album: covers.has(p.id) ? [covers.get(p.id) as any] : [],
      jobCount: p._count.jobs,
      albumCount: p._count.albumItems,
      totalSize: projectSizes[p.id] || 0,
      providerId: p.providerId ?? undefined,
      aspectRatio: p.aspectRatio ?? undefined,
      quality: p.quality ?? undefined,
      format: p.format as Project['format'] ?? undefined,
      shuffle: p.shuffle ?? undefined,
      modelConfigId: p.modelConfigId ?? undefined,
      prefix: p.prefix ?? undefined,
      background: (p as any).background ?? undefined,
      // Only what lists need: whether a Civitai project makes images or videos.
      ...(p.type === 'civitai' && (p.civitaiConfig as CivitaiGenerationConfig | null)?.mediaType
        ? { civitaiConfig: { mediaType: (p.civitaiConfig as CivitaiGenerationConfig).mediaType } }
        : {}),
    }));

    return {
      items: mappedProjects,
      total,
      page,
      pages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  /**
   * Bytes each project holds in storage: its album, its trash, its exports
   * and the Ultra HDR gain maps of album and trash items.
   */
  async getProjectSizes(userId: string, projectIds: string[]): Promise<Record<string, number>> {
    const projectSizes: Record<string, number> = {};
    if (projectIds.length === 0) return projectSizes;
    const where = { userId, projectId: { in: projectIds } };
    const mediaSum = { size: true, optimizedSize: true, thumbnailSize: true } as const;
    const [albumSums, trashSums, exportSums, gainMaps] = await Promise.all([
      this.prisma.albumItem.groupBy({ by: ['projectId'], where, _sum: mediaSum }),
      this.prisma.trashItem.groupBy({ by: ['projectId'], where, _sum: mediaSum }),
      this.prisma.exportTask.groupBy({ by: ['projectId'], where, _sum: { size: true } }),
      this.getHdrGainMapBytes(userId, projectIds),
    ]);

    const add = (projectId: string | null, ...sizes: (bigint | null)[]) => {
      if (!projectId) return;
      const s = sizes.reduce((total, size) => total + Number(size || 0), 0);
      projectSizes[projectId] = (projectSizes[projectId] || 0) + s;
    };
    for (const row of albumSums) add(row.projectId, row._sum.size, row._sum.optimizedSize, row._sum.thumbnailSize);
    for (const row of trashSums) add(row.projectId, row._sum.size, row._sum.optimizedSize, row._sum.thumbnailSize);
    for (const row of exportSums) add(row.projectId, row._sum.size);
    for (const bytes of [gainMaps.album, gainMaps.trash]) {
      for (const [projectId, size] of bytes) projectSizes[projectId] = (projectSizes[projectId] || 0) + size;
    }
    return projectSizes;
  }

  /**
   * Each project's newest album item, keyed by project. A nested `take: 1`
   * include would do this too, but Prisma pages nested relations in memory:
   * it reads every album item of every listed project to keep one each.
   */
  async getAlbumCovers(projectIds: string[]): Promise<Map<string, AlbumCover>> {
    const rows = await this.prisma.$queryRaw<Array<AlbumCover & { projectId: string }>>`
      SELECT p.id AS "projectId", a."id", a."thumbnailUrl", a."optimizedUrl", a."imageUrl"
      FROM unnest(${projectIds}::text[]) AS p(id)
      CROSS JOIN LATERAL (
        SELECT "id", "thumbnailUrl", "optimizedUrl", "imageUrl"
        FROM "AlbumItem"
        WHERE "projectId" = p.id
        ORDER BY "createdAt" DESC, "id" DESC
        LIMIT 1
      ) a
    `;
    return new Map(rows.map(({ projectId, ...cover }) => [projectId, cover]));
  }

  async getProject(userId: string, projectId: string): Promise<Project | null> {
    const p = await this.prisma.project.findFirst({
      where: { id: projectId, userId, deletedAt: null },
      include: {
        group: { select: { id: true, name: true } },
        _count: { select: { jobs: true, albumItems: true, notes: true } },
      },
    });
    if (!p) return null;

    return {
      id: p.id,
      name: p.name,
      description: (p as any).description ?? undefined,
      groupId: p.groupId ?? null,
      group: p.group ? { id: p.group.id, name: p.group.name } : null,
      jobCount: p._count.jobs,
      albumCount: p._count.albumItems,
      noteCount: p._count.notes,
      type: (p as any).type ?? 'image',
      status: ((p as any).status ?? 'active') as ProjectStatus,
      createdAt: p.createdAt.getTime(),
      providerId: p.providerId ?? undefined,
      aspectRatio: p.aspectRatio ?? undefined,
      quality: p.quality ?? undefined,
      format: p.format as Project['format'] ?? undefined,
      shuffle: p.shuffle ?? undefined,
      modelConfigId: p.modelConfigId ?? undefined,
      prefix: p.prefix ?? undefined,
      background: (p as any).background ?? undefined,
      systemPrompt: (p as any).systemPrompt ?? undefined,
      temperature: (p as any).temperature ?? undefined,
      maxTokens: (p as any).maxTokens ?? undefined,
      duration: (p as any).duration ?? undefined,
      resolution: (p as any).resolution ?? undefined,
      sound: (p as any).sound ?? undefined,
      singleFrame: (p as any).singleFrame ?? undefined,
      lastQueueCount: (p as any).lastQueueCount ?? undefined,
      showDisabledItems: (p as any).showDisabledItems ?? undefined,
      comfyUrl: (p as any).comfyUrl ?? undefined,
      comfyWorkflow: (p as any).comfyWorkflow ?? undefined,
      comfyPassword: (p as any).comfyPassword ?? undefined,
      civitaiConfig: (p as any).civitaiConfig ?? undefined,
      hdrEnabled: Boolean((p as any).hdrEnabled),
      hdrDefaultParams: (p as any).hdrDefaultParams ?? undefined,
      albumAgentBlocked: p.albumAgentBlocked,
      agentBlocked: p.agentBlocked,
      jobs: [],
      workflow: [],
      album: [],
    };
  }

  async getProjectWorkflow(userId: string, projectId: string): Promise<WorkflowItem[]> {
    return (await this.getProjectWorkflowState(userId, projectId)).items;
  }

  /** The workflow with its version, which a save passes back to show what it started from. */
  async getProjectWorkflowState(userId: string, projectId: string): Promise<{ items: WorkflowItem[]; workflowHash: string }> {
    const rows = await this.prisma.workflowItem.findMany({
      where: { projectId, project: { userId } },
      orderBy: [{ order: 'asc' }, { id: 'asc' }],
    });
    return { items: rows.map((w) => this.mapWorkflow(w)), workflowHash: workflowHash(rows) };
  }

  async getProjectJobs(userId: string, projectId: string, options: { excludeStatus?: string[]; includeWorkflowSnapshot?: boolean } = {}): Promise<Job[]> {
    const where: any = { projectId, userId };
    if (options.excludeStatus && options.excludeStatus.length > 0) {
      where.status = { notIn: options.excludeStatus };
    }
    const jobs = await this.prisma.job.findMany({
      where,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      // Every job carries a copy of the workflow; lists rarely need it.
      omit: { workflowSnapshot: !options.includeWorkflowSnapshot },
    });
    return jobs.map((j) => this.mapJob(j, { includeWorkflowSnapshot: options.includeWorkflowSnapshot }));
  }

  async getProjectJobsByIds(userId: string, projectId: string, jobIds: string[], options: { includeWorkflowSnapshot?: boolean } = {}): Promise<Job[]> {
    const ids = Array.from(new Set(jobIds.map((id) => id.trim()).filter(Boolean)));
    if (ids.length === 0) return [];

    const jobs = await this.prisma.job.findMany({
      where: { projectId, userId, id: { in: ids } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      omit: { workflowSnapshot: !options.includeWorkflowSnapshot },
    });
    return jobs.map((j) => this.mapJob(j, { includeWorkflowSnapshot: options.includeWorkflowSnapshot }));
  }

  async findProjectJobsForStart(
    userId: string,
    projectId: string,
    options: { mode: 'allDrafts' | 'selected'; jobIds?: string[] },
  ): Promise<Array<Pick<Job, 'id' | 'status'>>> {
    const where: any = { projectId, userId };

    if (options.mode === 'allDrafts') {
      where.status = 'draft';
    } else {
      const ids = Array.from(new Set((options.jobIds || []).map((id) => id.trim()).filter(Boolean)));
      if (ids.length === 0) return [];
      where.id = { in: ids };
      where.status = { in: ['draft', 'failed', 'pending'] };
    }

    const jobs = await this.prisma.job.findMany({
      where,
      select: { id: true, status: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });

    return jobs.map((job) => ({
      id: job.id,
      status: job.status as Job['status'],
    }));
  }

  async countPendingProjectJobs(userId: string, projectId: string): Promise<number> {
    return this.prisma.job.count({
      where: { projectId, userId, status: 'pending' },
    });
  }

  async countProjectJobsByStatus(userId: string, projectId: string): Promise<Record<Job['status'], number>> {
    const rows = await this.prisma.job.groupBy({
      by: ['status'],
      where: { projectId, userId },
      _count: { _all: true },
    });

    const counts: Record<Job['status'], number> = {
      draft: 0,
      pending: 0,
      processing: 0,
      completed: 0,
      failed: 0,
    };
    for (const row of rows) {
      const status = row.status as Job['status'];
      if (status in counts) counts[status] += row._count._all;
    }
    return counts;
  }

  /**
   * Append jobs to a project without touching the ones already there.
   *
   * `saveJobs` (the bulk client snapshot path) deletes every draft/pending/
   * failed row missing from the list it is given, so it cannot be used to add
   * a batch of drafts on its own. Callers that only want to append — the MCP
   * draft tool, for instance — go through here instead.
   */
  async createProjectJobs(userId: string, projectId: string, jobs: Job[]): Promise<number> {
    await this.assertOwnedProject(userId, projectId);
    if (jobs.length === 0) return 0;
    await this.assertOwnFiles(userId, projectId, jobs.flatMap(jobFiles));

    const hdr = jobs.some((job) => (job.status ?? 'draft') === 'pending') ? await this.jobHdrColumn(projectId) : undefined;
    const rows = jobs.map((job) => ({
      id: job.id,
      projectId,
      userId,
      prompt: job.prompt,
      status: job.status ?? 'draft',
      imageContexts: job.imageContexts ?? [],
      videoContexts: job.videoContexts ?? [],
      audioContexts: job.audioContexts ?? [],
      modelConfigId: job.modelConfigId ?? null,
      aspectRatio: job.aspectRatio ?? null,
      quality: job.quality ?? null,
      format: job.format ?? null,
      duration: job.duration ?? null,
      resolution: job.resolution ?? null,
      sound: job.sound ?? null,
      singleFrame: job.singleFrame ?? null,
      background: (job as any).background ?? null,
      filename: job.filename ?? null,
      tags: job.tags ?? null,
      sourceItems: sourceItemsColumn(job.sourceItems),
      providerId: job.providerId ?? null,
      workflowSnapshot: job.workflowSnapshot ?? null,
      comfyInputs: job.comfyInputs ?? null,
      civitaiParams: job.civitaiParams ?? null,
      loras: job.loras?.length ? job.loras : null,
      ...((job.status ?? 'draft') === 'pending' ? { hdr } : {}),
      createdAt: job.createdAt ? new Date(job.createdAt) : new Date(),
    }));

    // One statement per batch keeps each insert under Postgres's limit on bound
    // parameters; the transaction keeps the whole set all-or-nothing.
    const batches = [];
    for (let start = 0; start < rows.length; start += JOB_INSERT_BATCH_SIZE) {
      batches.push(this.prisma.job.createMany({ data: rows.slice(start, start + JOB_INSERT_BATCH_SIZE) as any }));
    }
    const results = await this.prisma.$transaction(batches);
    return results.reduce((sum, result) => sum + result.count, 0);
  }

  async startProjectJobs(userId: string, projectId: string, jobIds: string[], batchId?: string): Promise<number> {
    const ids = Array.from(new Set(jobIds.map((id) => id.trim()).filter(Boolean)));
    if (ids.length === 0) return 0;

    const hdr = await this.jobHdrColumn(projectId);
    const result = await this.prisma.job.updateMany({
      where: {
        projectId,
        userId,
        id: { in: ids },
        status: { in: ['draft', 'failed', 'pending'] },
      },
      data: {
        status: 'pending',
        error: null,
        hdr,
        ...(batchId !== undefined ? { batchId } : {}),
      },
    });

    return result.count;
  }

  async getProjectAlbum(
    userId: string,
    projectId: string,
    options: {
      page?: number;
      limit?: number;
      sort?: AlbumItemSort;
      aspectRatios?: string[];
      tags?: string[];
      tagMatch?: 'all' | 'any';
      q?: string;
    } = {},
  ): Promise<{
    items: AlbumItem[];
    total: number;
    page: number;
    pages: number;
    totalSize: number;
    aspectRatioCounts: { ratio: string; count: number }[];
    tagCounts: { tag: string; count: number }[];
  }> {
    const page = options.page ?? 1;
    const limit = options.limit ?? 500;
    const sort: AlbumItemSort = options.sort ?? 'newest';

    const [ratioRows, sizeAgg, tagCounts, gainMaps] = await Promise.all([
      this.prisma.albumItem.groupBy({
        by: ['aspectRatio'],
        where: { projectId, userId },
        _count: { _all: true },
      }),
      this.prisma.albumItem.aggregate({
        where: { projectId, userId },
        _sum: { size: true, optimizedSize: true, thumbnailSize: true },
      }),
      this.getAlbumTagCounts(userId, projectId),
      this.getHdrGainMapBytes(userId, [projectId]),
    ]);

    const normalizedCounts = new Map<string, number>();
    const rawByNormalized = new Map<string, string[]>();
    for (const row of ratioRows) {
      const raw = row.aspectRatio ?? '';
      const normalized = normalizeAspectRatio(raw);
      if (!normalized) continue;
      const count = (row._count as any)._all ?? 0;
      normalizedCounts.set(normalized, (normalizedCounts.get(normalized) || 0) + count);
      const list = rawByNormalized.get(normalized) || [];
      list.push(raw);
      rawByNormalized.set(normalized, list);
    }
    const aspectRatioCounts = Array.from(normalizedCounts.entries())
      .map(([ratio, count]) => ({ ratio, count }))
      .sort((a, b) => {
        const toNumber = (value: string) => {
          const [w, h] = value.split(':').map(Number);
          if (!w || !h) return Number.POSITIVE_INFINITY;
          return w / h;
        };
        const numericDiff = toNumber(a.ratio) - toNumber(b.ratio);
        return Number.isFinite(numericDiff) && numericDiff !== 0 ? numericDiff : a.ratio.localeCompare(b.ratio);
      });

    const where: any = { projectId, userId };
    if (options.aspectRatios && options.aspectRatios.length > 0) {
      const rawValues = new Set<string>();
      for (const r of options.aspectRatios) {
        (rawByNormalized.get(r) || []).forEach((raw) => rawValues.add(raw));
      }
      where.aspectRatio = { in: Array.from(rawValues) };
    }
    // Tags are stored as a JSON array, so "carries this tag" is a containment
    // test. `all` asks for one array containing every tag at once; `any` is a
    // containment test per tag, OR-ed together.
    const filterTags = normalizeAlbumTags(options.tags);
    if (filterTags.length > 0) {
      if ((options.tagMatch ?? 'all') === 'any') {
        where.OR = filterTags.map((tag) => ({ tags: { array_contains: [tag] } }));
      } else {
        where.tags = { array_contains: filterTags };
      }
    }

    // Media names are stored in the imageUrl storage key; text albums also
    // expose their generated content as a searchable label.
    const search = options.q?.trim();
    if (search) {
      where.AND = [
        ...(Array.isArray(where.AND) ? where.AND : []),
        {
          OR: [
            { imageUrl: { contains: search, mode: 'insensitive' } },
            { prompt: { contains: search, mode: 'insensitive' } },
            { textContent: { contains: search, mode: 'insensitive' } },
          ],
        },
      ];
    }

    const skip = (page - 1) * limit;
    const orderBy = albumOrderBy(sort);

    const [total, items] = await Promise.all([
      this.prisma.albumItem.count({ where }),
      this.prisma.albumItem.findMany({ where, skip, take: limit, orderBy, include: { hdr: true } }),
    ]);

    return {
      items: items.map((a) => this.mapAlbumItem(a)),
      total,
      page,
      pages: Math.max(1, Math.ceil(total / limit)),
      totalSize:
        Number(sizeAgg._sum.size || 0) +
        Number(sizeAgg._sum.optimizedSize || 0) +
        Number(sizeAgg._sum.thumbnailSize || 0) +
        (gainMaps.album.get(projectId) ?? 0),
      aspectRatioCounts,
      tagCounts,
    };
  }

  /**
   * Every tag used anywhere in one project's album, with how many items carry
   * it. Counted in SQL by unnesting the JSON array — Prisma cannot group by a
   * value inside a JSON column. The counts describe the whole album, not the
   * filtered page, so the facet list stays stable as filters are applied.
   */
  async getAlbumTagCounts(userId: string, projectId: string): Promise<{ tag: string; count: number }[]> {
    const rows = await this.prisma.$queryRaw<{ tag: string; count: number }[]>`
      SELECT tag, COUNT(*)::int AS count
      FROM "AlbumItem",
        LATERAL jsonb_array_elements_text(
          CASE WHEN jsonb_typeof("tags") = 'array' THEN "tags" ELSE '[]'::jsonb END
        ) AS tag
      WHERE "projectId" = ${projectId} AND "userId" = ${userId}
      GROUP BY tag
      ORDER BY count DESC, tag ASC
    `;
    return rows.map((row) => ({ tag: row.tag, count: Number(row.count) }));
  }

  async getProjectCompletedJobs(
    userId: string,
    projectId: string,
    options: { page?: number; limit?: number; sort?: 'newest' | 'oldest' } = {},
  ): Promise<{ items: Job[]; total: number; page: number; pages: number }> {
    const page = options.page ?? 1;
    const limit = options.limit ?? 500;
    const sort = options.sort ?? 'newest';

    const where = { projectId, userId, status: 'completed' as const };
    const skip = (page - 1) * limit;
    const orderBy = sort === 'oldest'
      ? [{ createdAt: 'asc' as const }, { id: 'asc' as const }]
      : [{ createdAt: 'desc' as const }, { id: 'desc' as const }];

    const [total, jobs] = await Promise.all([
      this.prisma.job.count({ where }),
      this.prisma.job.findMany({ where, skip, take: limit, orderBy }),
    ]);

    return {
      items: jobs.map((j) => this.mapJob(j)),
      total,
      page,
      pages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  async getAllProjectAlbumItems(userId: string, projectId: string): Promise<AlbumItem[]> {
    const items = await this.prisma.albumItem.findMany({
      where: { projectId, userId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      include: { hdr: true },
    });
    return items.map((a) => this.mapAlbumItem(a));
  }

  private async assertOwnedGroup(userId: string, groupId: string): Promise<void> {
    const group = await this.prisma.projectGroup.findFirst({ where: { id: groupId, userId }, select: { id: true } });
    if (!group) {
      const err = new Error('Project group not found.');
      (err as any).code = 'group_not_found';
      throw err;
    }
  }

  async createProject(userId: string, project: Project): Promise<void> {
    if (project.groupId) {
      await this.assertOwnedGroup(userId, project.groupId);
    }
    await this.assertOwnFiles(userId, project.id, [...workflowFiles(project.workflow ?? []), ...(project.jobs ?? []).flatMap(jobFiles)]);
    await this.prisma.project.create({
      data: {
        id: project.id,
        userId,
        groupId: project.groupId ?? null,
        name: project.name,
        description: project.description ?? null,
        type: project.type ?? 'image',
        status: project.status ?? 'active',
        createdAt: project.createdAt ? new Date(project.createdAt) : new Date(),
        providerId: project.providerId ?? null,
        aspectRatio: project.aspectRatio ?? null,
        quality: project.quality ?? null,
        format: project.format ?? null,
        shuffle: project.shuffle ?? null,
        modelConfigId: project.modelConfigId ?? null,
        prefix: project.prefix ?? null,
        background: (project as any).background ?? null,
        systemPrompt: project.systemPrompt ?? null,
        temperature: project.temperature ?? null,
        maxTokens: project.maxTokens ?? null,
        duration: project.duration ?? null,
        resolution: project.resolution ?? null,
        sound: project.sound ?? null,
        singleFrame: project.singleFrame ?? null,
        lastQueueCount: project.lastQueueCount ?? null,
        showDisabledItems: project.showDisabledItems ?? null,
        comfyUrl: project.comfyUrl ?? null,
        comfyWorkflow: project.comfyWorkflow ?? undefined,
        comfyPassword: project.comfyPassword ?? null,
        civitaiConfig: project.civitaiConfig ?? undefined,
        hdrEnabled: Boolean(project.hdrEnabled),
        hdrDefaultParams: project.hdrDefaultParams ?? undefined,
        albumAgentBlocked: Boolean(project.albumAgentBlocked),
        agentBlocked: Boolean(project.agentBlocked),
      } as any,
    });

    if (project.jobs?.length) await this.saveJobs(userId, project.id, project.jobs);
    if (project.workflow?.length) await this.saveWorkflow(userId, project.id, project.workflow);
  }

  /**
   * Writes the fields given. A workflow save is checked against the stored workflow first (see
   * `checkWorkflowSave`); it returns the workflow's new version.
   */
  async updateProject(userId: string, projectId: string, updates: Partial<Project>, options: SaveWorkflowOptions = {}): Promise<{ workflowHash?: string }> {
    await this.assertOwnedProject(userId, projectId);
    await this.assertOwnFiles(userId, projectId, [...workflowFiles(updates.workflow ?? []), ...(updates.jobs ?? []).flatMap(jobFiles)]);

    const data: any = {};
    if (updates.name !== undefined) data.name = updates.name;
    if (updates.description !== undefined) data.description = updates.description ?? null;
    if (updates.groupId !== undefined) {
      if (updates.groupId) await this.assertOwnedGroup(userId, updates.groupId);
      data.groupId = updates.groupId ?? null;
    }
    if (updates.status !== undefined) data.status = updates.status;
    if (updates.providerId !== undefined) data.providerId = updates.providerId ?? null;
    if (updates.aspectRatio !== undefined) data.aspectRatio = updates.aspectRatio ?? null;
    if (updates.quality !== undefined) data.quality = updates.quality ?? null;
    if (updates.format !== undefined) data.format = updates.format ?? null;
    if (updates.shuffle !== undefined) data.shuffle = updates.shuffle ?? null;
    if (updates.modelConfigId !== undefined) data.modelConfigId = updates.modelConfigId ?? null;
    if (updates.prefix !== undefined) data.prefix = updates.prefix ?? null;
    if ((updates as any).background !== undefined) data.background = (updates as any).background ?? null;
    if (updates.systemPrompt !== undefined) data.systemPrompt = updates.systemPrompt ?? null;
    if (updates.temperature !== undefined) data.temperature = updates.temperature ?? null;
    if (updates.maxTokens !== undefined) data.maxTokens = updates.maxTokens ?? null;
    if (updates.duration !== undefined) data.duration = updates.duration ?? null;
    if (updates.resolution !== undefined) data.resolution = updates.resolution ?? null;
    if (updates.sound !== undefined) data.sound = updates.sound ?? null;
    if (updates.singleFrame !== undefined) data.singleFrame = updates.singleFrame ?? null;
    if (updates.lastQueueCount !== undefined) data.lastQueueCount = updates.lastQueueCount ?? null;
    if (updates.showDisabledItems !== undefined) data.showDisabledItems = updates.showDisabledItems ?? null;
    if (updates.comfyUrl !== undefined) data.comfyUrl = updates.comfyUrl ?? null;
    if (updates.hdrEnabled !== undefined) data.hdrEnabled = Boolean(updates.hdrEnabled);
    if (updates.albumAgentBlocked !== undefined) data.albumAgentBlocked = Boolean(updates.albumAgentBlocked);
    if (updates.agentBlocked !== undefined) data.agentBlocked = Boolean(updates.agentBlocked);
    if (updates.hdrDefaultParams !== undefined) {
      data.hdrDefaultParams = updates.hdrDefaultParams ? normalizeUltraHdrParams(updates.hdrDefaultParams) : Prisma.DbNull;
    }
    if (updates.comfyWorkflow !== undefined) data.comfyWorkflow = updates.comfyWorkflow ?? Prisma.DbNull;
    if (updates.comfyPassword !== undefined) data.comfyPassword = updates.comfyPassword ?? null;
    if (updates.civitaiConfig !== undefined) data.civitaiConfig = updates.civitaiConfig ?? Prisma.DbNull;

    if (Object.keys(data).length > 0) {
      await this.prisma.project.updateMany({ where: { id: projectId, userId, deletedAt: null }, data: data as any });
    }

    if (updates.jobs !== undefined) await this.saveJobs(userId, projectId, updates.jobs);
    if (updates.workflow !== undefined) {
      return { workflowHash: await this.saveWorkflow(userId, projectId, updates.workflow, options) };
    }
    return {};
  }

  async deleteProject(userId: string, projectId: string): Promise<void> {
    await this.prisma.project.deleteMany({ where: { id: projectId, userId } });
  }

  async getJob(userId: string, projectId: string, jobId: string): Promise<Job | null> {
    const j = await this.prisma.job.findFirst({
      where: { id: jobId, projectId, userId },
    });
    if (!j) return null;
    return this.mapJob(j, { includeWorkflowSnapshot: true });
  }

  async updateJob(userId: string, projectId: string, jobId: string, updates: Partial<Job>): Promise<void> {
    const data: any = {};
    if (updates.status !== undefined) data.status = updates.status;
    if (updates.imageUrl !== undefined) data.imageUrl = updates.imageUrl ?? null;
    if (updates.thumbnailUrl !== undefined) data.thumbnailUrl = updates.thumbnailUrl ?? null;
    if (updates.optimizedUrl !== undefined) data.optimizedUrl = updates.optimizedUrl ?? null;
    if (updates.error !== undefined) data.error = updates.error ?? null;
    if (updates.resultText !== undefined) data.resultText = updates.resultText ?? null;
    if (updates.taskId !== undefined) data.taskId = updates.taskId ?? null;
    if (updates.filename !== undefined) data.filename = updates.filename ?? null;
    if (updates.format !== undefined) data.format = updates.format ?? null;
    if (updates.duration !== undefined) data.duration = updates.duration ?? null;
    if (updates.resolution !== undefined) data.resolution = updates.resolution ?? null;
    if (updates.sound !== undefined) data.sound = updates.sound ?? null;
    if (updates.singleFrame !== undefined) data.singleFrame = updates.singleFrame ?? null;
    if (updates.comfyInputs !== undefined) data.comfyInputs = updates.comfyInputs ?? Prisma.DbNull;
    if (updates.civitaiParams !== undefined) data.civitaiParams = updates.civitaiParams ?? Prisma.DbNull;
    if (updates.size !== undefined) data.size = updates.size != null ? BigInt(updates.size) : null;
    if ((updates as any).optimizedSize !== undefined) data.optimizedSize = (updates as any).optimizedSize != null ? BigInt((updates as any).optimizedSize) : null;
    if ((updates as any).thumbnailSize !== undefined) data.thumbnailSize = (updates as any).thumbnailSize != null ? BigInt((updates as any).thumbnailSize) : null;

    const result = await this.prisma.job.updateMany({ where: { id: jobId, projectId, userId }, data: data as any });
    if (result.count === 0) {
      console.warn(`[ProjectRepository] updateJob matched 0 rows for job=${jobId} project=${projectId} user=${userId}. Data: ${JSON.stringify(data)}`);
    }
  }

  async deleteProjectJob(userId: string, projectId: string, jobId: string): Promise<void> {
    await this.prisma.job.deleteMany({
      where: { id: jobId, projectId, userId, ...DELETABLE_JOB },
    });
  }

  async deleteProjectJobs(userId: string, projectId: string, jobIds: string[]): Promise<number> {
    const ids = Array.from(new Set(jobIds.map((id) => id.trim()).filter(Boolean)));
    if (ids.length === 0) return 0;

    const result = await this.prisma.job.deleteMany({
      where: { id: { in: ids }, projectId, userId, ...DELETABLE_JOB },
    });
    return result.count;
  }

  async addAlbumItem(userId: string, projectId: string, item: AlbumItem): Promise<void> {
    await this.assertOwnedProject(userId, projectId);

    let batchId: string | null = (item as AlbumItem & { batchId?: string | null }).batchId ?? null;
    if (!batchId && item.jobId) {
      const parentJob = await this.prisma.job.findFirst({
        where: { id: item.jobId, userId },
        select: { batchId: true },
      });
      batchId = parentJob?.batchId ?? null;
    }

    const data = {
      projectId,
      userId,
      jobId: item.jobId ?? null,
      batchId,
      prompt: item.prompt ?? null,
      textContent: item.textContent ?? null,
      imageContexts: this.toNullableJsonArray(item.imageContexts),
      videoContexts: this.toNullableJsonArray(item.videoContexts),
      audioContexts: this.toNullableJsonArray(item.audioContexts),
      tags: item.tags != null ? normalizeAlbumTags(item.tags) : Prisma.DbNull,
      sourceItems: sourceItemsColumn(item.sourceItems),
      imageUrl: item.imageUrl ?? null,
      thumbnailUrl: item.thumbnailUrl ?? null,
      optimizedUrl: item.optimizedUrl ?? null,
      providerId: item.providerId ?? null,
      modelConfigId: item.modelConfigId ?? null,
      aspectRatio: item.aspectRatio ?? null,
      quality: item.quality ?? null,
      format: item.format ?? null,
      duration: item.duration ?? null,
      resolution: item.resolution ?? null,
      civitaiParams: (sanitizeCivitaiConfig(item.civitaiParams) as Prisma.InputJsonValue | undefined) ?? Prisma.DbNull,
      size: item.size != null ? BigInt(item.size) : null,
      optimizedSize: (item as any).optimizedSize != null ? BigInt((item as any).optimizedSize) : null,
      thumbnailSize: (item as any).thumbnailSize != null ? BigInt((item as any).thumbnailSize) : null,
      // Left out when unknown, so a save that never read the column keeps it.
      rawPurgedAt: typeof item.rawPurgedAt === 'number' ? new Date(item.rawPurgedAt) : undefined,
      runner: item.runner ? (item.runner as unknown as Prisma.InputJsonValue) : undefined,
      width: item.width,
      height: item.height,
      createdAt: item.createdAt ? new Date(item.createdAt) : new Date(),
    };

    const existing = await this.prisma.albumItem.findUnique({
      where: { id: item.id },
      select: { id: true, userId: true, projectId: true },
    });

    if (existing && (existing.userId !== userId || existing.projectId !== projectId)) {
      throw new Error('Album item not found');
    }

    if (existing) {
      await this.prisma.albumItem.updateMany({
        where: { id: item.id, projectId, userId },
        data,
      });
      return;
    }

    await this.prisma.albumItem.create({
      data: { id: item.id, ...data },
    });
  }

  async saveAlbumItemHdr(
    userId: string,
    projectId: string,
    albumItemId: string,
    hdr: SaveAlbumItemHdrInput,
  ): Promise<void> {
    const owned = await this.prisma.albumItem.findFirst({
      where: { id: albumItemId, projectId, userId },
      select: { id: true },
    });
    if (!owned) {
      throw new Error('Album item not found');
    }

    const data = {
      preset: hdr.preset ?? null,
      stops: hdr.stops,
      knee: hdr.knee,
      curve: hdr.curve,
      sat: hdr.sat,
      gainMapQuality: hdr.gainMapQuality,
      gainMapScale: hdr.gainMapScale,
      paramsHash: hdr.paramsHash,
      status: hdr.status,
      gainMapKey: hdr.gainMapKey ?? null,
      gainMapSize: hdr.gainMapSize != null ? BigInt(hdr.gainMapSize) : null,
      optGainMapKey: hdr.optGainMapKey ?? null,
      optGainMapSize: hdr.optGainMapSize != null ? BigInt(hdr.optGainMapSize) : null,
      gainMapMetadata: hdr.gainMapMetadata != null ? (hdr.gainMapMetadata as Prisma.InputJsonValue) : Prisma.DbNull,
      generatedHash: hdr.generatedHash ?? null,
      error: hdr.error ?? null,
      generatedAt: hdr.generatedAt != null ? new Date(hdr.generatedAt) : null,
    };

    await this.prisma.albumItemHdr.upsert({
      where: { albumItemId },
      create: {
        albumItemId,
        projectId,
        userId,
        ...data,
      },
      update: data,
    });
  }

  /**
   * Point one album item at new storage keys, leaving every other column as
   * it stands. With `ifImageUrl`, only while the row still holds that key.
   * Returns false when no row matched.
   */
  async updateAlbumItemFiles(
    userId: string,
    projectId: string,
    itemId: string,
    files: Partial<Pick<AlbumItem, 'imageUrl' | 'thumbnailUrl' | 'optimizedUrl'>>,
    options: { ifImageUrl?: string } = {},
  ): Promise<boolean> {
    const data: any = {};
    if (files.imageUrl !== undefined) data.imageUrl = files.imageUrl ?? null;
    if (files.thumbnailUrl !== undefined) data.thumbnailUrl = files.thumbnailUrl ?? null;
    if (files.optimizedUrl !== undefined) data.optimizedUrl = files.optimizedUrl ?? null;

    const where: any = { id: itemId, projectId, userId };
    if (options.ifImageUrl !== undefined) where.imageUrl = options.ifImageUrl;
    if (Object.keys(data).length === 0) {
      return (await this.prisma.albumItem.count({ where })) > 0;
    }
    const result = await this.prisma.albumItem.updateMany({ where, data });
    return result.count > 0;
  }

  /**
   * Record that an image item's original is gone: `imageUrl` now holds what
   * was its optimized copy. Only while the row still holds `ifImageUrl` and
   * has not been purged already. Returns null when no row matched, otherwise
   * the files nothing points at any more (the full-size Ultra HDR gain map).
   */
  async markAlbumItemRawPurged(
    userId: string,
    projectId: string,
    itemId: string,
    file: { imageUrl: string; size: number; ifImageUrl: string },
  ): Promise<string[] | null> {
    return this.prisma.$transaction(async (tx) => {
      const result = await tx.albumItem.updateMany({
        where: { id: itemId, projectId, userId, imageUrl: file.ifImageUrl, rawPurgedAt: null },
        data: {
          imageUrl: file.imageUrl,
          size: BigInt(file.size),
          format: 'jpeg',
          optimizedUrl: null,
          optimizedSize: null,
          // Those of the original. The kept copy may be smaller.
          width: null,
          height: null,
          rawPurgedAt: new Date(),
        },
      });
      if (result.count === 0) return null;

      // The kept file was the optimized copy, so its gain map is the one made
      // from that copy: it becomes the item's only gain map.
      const hdr = await tx.albumItemHdr.findUnique({
        where: { albumItemId: itemId },
        select: { gainMapKey: true, optGainMapKey: true, optGainMapSize: true },
      });
      if (!hdr?.optGainMapKey || hdr.optGainMapKey === hdr.gainMapKey) return [];
      await tx.albumItemHdr.update({
        where: { albumItemId: itemId },
        data: { gainMapKey: hdr.optGainMapKey, gainMapSize: hdr.optGainMapSize },
      });
      return hdr.gainMapKey ? [hdr.gainMapKey] : [];
    });
  }

  /** True while an export of this project is still being built: its archive lists the files it will read. */
  async hasActiveProjectExport(userId: string, projectId: string): Promise<boolean> {
    const count = await this.prisma.exportTask.count({
      where: { userId, projectId, status: { in: ['pending', 'processing'] } },
    });
    return count > 0;
  }

  /** The latest finished project bundle of this project, and whether it reached a drive. */
  async getLatestProjectBundle(userId: string, projectId: string): Promise<{ createdAt: number; savedToDrive: boolean } | null> {
    const tasks = await this.prisma.exportTask.findMany({
      where: { userId, projectId, status: 'completed' },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true, data: true, deliveryTasks: { select: { destination: true, status: true } } },
      take: 50,
    });
    const bundle = tasks.find((task) => (task.data as any)?.sourceType === 'project-bundle');
    if (!bundle) return null;
    return {
      createdAt: bundle.createdAt.getTime(),
      savedToDrive: bundle.deliveryTasks.some((delivery) => delivery.destination === 'drive' && delivery.status === 'completed'),
    };
  }

  /**
   * The media references in the user's jobs that have not settled yet
   * (drafts, queued and running ones), as raw JSON text per job.
   */
  async getUnsettledJobMediaText(userId: string): Promise<string[]> {
    const jobs = await this.prisma.job.findMany({
      where: { userId, status: { in: ['draft', 'pending', 'processing'] } },
      select: { imageContexts: true, workflowSnapshot: true, comfyInputs: true },
    });
    return jobs.map((job) => JSON.stringify([job.imageContexts, job.workflowSnapshot, job.comfyInputs]));
  }

  /**
   * Repoint stored references from one storage key to another across the
   * user's settled jobs, project workflows and album items. `replace` returns
   * the new value for a string, or undefined to keep it. `marker` narrows the
   * rows read to those whose JSON mentions it.
   */
  async rewriteMediaReferences(userId: string, marker: string, replace: (value: string) => string | undefined): Promise<number> {
    const pattern = `%${marker.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const deep = (value: unknown): { value: unknown; changed: boolean } => {
      if (typeof value === 'string') {
        const next = replace(value);
        return next !== undefined && next !== value ? { value: next, changed: true } : { value, changed: false };
      }
      if (Array.isArray(value)) {
        let changed = false;
        const next = value.map((entry) => {
          const result = deep(entry);
          changed ||= result.changed;
          return result.value;
        });
        return { value: changed ? next : value, changed };
      }
      if (value && typeof value === 'object') {
        let changed = false;
        const next: Record<string, unknown> = {};
        for (const [key, entry] of Object.entries(value)) {
          const result = deep(entry);
          changed ||= result.changed;
          next[key] = result.value;
        }
        return { value: changed ? next : value, changed };
      }
      return { value, changed: false };
    };

    let updated = 0;

    const jobs = await this.prisma.$queryRaw<Array<{ id: string; imageContexts: unknown; workflowSnapshot: unknown; comfyInputs: unknown }>>`
      SELECT "id", "imageContexts", "workflowSnapshot", "comfyInputs" FROM "Job"
      WHERE "userId" = ${userId}
        AND "status" NOT IN ('draft', 'pending', 'processing')
        AND ("imageContexts"::text LIKE ${pattern} OR "workflowSnapshot"::text LIKE ${pattern} OR "comfyInputs"::text LIKE ${pattern})`;
    for (const job of jobs) {
      const data: Record<string, unknown> = {};
      for (const column of ['imageContexts', 'workflowSnapshot', 'comfyInputs'] as const) {
        const result = deep(job[column]);
        if (result.changed) data[column] = result.value as Prisma.InputJsonValue;
      }
      if (Object.keys(data).length === 0) continue;
      await this.prisma.job.updateMany({ where: { id: job.id, userId, status: { notIn: ['draft', 'pending', 'processing'] } }, data });
      updated += 1;
    }

    const workflowItems = await this.prisma.workflowItem.findMany({
      where: {
        project: { userId },
        OR: [
          { value: { contains: marker } },
          { optimizedUrl: { contains: marker } },
          { thumbnailUrl: { contains: marker } },
        ],
      },
      select: { id: true, value: true, optimizedUrl: true, thumbnailUrl: true },
    });
    for (const item of workflowItems) {
      const data: Record<string, string> = {};
      for (const column of ['value', 'optimizedUrl', 'thumbnailUrl'] as const) {
        const current = item[column];
        if (!current) continue;
        const next = replace(current);
        if (next !== undefined && next !== current) data[column] = next;
      }
      if (Object.keys(data).length === 0) continue;
      await this.prisma.workflowItem.update({ where: { id: item.id }, data });
      updated += 1;
    }

    const albumItems = await this.prisma.$queryRaw<Array<{ id: string; imageContexts: unknown }>>`
      SELECT "id", "imageContexts" FROM "AlbumItem"
      WHERE "userId" = ${userId} AND "imageContexts"::text LIKE ${pattern}`;
    for (const item of albumItems) {
      const result = deep(item.imageContexts);
      if (!result.changed) continue;
      await this.prisma.albumItem.updateMany({ where: { id: item.id, userId }, data: { imageContexts: result.value as Prisma.InputJsonValue } });
      updated += 1;
    }

    return updated;
  }

  async getAlbumItem(userId: string, projectId: string, itemId: string): Promise<AlbumItem | null> {
    const item = await this.prisma.albumItem.findFirst({ where: { id: itemId, projectId, userId }, include: { hdr: true } });
    if (!item) return null;
    return this.mapAlbumItem(item);
  }

  /** Save the pixel size of an image that had none, while the item still holds that file. */
  async setAlbumItemDimensions(userId: string, projectId: string, itemId: string, imageUrl: string, size: { width: number; height: number }): Promise<void> {
    await this.prisma.albumItem.updateMany({ where: { id: itemId, projectId, userId, imageUrl }, data: size });
  }

  /** Replace one album item's tag list. Returns the item as it now stands. */
  async setAlbumItemTags(userId: string, projectId: string, itemId: string, tags: string[]): Promise<AlbumItem | null> {
    const normalized = normalizeAlbumTags(tags);
    const updated = await this.prisma.albumItem.updateMany({
      where: { id: itemId, projectId, userId },
      data: { tags: normalized },
    });
    if (updated.count === 0) return null;
    return this.getAlbumItem(userId, projectId, itemId);
  }

  /**
   * Add, remove or replace tags across many album items at once. Scope is
   * either an explicit id list or, with `all`, every item in the project
   * (optionally narrowed by the same filters the album view uses).
   *
   * Items are re-grouped by the tag list they end up with, so a batch that
   * gives 500 items the same tag issues one UPDATE rather than 500.
   */
  async updateAlbumItemsTags(
    userId: string,
    projectId: string,
    options: {
      itemIds?: string[];
      all?: boolean;
      add?: string[];
      remove?: string[];
      replace?: string[];
      aspectRatios?: string[];
      tags?: string[];
      tagMatch?: 'all' | 'any';
      q?: string;
    },
  ): Promise<{ updated: number }> {
    await this.assertOwnedProject(userId, projectId);

    const add = normalizeAlbumTags(options.add);
    const remove = normalizeAlbumTags(options.remove);
    const replace = options.replace != null ? normalizeAlbumTags(options.replace) : null;
    if (replace == null && add.length === 0 && remove.length === 0) return { updated: 0 };

    let targets: { id: string; tags: unknown }[];
    if (options.all) {
      // Reuse the album query so "apply to everything" honours the filters the
      // view is showing, rather than silently reaching past them.
      const scoped = await this.getProjectAlbum(userId, projectId, {
        limit: 999999,
        aspectRatios: options.aspectRatios,
        tags: options.tags,
        tagMatch: options.tagMatch,
        q: options.q,
      });
      targets = scoped.items.map((item) => ({ id: item.id, tags: item.tags ?? [] }));
    } else {
      const itemIds = (options.itemIds ?? []).filter((id) => typeof id === 'string' && id);
      if (itemIds.length === 0) return { updated: 0 };
      targets = await this.prisma.albumItem.findMany({
        where: { id: { in: itemIds }, projectId, userId },
        select: { id: true, tags: true },
      });
    }
    if (targets.length === 0) return { updated: 0 };

    const removeKeys = new Set(remove.map((tag) => tag.toLowerCase()));
    const groups = new Map<string, { tags: string[]; ids: string[] }>();
    for (const target of targets) {
      const current = Array.isArray(target.tags) ? (target.tags as unknown[]) : [];
      const next = replace != null
        ? replace
        : normalizeAlbumTags([
          ...normalizeAlbumTags(current).filter((tag) => !removeKeys.has(tag.toLowerCase())),
          ...add,
        ]);
      const key = JSON.stringify(next);
      const group = groups.get(key);
      if (group) group.ids.push(target.id);
      else groups.set(key, { tags: next, ids: [target.id] });
    }

    let updated = 0;
    for (const group of groups.values()) {
      for (let i = 0; i < group.ids.length; i += 500) {
        const result = await this.prisma.albumItem.updateMany({
          where: { id: { in: group.ids.slice(i, i + 500) }, projectId, userId },
          data: { tags: group.tags },
        });
        updated += result.count;
      }
    }
    return { updated };
  }

  /**
   * Move album items — and the job rows that produced them — into another
   * project of the same user.
   *
   * The caller copies the storage objects first and hands over the resulting
   * old-key → new-key map; every key field on the moved rows is rewritten
   * through it, the media inside a job's `workflowSnapshot` included, so
   * "Reuse workflow" keeps working from the destination project. A job still
   * `processing` is left where it is — its worker would otherwise write the
   * result back into a project the job no longer belongs to — and the album
   * item moves without it.
   */
  async moveAlbumItemsToProject(
    userId: string,
    sourceProjectId: string,
    destinationProjectId: string,
    options: { itemIds: string[]; jobIds?: string[]; keyMap?: Record<string, string>; bucket?: string },
  ): Promise<{ movedItems: number; movedJobs: number }> {
    await this.assertOwnedProject(userId, sourceProjectId);
    await this.assertOwnedProject(userId, destinationProjectId);

    const itemIds = Array.from(new Set(options.itemIds.map((id) => id.trim()).filter(Boolean)));
    const jobIds = Array.from(new Set((options.jobIds ?? []).map((id) => id.trim()).filter(Boolean)));
    if (itemIds.length === 0) return { movedItems: 0, movedJobs: 0 };

    const { remapKey, remapKeyList, remapSnapshot } = createStorageKeyRemapper(options.keyMap ?? {}, options.bucket);

    return this.prisma.$transaction(async (tx) => {
      let movedJobs = 0;
      if (jobIds.length > 0) {
        const jobs = await tx.job.findMany({
          where: { id: { in: jobIds }, projectId: sourceProjectId, userId, status: { not: 'processing' } },
        });
        for (const job of jobs) {
          await tx.job.updateMany({
            where: { id: job.id, projectId: sourceProjectId, userId },
            data: {
              projectId: destinationProjectId,
              imageUrl: remapKey(job.imageUrl),
              thumbnailUrl: remapKey(job.thumbnailUrl),
              optimizedUrl: remapKey(job.optimizedUrl),
              imageContexts: remapKeyList(job.imageContexts),
              videoContexts: remapKeyList(job.videoContexts),
              audioContexts: remapKeyList(job.audioContexts),
              workflowSnapshot: remapSnapshot(job.workflowSnapshot),
            },
          });
          movedJobs += 1;
        }
      }

      const items = await tx.albumItem.findMany({
        where: { id: { in: itemIds }, projectId: sourceProjectId, userId },
      });
      let movedItems = 0;
      for (const item of items) {
        await tx.albumItem.updateMany({
          where: { id: item.id, projectId: sourceProjectId, userId },
          data: {
            projectId: destinationProjectId,
            imageUrl: remapKey(item.imageUrl),
            thumbnailUrl: remapKey(item.thumbnailUrl),
            optimizedUrl: remapKey(item.optimizedUrl),
            imageContexts: remapKeyList(item.imageContexts),
            videoContexts: remapKeyList(item.videoContexts),
            audioContexts: remapKeyList(item.audioContexts),
          },
        });
        movedItems += 1;
      }
      if (items.length > 0) {
        // An item's Ultra HDR row is scoped by project too: move it along.
        await tx.albumItemHdr.updateMany({
          where: { albumItemId: { in: items.map((item) => item.id) }, userId },
          data: { projectId: destinationProjectId },
        });
      }

      return { movedItems, movedJobs };
    });
  }

  /**
   * Move everything a project produced — all its jobs, album items, batches
   * and trashed album items — into another project of the same user, in one
   * transaction. The source's workflow stays where it is.
   *
   * The caller has already copied the files these rows reference and hands
   * over the old-key → new-key map together with the ids it planned that copy
   * for. Inside the transaction the source is read again: a queued or running
   * job blocks the merge, and any row the plan does not name (a draft added,
   * a job started since) aborts it, because its files were never copied and
   * would be lost when the source folder is cleared. Either way nothing moves.
   */
  async mergeProjectInto(
    userId: string,
    sourceProjectId: string,
    destinationProjectId: string,
    options: { plan: ProjectMergePlan; keyMap: Record<string, string>; bucket?: string; destinationName: string },
  ): Promise<ProjectMergeResult> {
    await this.assertOwnedProject(userId, sourceProjectId);
    await this.assertOwnedProject(userId, destinationProjectId);
    if (sourceProjectId === destinationProjectId) throw new Error('Cannot merge a project into itself');

    const { remapKey, remapKeyList, remapSnapshot } = createStorageKeyRemapper(options.keyMap, options.bucket);
    const changed = (before: unknown, after: unknown) => JSON.stringify(before ?? null) !== JSON.stringify(payloadJson(after) ?? null);

    return this.prisma.$transaction(async (tx) => {
      const [jobs, items, trash, notes] = await Promise.all([
        tx.job.findMany({ where: { projectId: sourceProjectId, userId } }),
        tx.albumItem.findMany({ where: { projectId: sourceProjectId, userId } }),
        tx.trashItem.findMany({ where: { projectId: sourceProjectId, userId } }),
        tx.projectNote.findMany({ where: { projectId: sourceProjectId, userId }, select: { id: true } }),
      ]);

      const pending = jobs.filter((job) => job.status === 'pending').length;
      const processing = jobs.filter((job) => job.status === 'processing').length;
      if (pending > 0 || processing > 0) throw new ProjectMergeBlockedError(pending, processing);
      if (
        !sameIdSet(jobs, options.plan.jobIds) ||
        !sameIdSet(items, options.plan.itemIds) ||
        !sameIdSet(trash, options.plan.trashIds) ||
        (options.plan.noteIds !== undefined && !sameIdSet(notes, options.plan.noteIds))
      ) {
        throw new ProjectMergeConflictError();
      }

      // Re-pointing the rows is one statement per table. The status filter
      // makes a job the queue picked up after the read above stay behind, and
      // the count check turns that into a rollback.
      const movedJobs = await tx.job.updateMany({
        where: { projectId: sourceProjectId, userId, status: { notIn: MERGE_BLOCKING_JOB_STATUSES } },
        data: { projectId: destinationProjectId },
      });
      if (movedJobs.count !== jobs.length) throw new ProjectMergeConflictError();
      const movedItems = await tx.albumItem.updateMany({
        where: { projectId: sourceProjectId, userId },
        data: { projectId: destinationProjectId },
      });
      if (movedItems.count !== items.length) throw new ProjectMergeConflictError();
      await tx.albumItemHdr.updateMany({
        where: { projectId: sourceProjectId, userId },
        data: { projectId: destinationProjectId },
      });
      const movedBatches = await tx.jobBatch.updateMany({
        where: { projectId: sourceProjectId, userId },
        data: { projectId: destinationProjectId },
      });
      const movedTrash = await tx.trashItem.updateMany({
        where: { projectId: sourceProjectId, userId },
        data: { projectId: destinationProjectId, projectName: options.destinationName },
      });
      const movedNotes = await tx.projectNote.updateMany({
        where: { projectId: sourceProjectId, userId },
        data: { projectId: destinationProjectId },
      });

      // Storage keys are rewritten only on the rows that reference a copied
      // file, each table in one UPDATE fed by a JSON payload rather than a
      // statement per row, so a long-lived project merges well inside the
      // transaction timeout.
      const jobRows = jobs
        .map((job) => ({
          id: job.id,
          imageUrl: remapKey(job.imageUrl),
          thumbnailUrl: remapKey(job.thumbnailUrl),
          optimizedUrl: remapKey(job.optimizedUrl),
          imageContexts: payloadJson(remapKeyList(job.imageContexts)),
          videoContexts: payloadJson(remapKeyList(job.videoContexts)),
          audioContexts: payloadJson(remapKeyList(job.audioContexts)),
          workflowSnapshot: payloadJson(remapSnapshot(job.workflowSnapshot)),
          before: job,
        }))
        .filter(({ before: job, ...row }) =>
          row.imageUrl !== job.imageUrl ||
          row.thumbnailUrl !== job.thumbnailUrl ||
          row.optimizedUrl !== job.optimizedUrl ||
          changed(job.imageContexts, row.imageContexts) ||
          changed(job.videoContexts, row.videoContexts) ||
          changed(job.audioContexts, row.audioContexts) ||
          changed(job.workflowSnapshot, row.workflowSnapshot))
        .map(({ before: _before, ...row }) => row);
      if (jobRows.length > 0) {
        await tx.$executeRaw`
          UPDATE "Job" AS j SET
            "imageUrl" = r."imageUrl",
            "thumbnailUrl" = r."thumbnailUrl",
            "optimizedUrl" = r."optimizedUrl",
            "imageContexts" = r."imageContexts",
            "videoContexts" = r."videoContexts",
            "audioContexts" = r."audioContexts",
            "workflowSnapshot" = r."workflowSnapshot"
          FROM jsonb_to_recordset(${JSON.stringify(jobRows)}::jsonb) AS r(
            id text, "imageUrl" text, "thumbnailUrl" text, "optimizedUrl" text,
            "imageContexts" jsonb, "videoContexts" jsonb, "audioContexts" jsonb, "workflowSnapshot" jsonb
          )
          WHERE j.id = r.id AND j."userId" = ${userId} AND j."projectId" = ${destinationProjectId}`;
      }

      const mediaRows = <T extends { id: string; imageUrl: string | null; thumbnailUrl: string | null; optimizedUrl: string | null; imageContexts: Prisma.JsonValue; videoContexts: Prisma.JsonValue; audioContexts: Prisma.JsonValue }>(rows: T[]) =>
        rows
          .map((row) => ({
            id: row.id,
            imageUrl: remapKey(row.imageUrl),
            thumbnailUrl: remapKey(row.thumbnailUrl),
            optimizedUrl: remapKey(row.optimizedUrl),
            imageContexts: payloadJson(remapKeyList(row.imageContexts)),
            videoContexts: payloadJson(remapKeyList(row.videoContexts)),
            audioContexts: payloadJson(remapKeyList(row.audioContexts)),
            before: row,
          }))
          .filter(({ before, ...row }) =>
            row.imageUrl !== before.imageUrl ||
            row.thumbnailUrl !== before.thumbnailUrl ||
            row.optimizedUrl !== before.optimizedUrl ||
            changed(before.imageContexts, row.imageContexts) ||
            changed(before.videoContexts, row.videoContexts) ||
            changed(before.audioContexts, row.audioContexts))
          .map(({ before: _before, ...row }) => row);

      const itemRows = mediaRows(items);
      if (itemRows.length > 0) {
        await tx.$executeRaw`
          UPDATE "AlbumItem" AS a SET
            "imageUrl" = r."imageUrl",
            "thumbnailUrl" = r."thumbnailUrl",
            "optimizedUrl" = r."optimizedUrl",
            "imageContexts" = r."imageContexts",
            "videoContexts" = r."videoContexts",
            "audioContexts" = r."audioContexts"
          FROM jsonb_to_recordset(${JSON.stringify(itemRows)}::jsonb) AS r(
            id text, "imageUrl" text, "thumbnailUrl" text, "optimizedUrl" text,
            "imageContexts" jsonb, "videoContexts" jsonb, "audioContexts" jsonb
          )
          WHERE a.id = r.id AND a."userId" = ${userId} AND a."projectId" = ${destinationProjectId}`;
      }

      const trashRows = mediaRows(trash);
      if (trashRows.length > 0) {
        await tx.$executeRaw`
          UPDATE "TrashItem" AS t SET
            "imageUrl" = r."imageUrl",
            "thumbnailUrl" = r."thumbnailUrl",
            "optimizedUrl" = r."optimizedUrl",
            "imageContexts" = r."imageContexts",
            "videoContexts" = r."videoContexts",
            "audioContexts" = r."audioContexts"
          FROM jsonb_to_recordset(${JSON.stringify(trashRows)}::jsonb) AS r(
            id text, "imageUrl" text, "thumbnailUrl" text, "optimizedUrl" text,
            "imageContexts" jsonb, "videoContexts" jsonb, "audioContexts" jsonb
          )
          WHERE t.id = r.id AND t."userId" = ${userId} AND t."projectId" = ${destinationProjectId}`;
      }

      return {
        mergedJobs: movedJobs.count,
        mergedItems: movedItems.count,
        mergedBatches: movedBatches.count,
        mergedTrash: movedTrash.count,
        mergedNotes: movedNotes.count,
      };
    }, { maxWait: 10_000, timeout: 120_000 });
  }

  /**
   * Copy album items — and the completed jobs that produced them — into
   * another project of the same user, leaving the source untouched.
   *
   * Every copy gets a new id, and an item's `jobId` follows its job to the
   * copy, so "Reuse workflow" works from the destination on its own. The
   * caller has already copied the storage objects and hands over the
   * old-key → new-key map; keys missing from it stay as they were, which is
   * how a reference to a library file stays shared. An item whose job is not
   * among the copied ones is copied without one: a job id from another
   * project would only ever resolve to nothing there.
   */
  async copyAlbumItemsToProject(
    userId: string,
    sourceProjectId: string,
    destinationProjectId: string,
    options: { itemIds: string[]; jobIds?: string[]; keyMap?: Record<string, string>; bucket?: string },
  ): Promise<{ copiedItems: number; copiedJobs: number }> {
    await this.assertOwnedProject(userId, sourceProjectId);
    await this.assertOwnedProject(userId, destinationProjectId);

    const itemIds = Array.from(new Set(options.itemIds.map((id) => id.trim()).filter(Boolean)));
    const jobIds = Array.from(new Set((options.jobIds ?? []).map((id) => id.trim()).filter(Boolean)));
    if (itemIds.length === 0) return { copiedItems: 0, copiedJobs: 0 };

    const { remapKey, remapKeyList, remapSnapshot } = createStorageKeyRemapper(options.keyMap ?? {}, options.bucket);

    const [jobs, items] = await Promise.all([
      jobIds.length > 0
        ? this.prisma.job.findMany({ where: { id: { in: jobIds }, projectId: sourceProjectId, userId, status: 'completed' } })
        : Promise.resolve([]),
      this.prisma.albumItem.findMany({ where: { id: { in: itemIds }, projectId: sourceProjectId, userId } }),
    ]);

    const jobIdMap = new Map(jobs.map((job) => [job.id, crypto.randomUUID()]));

    const jobRows: Prisma.JobCreateManyInput[] = jobs.map(({ id, updatedAt, ...job }) => ({
      ...job,
      id: jobIdMap.get(id)!,
      projectId: destinationProjectId,
      // The provider's task belongs to the original run; a late callback for
      // it should find that job, not this copy.
      taskId: null,
      imageUrl: remapKey(job.imageUrl),
      thumbnailUrl: remapKey(job.thumbnailUrl),
      optimizedUrl: remapKey(job.optimizedUrl),
      imageContexts: remapKeyList(job.imageContexts),
      videoContexts: remapKeyList(job.videoContexts),
      audioContexts: remapKeyList(job.audioContexts),
      workflowSnapshot: remapSnapshot(job.workflowSnapshot),
      comfyInputs: copyJsonColumn(job.comfyInputs),
      civitaiParams: copyJsonColumn(job.civitaiParams),
      loras: copyJsonColumn(job.loras),
      hdr: copyJsonColumn(job.hdr),
      tags: copyJsonColumn(job.tags),
      sourceItems: copyJsonColumn(job.sourceItems),
    }));

    const itemRows: Prisma.AlbumItemCreateManyInput[] = items.map(({ id, ...item }) => ({
      ...item,
      id: crypto.randomUUID(),
      projectId: destinationProjectId,
      jobId: item.jobId ? (jobIdMap.get(item.jobId) ?? null) : null,
      imageUrl: remapKey(item.imageUrl),
      thumbnailUrl: remapKey(item.thumbnailUrl),
      optimizedUrl: remapKey(item.optimizedUrl),
      imageContexts: remapKeyList(item.imageContexts),
      videoContexts: remapKeyList(item.videoContexts),
      audioContexts: remapKeyList(item.audioContexts),
      tags: copyJsonColumn(item.tags),
      sourceItems: copyJsonColumn(item.sourceItems),
      civitaiParams: copyJsonColumn(item.civitaiParams),
    }));

    // Two bulk inserts in one transaction: copying a whole album is one
    // request, and a row-at-a-time loop would outrun the interactive
    // transaction timeout long before it finished.
    const [copiedJobs, copiedItems] = await this.prisma.$transaction([
      this.prisma.job.createMany({ data: jobRows }),
      this.prisma.albumItem.createMany({ data: itemRows }),
    ]);

    return { copiedItems: copiedItems.count, copiedJobs: copiedJobs.count };
  }

  /**
   * The Ultra HDR gain map files of a project's items, or of some items. They
   * live outside the project folder, so whoever deletes the rows deletes these.
   */
  async getHdrGainMapKeys(userId: string, scope: { projectId: string; albumItemIds?: string[] }): Promise<string[]> {
    const rows = await this.prisma.albumItemHdr.findMany({
      where: {
        userId,
        projectId: scope.projectId,
        ...(scope.albumItemIds ? { albumItemId: { in: scope.albumItemIds } } : {}),
      },
      select: { gainMapKey: true, optGainMapKey: true },
    });
    return [...new Set(rows.flatMap((row) => hdrGainMapKeys(row)))];
  }

  async deleteAlbumItem(userId: string, projectId: string, itemId: string): Promise<AlbumItem | null> {
    const item = await this.prisma.albumItem.findFirst({ where: { id: itemId, projectId, userId } });
    if (!item) return null;
    await this.prisma.albumItem.deleteMany({ where: { id: itemId, projectId, userId } });
    return this.mapAlbumItem(item);
  }

  async moveToTrash(userId: string, projectId: string, itemId: string): Promise<void> {
    const project = await this.prisma.project.findFirst({ where: { id: projectId, userId, deletedAt: null } });
    if (!project) throw new Error('Project not found');

    const item = await this.prisma.albumItem.findFirst({ where: { id: itemId, projectId, userId }, include: { hdr: true } });
    if (!item) throw new Error('Album item not found');

    await this.prisma.trashItem.create({
      data: {
        id: item.id,
        userId,
        projectId,
        projectName: project.name,
        jobId: item.jobId ?? null,
        prompt: item.prompt ?? null,
        textContent: item.textContent ?? null,
        imageContexts: this.toNullableJsonArray(item.imageContexts as string[] | null | undefined),
        videoContexts: this.toNullableJsonArray((item as any).videoContexts as string[] | null | undefined),
        audioContexts: this.toNullableJsonArray((item as any).audioContexts as string[] | null | undefined),
        tags: this.toNullableJsonArray((item as any).tags as string[] | null | undefined),
        sourceItems: sourceItemsColumn(item.sourceItems),
        imageUrl: item.imageUrl ?? null,
        thumbnailUrl: item.thumbnailUrl ?? null,
        optimizedUrl: item.optimizedUrl ?? null,
        providerId: item.providerId ?? null,
        modelConfigId: item.modelConfigId ?? null,
        aspectRatio: item.aspectRatio ?? null,
        quality: item.quality ?? null,
        format: item.format ?? null,
        size: item.size ?? null,
        optimizedSize: item.optimizedSize ?? null,
        thumbnailSize: item.thumbnailSize ?? null,
        duration: item.duration ?? null,
        resolution: item.resolution ?? null,
        civitaiParams: (item.civitaiParams as Prisma.InputJsonValue | null) ?? Prisma.DbNull,
        rawPurgedAt: item.rawPurgedAt ?? null,
        runner: (item.runner as Prisma.InputJsonValue | null) ?? Prisma.DbNull,
        width: item.width,
        height: item.height,
        hdr: item.hdr ? (trashedHdrSnapshot(item.hdr) as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
        createdAt: item.createdAt,
        deletedAt: new Date(),
      } as any,
    });

    await this.prisma.albumItem.deleteMany({ where: { id: itemId, projectId, userId } });
  }

  async getTrashItems(userId: string): Promise<TrashItem[]> {
    const items = await this.prisma.trashItem.findMany({
      where: { userId },
      orderBy: [{ deletedAt: 'desc' }, { id: 'desc' }],
    });
    // Items outlive their project; only those whose project is still there can go back,
    // and those whose project is in the bin too go back once it is restored.
    const projectIds = [...new Set(items.map((item) => item.projectId))];
    const projects = projectIds.length
      ? await this.prisma.project.findMany({ where: { userId, id: { in: projectIds } }, select: { id: true, name: true, deletedAt: true } })
      : [];
    const byId = new Map(projects.map((project) => [project.id, project]));
    return items.map((item) => {
      const mapped = this.mapTrashItem(item);
      const project = byId.get(item.projectId);
      return {
        ...mapped,
        projectName: project?.name ?? mapped.projectName,
        projectExists: project !== undefined,
        ...(project?.deletedAt ? { projectInTrash: true } : {}),
      };
    });
  }

  async restoreTrashItem(userId: string, itemId: string): Promise<{ hdrQueued: boolean }> {
    const trashItem = await this.prisma.trashItem.findFirst({ where: { id: itemId, userId } });
    if (!trashItem) throw new Error('Trash item not found');
    const project = await this.prisma.project.findFirst({ where: { id: trashItem.projectId, userId }, select: { deletedAt: true } });
    if (!project) throw new Error('Project not found');
    if (project.deletedAt) throw new Error('Project is in the recycle bin');

    await this.prisma.albumItem.create({
      data: {
        id: trashItem.id,
        projectId: trashItem.projectId,
        userId,
        jobId: trashItem.jobId ?? null,
        prompt: trashItem.prompt ?? null,
        textContent: trashItem.textContent ?? null,
        imageContexts: this.toNullableJsonArray(trashItem.imageContexts as string[] | null | undefined),
        videoContexts: this.toNullableJsonArray((trashItem as any).videoContexts as string[] | null | undefined),
        audioContexts: this.toNullableJsonArray((trashItem as any).audioContexts as string[] | null | undefined),
        tags: this.toNullableJsonArray((trashItem as any).tags as string[] | null | undefined),
        sourceItems: sourceItemsColumn(trashItem.sourceItems),
        imageUrl: trashItem.imageUrl ?? null,
        thumbnailUrl: trashItem.thumbnailUrl ?? null,
        optimizedUrl: trashItem.optimizedUrl ?? null,
        providerId: trashItem.providerId ?? null,
        modelConfigId: trashItem.modelConfigId ?? null,
        aspectRatio: trashItem.aspectRatio ?? null,
        quality: trashItem.quality ?? null,
        format: trashItem.format ?? null,
        size: trashItem.size ?? null,
        optimizedSize: trashItem.optimizedSize ?? null,
        thumbnailSize: trashItem.thumbnailSize ?? null,
        duration: trashItem.duration ?? null,
        resolution: trashItem.resolution ?? null,
        civitaiParams: (trashItem.civitaiParams as Prisma.InputJsonValue | null) ?? Prisma.DbNull,
        rawPurgedAt: trashItem.rawPurgedAt ?? null,
        runner: (trashItem.runner as Prisma.InputJsonValue | null) ?? Prisma.DbNull,
        width: trashItem.width,
        height: trashItem.height,
        createdAt: trashItem.createdAt,
      } as any,
    });

    const hdr = readTrashedHdr(trashItem.hdr);
    if (hdr) {
      await this.prisma.albumItemHdr.create({
        data: restoredHdrRow(hdr, { albumItemId: trashItem.id, projectId: trashItem.projectId, userId }),
      });
    }

    await this.prisma.trashItem.delete({ where: { id: itemId } });
    return { hdrQueued: hdr ? restoredHdrStatus(hdr) === 'pending' : false };
  }

  async deleteTrashPermanently(userId: string, itemId: string): Promise<string[]> {
    const item = await this.prisma.trashItem.findFirst({ where: { id: itemId, userId } });
    if (!item) return [];

    const keys: string[] = [];
    if (item.imageUrl) keys.push(item.imageUrl);
    if (item.thumbnailUrl) keys.push(item.thumbnailUrl);
    if (item.optimizedUrl) keys.push(item.optimizedUrl);
    keys.push(...hdrGainMapKeys(readTrashedHdr(item.hdr)));

    await this.prisma.trashItem.delete({ where: { id: itemId } });
    return keys;
  }

  async emptyTrash(userId: string): Promise<string[]> {
    const items = await this.prisma.trashItem.findMany({ where: { userId } });
    const keys: string[] = [];
    for (const item of items) {
      if (item.imageUrl) keys.push(item.imageUrl);
      if (item.thumbnailUrl) keys.push(item.thumbnailUrl);
      if (item.optimizedUrl) keys.push(item.optimizedUrl);
      keys.push(...hdrGainMapKeys(readTrashedHdr(item.hdr)));
    }
    await this.prisma.trashItem.deleteMany({ where: { userId } });
    return keys;
  }

  // === Projects in the recycle bin ===
  // A project in the bin keeps its rows and files where they are, with
  // `deletedAt` set; every other read of projects leaves it out.

  /**
   * Put a project in the bin. Its queued jobs go back to drafts, so nothing
   * starts for it while it is there; jobs already running finish into its
   * album. False when there is no such project outside the bin.
   */
  async moveProjectToTrash(userId: string, projectId: string): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const { count } = await tx.project.updateMany({ where: { id: projectId, userId, deletedAt: null }, data: { deletedAt: new Date() } });
      if (count === 0) return false;
      await tx.job.updateMany({ where: { projectId, userId, status: 'pending' }, data: { status: 'draft' } });
      return true;
    });
  }

  /** Projects in the bin, most recently deleted first, with their size and newest album item. */
  async getTrashedProjects(userId: string): Promise<TrashedProject[]> {
    const projects = await this.prisma.project.findMany({
      where: { userId, deletedAt: { not: null } },
      select: {
        id: true,
        name: true,
        type: true,
        status: true,
        format: true,
        createdAt: true,
        deletedAt: true,
        civitaiConfig: true,
        _count: { select: { jobs: true, albumItems: true } },
      },
      orderBy: [{ deletedAt: 'desc' }, { id: 'desc' }],
    });
    if (projects.length === 0) return [];
    const ids = projects.map((project) => project.id);
    const [sizes, covers, trashCounts] = await Promise.all([
      this.getProjectSizes(userId, ids),
      this.getAlbumCovers(ids),
      this.prisma.trashItem.groupBy({ by: ['projectId'], where: { userId, projectId: { in: ids } }, _count: { _all: true } }),
    ]);
    const binned = new Map(trashCounts.map((row) => [row.projectId, row._count._all]));
    return projects.map((project) => {
      const cover = covers.get(project.id);
      const mediaType = project.type === 'civitai' ? (project.civitaiConfig as CivitaiGenerationConfig | null)?.mediaType : undefined;
      return {
        id: project.id,
        name: project.name,
        type: (project.type ?? 'image') as TrashedProject['type'],
        status: (project.status ?? 'active') as ProjectStatus,
        ...(project.format ? { format: project.format } : {}),
        createdAt: project.createdAt.getTime(),
        deletedAt: project.deletedAt!.getTime(),
        albumCount: project._count.albumItems,
        jobCount: project._count.jobs,
        trashItemCount: binned.get(project.id) ?? 0,
        totalSize: sizes[project.id] || 0,
        ...(cover ? { cover: { thumbnailUrl: cover.thumbnailUrl ?? undefined, optimizedUrl: cover.optimizedUrl ?? undefined, imageUrl: cover.imageUrl ?? undefined } } : {}),
        ...(mediaType ? { mediaType } : {}),
      };
    });
  }

  /** Which of these ids are projects of the user's that sit in the bin. */
  async getTrashedProjectIds(userId: string, projectIds?: string[]): Promise<string[]> {
    const rows = await this.prisma.project.findMany({
      where: { userId, deletedAt: { not: null }, ...(projectIds ? { id: { in: projectIds } } : {}) },
      select: { id: true },
    });
    return rows.map((row) => row.id);
  }

  /** Take projects out of the bin. Returns the ids restored. */
  async restoreTrashedProjects(userId: string, projectIds: string[]): Promise<string[]> {
    const ids = await this.getTrashedProjectIds(userId, projectIds);
    if (ids.length === 0) return [];
    await this.prisma.project.updateMany({ where: { userId, id: { in: ids }, deletedAt: { not: null } }, data: { deletedAt: null } });
    return ids;
  }

  /**
   * Remove the rows of a project's album items that wait in the bin, for a
   * project about to be deleted for good. Returns their storage keys, the
   * Ultra HDR gain maps included, which live outside the project's folder.
   */
  async deleteProjectTrashItems(userId: string, projectId: string): Promise<string[]> {
    const items = await this.prisma.trashItem.findMany({ where: { userId, projectId } });
    const keys: string[] = [];
    for (const item of items) {
      if (item.imageUrl) keys.push(item.imageUrl);
      if (item.thumbnailUrl) keys.push(item.thumbnailUrl);
      if (item.optimizedUrl) keys.push(item.optimizedUrl);
      keys.push(...hdrGainMapKeys(readTrashedHdr(item.hdr)));
    }
    await this.prisma.trashItem.deleteMany({ where: { userId, projectId } });
    return keys;
  }

  // === Export CRUD ===

  async getExportTasks(userId: string, projectId: string): Promise<any[]> {
    const tasks = await this.prisma.exportTask.findMany({
      where: { userId, projectId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      omit: { payload: true },
    });
    return tasks.map((t) => this.mapExportTask(t));
  }

  async getAllExportTasks(userId: string, page: number = 1, limit: number = 20): Promise<{ items: any[]; total: number; page: number; pages: number }> {
    const skip = (page - 1) * limit;
    const [total, tasks] = await Promise.all([
      this.prisma.exportTask.count({ where: { userId } }),
      this.prisma.exportTask.findMany({
        where: { userId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take: limit,
        omit: { payload: true },
      }),
    ]);

    return {
      items: tasks.map((t) => this.mapExportTask(t)),
      total,
      page,
      pages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  async getCompletedExportTasksMissingSize(userId: string): Promise<Array<{ id: string; s3Key?: string }>> {
    const tasks = await this.prisma.exportTask.findMany({
      where: { userId, status: 'completed', size: null },
      select: { id: true, data: true },
    });

    return tasks.map((task) => {
      const data = (task.data as any) ?? {};
      return {
        id: task.id,
        s3Key: typeof data.s3Key === 'string' ? data.s3Key : undefined,
      };
    });
  }

  async getExportTask(userId: string, taskId: string): Promise<any | undefined> {
    const t = await this.prisma.exportTask.findFirst({ where: { id: taskId, userId }, omit: { payload: true } });
    if (!t) return undefined;
    return this.mapExportTask(t);
  }

  /**
   * `items` and `bundleManifest` are written to the `payload` column, which no
   * read except the worker's claim returns. Leaving them out of an update
   * keeps the stored payload; settling the task drops it.
   */
  async saveExportTask(userId: string, taskId: string, data: any): Promise<void> {
    const { create, update } = this.exportTaskWrite(userId, taskId, data);
    await this.prisma.exportTask.upsert({ where: { id: taskId }, create, update });
  }

  /**
   * Like saveExportTask, but never creates the row: a task the user deleted
   * mid-build stays deleted. Returns false when the row is gone.
   */
  async updateExportTask(userId: string, taskId: string, data: any): Promise<boolean> {
    const { update } = this.exportTaskWrite(userId, taskId, data);
    const { count } = await this.prisma.exportTask.updateMany({ where: { id: taskId, userId }, data: update });
    return count > 0;
  }

  private exportTaskWrite(userId: string, taskId: string, data: any) {
    const { projectId, status, downloadUrl, error, size, createdAt, expiresAt, items, bundleManifest, ...rest } = data;
    const payload = items !== undefined || bundleManifest !== undefined
      ? { ...(items !== undefined ? { items } : {}), ...(bundleManifest !== undefined ? { bundleManifest } : {}) }
      : undefined;
    const settled = status === 'completed' || status === 'failed';
    return {
      create: {
        id: taskId,
        userId,
        projectId: projectId ?? null,
        status: status ?? 'pending',
        downloadUrl: downloadUrl ?? null,
        error: error ?? null,
        size: size != null ? BigInt(size) : null,
        data: Object.keys(rest).length > 0 ? rest : undefined,
        payload: settled ? undefined : payload,
        createdAt: createdAt ? new Date(createdAt) : new Date(),
        expiresAt: expiresAt ? new Date(expiresAt) : null,
      },
      update: {
        projectId: projectId ?? null,
        status: status ?? undefined,
        downloadUrl: downloadUrl ?? null,
        error: error ?? null,
        size: size != null ? BigInt(size) : null,
        data: Object.keys(rest).length > 0 ? rest : undefined,
        payload: settled ? Prisma.DbNull : payload,
        expiresAt: expiresAt ? new Date(expiresAt) : null,
      },
    };
  }

  /** Export tasks' id, owner and archive key (every account's, or one's), for matching stored archives to records. */
  async listExportTaskKeys(userId?: string): Promise<Array<{ id: string; userId: string; status: string; s3Key?: string }>> {
    const tasks = await this.prisma.exportTask.findMany({ where: userId ? { userId } : undefined, select: { id: true, userId: true, status: true, data: true } });
    return tasks.map((task) => {
      const data = (task.data as any) ?? {};
      return { id: task.id, userId: task.userId, status: task.status, s3Key: typeof data.s3Key === 'string' ? data.s3Key : undefined };
    });
  }

  async deleteExportTask(userId: string, taskId: string): Promise<void> {
    await this.prisma.exportTask.deleteMany({ where: { id: taskId, userId } });
  }

  /**
   * Atomically claim the next pending ExportTask from the global queue.
   * Uses FOR UPDATE SKIP LOCKED so concurrent workers cannot double-claim.
   */
  async claimNextExportTask(workerId: string): Promise<any | null> {
    const rows = await this.prisma.$queryRaw<any[]>`
      UPDATE "ExportTask"
      SET    status        = 'processing',
             "claimedAt"  = NOW(),
             "workerId"   = ${workerId},
             "heartbeatAt" = NOW(),
             attempts     = attempts + 1
      WHERE  id = (
        SELECT id FROM "ExportTask"
        WHERE  status = 'pending'
        ORDER  BY "createdAt" ASC
        FOR UPDATE SKIP LOCKED
        LIMIT  1
      )
      RETURNING *
    `;
    if (!rows.length) return null;
    return this.mapExportTask(rows[0]);
  }

  /** Returns false when the task no longer exists (the user deleted it). */
  async heartbeatExportTask(taskId: string): Promise<boolean> {
    const { count } = await this.prisma.exportTask.updateMany({
      where: { id: taskId },
      data: { heartbeatAt: new Date() },
    });
    return count > 0;
  }

  /**
   * Requeue (or fail) ExportTasks whose heartbeat is older than thresholdMinutes.
   * Returns the number of rows affected.
   */
  async reapStaleExportTasks(thresholdMinutes = 2): Promise<number> {
    const result = await this.prisma.$executeRaw`
      UPDATE "ExportTask"
      SET    status      = CASE WHEN attempts >= 3 THEN 'failed' ELSE 'pending' END,
             error       = CASE WHEN attempts >= 3 THEN 'worker timeout' ELSE error END,
             payload     = CASE WHEN attempts >= 3 THEN NULL ELSE payload END,
             "claimedAt"  = NULL,
             "workerId"   = NULL
      WHERE  status = 'processing'
        AND  "heartbeatAt" < NOW() - (${thresholdMinutes} || ' minutes')::INTERVAL
    `;
    return result;
  }

  // === ProjectImportTask CRUD + Queue ===

  async getProjectImportTasks(
    userId: string,
    page: number = 1,
    limit: number = 20
  ): Promise<{ items: any[]; total: number; page: number; pages: number }> {
    const skip = (page - 1) * limit;
    const [total, tasks] = await Promise.all([
      this.prisma.projectImportTask.count({ where: { userId } }),
      this.prisma.projectImportTask.findMany({
        where: { userId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take: limit,
        include: { driveConnection: { select: { provider: true } } },
      }),
    ]);

    return {
      items: tasks.map((t) => this.mapProjectImportTask(t)),
      total,
      page,
      pages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  /** Import tasks' id, owner and status (every account's, or one's), for matching uploaded bundles to records. */
  async listProjectImportTaskKeys(userId?: string): Promise<Array<{ id: string; userId: string; status: string }>> {
    return this.prisma.projectImportTask.findMany({ where: userId ? { userId } : undefined, select: { id: true, userId: true, status: true } });
  }

  async getProjectImportTask(userId: string, taskId: string): Promise<any | undefined> {
    const t = await this.prisma.projectImportTask.findFirst({
      where: { id: taskId, userId },
      include: { driveConnection: { select: { provider: true } } },
    });
    if (!t) return undefined;
    return this.mapProjectImportTask(t);
  }

  async saveProjectImportTask(userId: string, taskId: string, data: any): Promise<void> {
    const payload = {
      fileName: data.fileName ?? null,
      status: data.status ?? 'pending',
      projectId: data.projectId ?? null,
      projectName: data.projectName ?? null,
      current: data.current ?? 0,
      total: data.total ?? 0,
      size: data.size != null ? BigInt(data.size) : null,
      s3Key: data.s3Key ?? null,
      bytesDownloaded: data.bytesDownloaded != null ? BigInt(data.bytesDownloaded) : null,
      error: data.error ?? null,
      expiresAt: data.expiresAt ? new Date(data.expiresAt) : null,
    };

    await this.prisma.projectImportTask.upsert({
      where: { id: taskId },
      create: {
        id: taskId,
        userId,
        // Where the bundle comes from never changes, and the connection may be
        // removed mid-import, so updates leave both alone.
        driveConnectionId: data.driveConnectionId ?? null,
        driveFileId: data.driveFileId ?? null,
        createdAt: data.createdAt ? new Date(data.createdAt) : new Date(),
        ...payload,
      },
      update: payload,
    });
  }

  async deleteProjectImportTask(userId: string, taskId: string): Promise<void> {
    await this.prisma.projectImportTask.deleteMany({ where: { id: taskId, userId } });
  }

  /**
   * Atomically claim the next pending ProjectImportTask. Mirrors
   * claimNextExportTask — FOR UPDATE SKIP LOCKED keeps concurrent workers from
   * unpacking the same bundle twice.
   */
  async claimNextProjectImportTask(workerId: string): Promise<any | null> {
    const rows = await this.prisma.$queryRaw<any[]>`
      UPDATE "ProjectImportTask"
      SET    status        = 'processing',
             "claimedAt"   = NOW(),
             "workerId"    = ${workerId},
             "heartbeatAt" = NOW(),
             attempts      = attempts + 1
      WHERE  id = (
        SELECT id FROM "ProjectImportTask"
        WHERE  status = 'pending'
        ORDER  BY "createdAt" ASC
        FOR UPDATE SKIP LOCKED
        LIMIT  1
      )
      RETURNING *
    `;
    if (!rows.length) return null;
    return this.mapProjectImportTask(rows[0]);
  }

  async heartbeatProjectImportTask(taskId: string): Promise<void> {
    await this.prisma.projectImportTask.updateMany({
      where: { id: taskId },
      data: { heartbeatAt: new Date() },
    });
  }

  /**
   * Requeue (or fail) imports whose worker went away. An import that already
   * created its project keeps whatever it wrote; a retry starts a fresh one.
   */
  async reapStaleProjectImportTasks(thresholdMinutes = 5): Promise<number> {
    const result = await this.prisma.$executeRaw`
      UPDATE "ProjectImportTask"
      SET    status      = CASE WHEN attempts >= 3 THEN 'failed' ELSE 'pending' END,
             error       = CASE WHEN attempts >= 3 THEN 'worker timeout' ELSE error END,
             "claimedAt" = NULL,
             "workerId"  = NULL
      WHERE  status = 'processing'
        AND  "heartbeatAt" < NOW() - (${thresholdMinutes} || ' minutes')::INTERVAL
    `;
    return result;
  }

  // === DeliveryTask CRUD + Queue ===

  async saveDeliveryTask(userId: string, taskId: string, data: any): Promise<void> {
    const { exportTaskId, destination, productId, driveConnectionId, phase, status, bytesTransferred, totalBytes, externalId, externalUrl, error, createdAt, expiresAt } = data;
    await this.prisma.deliveryTask.upsert({
      where: { id: taskId },
      create: {
        id: taskId,
        userId,
        exportTaskId,
        destination: destination ?? 'drive',
        productId: productId ?? null,
        driveConnectionId: driveConnectionId ?? null,
        phase: phase ?? null,
        status: status ?? 'pending',
        bytesTransferred: bytesTransferred != null ? BigInt(bytesTransferred) : BigInt(0),
        totalBytes: totalBytes != null ? BigInt(totalBytes) : null,
        externalId: externalId ?? null,
        externalUrl: externalUrl ?? null,
        error: error ?? null,
        createdAt: createdAt ? new Date(createdAt) : new Date(),
        expiresAt: expiresAt ? new Date(expiresAt) : null,
      },
      update: {
        status: status ?? undefined,
        phase: phase ?? null,
        bytesTransferred: bytesTransferred != null ? BigInt(bytesTransferred) : undefined,
        totalBytes: totalBytes != null ? BigInt(totalBytes) : undefined,
        externalId: externalId ?? null,
        externalUrl: externalUrl ?? null,
        error: error ?? null,
        expiresAt: expiresAt ? new Date(expiresAt) : null,
      },
    });
  }

  async getDeliveryTask(userId: string, taskId: string): Promise<any | undefined> {
    const t = await this.prisma.deliveryTask.findFirst({
      where: { id: taskId, userId },
      include: {
        driveConnection: { select: { provider: true, displayName: true } },
        product: { select: { attachToExisting: true } },
      },
    });
    if (!t) return undefined;
    return this.mapDeliveryTask(t);
  }

  async listActiveDeliveryTasks(userId: string): Promise<any[]> {
    const tasks = await this.prisma.deliveryTask.findMany({
      where: {
        userId,
        status: { in: ['pending', 'processing'] },
      },
      include: {
        driveConnection: { select: { provider: true, displayName: true } },
        product: { select: { attachToExisting: true } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    return tasks.map((t) => this.mapDeliveryTask(t));
  }

  async deleteDeliveryTask(userId: string, taskId: string): Promise<void> {
    await this.prisma.deliveryTask.deleteMany({ where: { id: taskId, userId } });
  }

  async claimNextDeliveryTask(workerId: string): Promise<any | null> {
    const rows = await this.prisma.$queryRaw<any[]>`
      UPDATE "DeliveryTask"
      SET    status        = 'processing',
             "claimedAt"  = NOW(),
             "workerId"   = ${workerId},
             "heartbeatAt" = NOW(),
             attempts     = attempts + 1
      WHERE  id = (
        SELECT id FROM "DeliveryTask"
        WHERE  status = 'pending'
        ORDER  BY "createdAt" ASC
        FOR UPDATE SKIP LOCKED
        LIMIT  1
      )
      RETURNING *
    `;
    if (!rows.length) return null;
    return this.mapDeliveryTask(rows[0]);
  }

  async heartbeatDeliveryTask(taskId: string): Promise<void> {
    await this.prisma.deliveryTask.updateMany({
      where: { id: taskId },
      data: { heartbeatAt: new Date() },
    });
  }

  async reapStaleDeliveryTasks(thresholdMinutes = 2): Promise<number> {
    const result = await this.prisma.$executeRaw`
      UPDATE "DeliveryTask"
      SET    status      = CASE WHEN attempts >= 3 THEN 'failed' ELSE 'pending' END,
             error       = CASE WHEN attempts >= 3 THEN 'worker timeout' ELSE error END,
             "claimedAt"  = NULL,
             "workerId"   = NULL
      WHERE  status = 'processing'
        AND  "heartbeatAt" < NOW() - (${thresholdMinutes} || ' minutes')::INTERVAL
    `;
    return result;
  }

  private mapDeliveryTask(t: any): any {
    return {
      id: t.id,
      userId: t.userId,
      exportTaskId: t.exportTaskId,
      destination: t.destination,
      productId: t.productId ?? undefined,
      driveConnectionId: t.driveConnectionId ?? undefined,
      driveProvider: t.driveConnection?.provider ?? undefined,
      driveName: t.driveConnection?.displayName ?? undefined,
      attachToExisting: t.product?.attachToExisting || undefined,
      phase: t.phase ?? undefined,
      status: t.status,
      bytesTransferred: t.bytesTransferred != null ? Number(t.bytesTransferred) : 0,
      totalBytes: t.totalBytes != null ? Number(t.totalBytes) : undefined,
      externalId: t.externalId ?? undefined,
      externalUrl: t.externalUrl ?? undefined,
      error: t.error ?? undefined,
      createdAt: t.createdAt instanceof Date ? t.createdAt.getTime() : t.createdAt,
      expiresAt: t.expiresAt ? (t.expiresAt instanceof Date ? t.expiresAt.getTime() : t.expiresAt) : undefined,
    };
  }



  /**
   * Per-project album statistics aggregated in SQL. Replaces the N+1 pattern
   * of fetching album items per project.
   */
  async getAlbumStatsByProject(
    userId: string,
    projectIds: string[],
  ): Promise<Record<string, { itemCount: number; totalSize: number }>> {
    if (projectIds.length === 0) return {};

    const [rows, gainMaps] = await Promise.all([
      this.prisma.albumItem.groupBy({
        by: ['projectId'],
        where: { userId, projectId: { in: projectIds } },
        _count: { _all: true },
        _sum: { size: true, optimizedSize: true, thumbnailSize: true },
      }),
      this.getHdrGainMapBytes(userId, projectIds),
    ]);

    const result: Record<string, { itemCount: number; totalSize: number }> = {};
    for (const r of rows) {
      const totalSize =
        Number(r._sum.size || 0) +
        Number(r._sum.optimizedSize || 0) +
        Number(r._sum.thumbnailSize || 0) +
        (gainMaps.album.get(r.projectId) ?? 0);
      result[r.projectId] = { itemCount: r._count._all, totalSize };
    }
    return result;
  }

  /**
   * Bytes of Ultra HDR gain maps per project: those of album items, and those
   * trash entries still keep. They live outside the project's media fields.
   */
  async getHdrGainMapBytes(
    userId: string,
    projectIds?: string[],
  ): Promise<{ album: Map<string, number>; trash: Map<string, number> }> {
    const inProjects = projectIds ? Prisma.sql`AND "projectId" = ANY(${projectIds}::text[])` : Prisma.empty;
    const [album, trash] = await Promise.all([
      this.prisma.$queryRaw<{ projectId: string; bytes: bigint | null }[]>`
        SELECT "projectId", SUM(${HDR_ROW_BYTES})::bigint AS bytes
        FROM "AlbumItemHdr"
        WHERE "userId" = ${userId} ${inProjects}
        GROUP BY "projectId"
      `,
      this.prisma.$queryRaw<{ projectId: string; bytes: bigint | null }[]>`
        SELECT "projectId", SUM(${TRASHED_HDR_BYTES})::bigint AS bytes
        FROM "TrashItem"
        WHERE "userId" = ${userId} AND "hdr" IS NOT NULL ${inProjects}
        GROUP BY "projectId"
      `,
    ]);
    const toMap = (rows: { projectId: string; bytes: bigint | null }[]) =>
      new Map(rows.map((row) => [row.projectId, Number(row.bytes ?? 0)]));
    return { album: toMap(album), trash: toMap(trash) };
  }

  /**
   * Per-category storage usage computed via SQL aggregates — one query per
   * category, no row materialization. Sums DB size fields (no S3 HeadObject).
   */
  async getStorageUsageAggregate(userId: string): Promise<{
    projects: number;
    campaigns: number;
    libraries: number;
    archives: number;
    trash: number;
    staging: number;
  }> {
    const [albumAgg, binnedAlbumAgg, binnedProjectIds, postMediaAgg, libAgg, exportAgg, trashAgg, libTrashAgg, stagedReadyAgg, stagedPendingAgg, gainMaps] = await Promise.all([
      this.prisma.albumItem.aggregate({
        where: { userId },
        _sum: { size: true, optimizedSize: true, thumbnailSize: true },
      }),
      // Albums of projects in the recycle bin count as the bin's.
      this.prisma.albumItem.aggregate({
        where: { userId, project: { deletedAt: { not: null } } },
        _sum: { size: true, optimizedSize: true, thumbnailSize: true },
      }),
      this.getTrashedProjectIds(userId),
      this.prisma.postMedia.aggregate({
        where: { post: { userId } },
        _sum: { size: true },
      }),
      this.prisma.libraryItem.aggregate({
        where: { library: { userId } },
        _sum: { size: true },
      }),
      this.prisma.exportTask.aggregate({
        where: { userId, status: 'completed' },
        _sum: { size: true },
      }),
      this.prisma.trashItem.aggregate({
        where: { userId },
        _sum: { size: true, optimizedSize: true, thumbnailSize: true },
      }),
      this.prisma.libraryTrashItem.aggregate({
        where: { userId },
        _sum: { size: true },
      }),
      this.prisma.stagedUpload.aggregate({
        where: { userId, status: 'ready' },
        _sum: { storedSize: true },
      }),
      // Uploads still on their way in hold their declared size, so several
      // concurrent create_upload calls cannot each pass the same headroom.
      this.prisma.stagedUpload.aggregate({
        where: {
          userId,
          OR: [
            { status: 'awaiting_upload', tokenExpiresAt: { gt: new Date() } },
            { status: 'processing' },
          ],
        },
        _sum: { declaredSize: true },
      }),
      this.getHdrGainMapBytes(userId),
    ]);
    const total = (bytes: Map<string, number>) => [...bytes.values()].reduce((sum, size) => sum + size, 0);

    const sum3 = (agg: { _sum: { size?: bigint | null; optimizedSize?: bigint | null; thumbnailSize?: bigint | null } }) =>
      Number(agg._sum.size || 0) +
      Number(agg._sum.optimizedSize || 0) +
      Number(agg._sum.thumbnailSize || 0);

    const binned = sum3(binnedAlbumAgg) + binnedProjectIds.reduce((sum, id) => sum + (gainMaps.album.get(id) ?? 0), 0);

    return {
      projects: sum3(albumAgg) + total(gainMaps.album) - binned,
      campaigns: Number(postMediaAgg._sum.size || 0),
      libraries: Number(libAgg._sum.size || 0),
      archives: Number(exportAgg._sum.size || 0),
      trash: sum3(trashAgg) + total(gainMaps.trash) + Number(libTrashAgg._sum.size || 0) + binned,
      staging: Number(stagedReadyAgg._sum.storedSize || 0) + Number(stagedPendingAgg._sum.declaredSize || 0),
    };
  }

  async getAllUserItems(userId: string): Promise<any[]> {
    const [jobs, albumItems, trashItems, exportTasks, libraryItems, workflowItems, postMedia] = await Promise.all([
      this.prisma.job.findMany({ where: { userId }, omit: { workflowSnapshot: true } }),
      this.prisma.albumItem.findMany({ where: { userId } }),
      this.prisma.trashItem.findMany({ where: { userId } }),
      this.prisma.exportTask.findMany({ where: { userId }, omit: { payload: true } }),
      this.prisma.libraryItem.findMany({ where: { library: { userId } } }),
      this.prisma.workflowItem.findMany({ where: { project: { userId } } }),
      this.prisma.postMedia.findMany({
        where: { post: { userId } },
        include: { post: { select: { campaignId: true } } },
      }),
    ]);

    return [
      ...jobs.map((j) => ({ ...this.mapJob(j), _type: 'JOB', projectId: j.projectId })),
      ...albumItems.map((a) => ({ ...this.mapAlbumItem(a), _type: 'ALBUM', projectId: a.projectId })),
      ...trashItems.map((t) => ({ ...this.mapTrashItem(t), _type: 'TRASH', projectId: t.projectId })),
      ...exportTasks.map((e) => ({ ...this.mapExportTask(e), _type: 'EXPORT', projectId: e.projectId ?? undefined })),
      ...libraryItems.map((l) => ({ ...this.mapLibItem(l), _type: 'LIBRARY_ITEM' })),
      ...workflowItems.map((w) => ({ ...this.mapWorkflow(w), _type: 'WORKFLOW_ITEM', projectId: w.projectId })),
      ...postMedia.map((m) => ({
        id: m.id,
        postId: m.postId,
        campaignId: m.post.campaignId,
        sourceUrl: m.sourceUrl ?? undefined,
        processedUrl: m.processedUrl ?? undefined,
        thumbnailUrl: m.thumbnailUrl ?? undefined,
        size: m.size != null ? Number(m.size) : 0,
        _type: 'POST_MEDIA',
      })),
    ];
  }

  private mapTrashItem(t: any): TrashItem {
    return {
      id: t.id,
      jobId: t.jobId ?? '',
      prompt: t.prompt ?? '',
      textContent: t.textContent ?? undefined,
      imageContexts: (t.imageContexts as string[]) ?? [],
      videoContexts: (t.videoContexts as string[]) ?? [],
      audioContexts: (t.audioContexts as string[]) ?? [],
      tags: (t.tags as string[]) ?? [],
      sourceItems: normalizeSourceItems(t.sourceItems),
      imageUrl: t.imageUrl ?? '',
      thumbnailUrl: t.thumbnailUrl ?? undefined,
      optimizedUrl: t.optimizedUrl ?? undefined,
      providerId: t.providerId ?? undefined,
      modelConfigId: t.modelConfigId ?? undefined,
      aspectRatio: t.aspectRatio ?? undefined,
      quality: t.quality ?? undefined,
      format: t.format as any ?? undefined,
      duration: t.duration ?? undefined,
      resolution: t.resolution ?? undefined,
      civitaiParams: t.civitaiParams && typeof t.civitaiParams === 'object' ? (t.civitaiParams as CivitaiGenerationConfig) : undefined,
      size: t.size != null ? Number(t.size) : undefined,
      optimizedSize: t.optimizedSize != null ? Number(t.optimizedSize) : undefined,
      thumbnailSize: t.thumbnailSize != null ? Number(t.thumbnailSize) : undefined,
      hdrSize: trashedHdrBytes(readTrashedHdr(t.hdr)) || undefined,
      rawPurgedAt: t.rawPurgedAt instanceof Date ? t.rawPurgedAt.getTime() : undefined,
      createdAt: t.createdAt.getTime(),
      projectId: t.projectId,
      projectName: t.projectName,
      deletedAt: t.deletedAt.getTime(),
    };
  }

  private mapLibItem(l: any): any {
    return {
      id: l.id,
      content: l.content,
      title: l.title ?? undefined,
      tags: (l.tags as string[]) ?? [],
      thumbnailUrl: l.thumbnailUrl ?? undefined,
      optimizedUrl: l.optimizedUrl ?? undefined,
      size: l.size != null ? Number(l.size) : undefined,
    };
  }

  /**
   * What a job queued now records of the project's Ultra HDR auto-generation
   * setting, so turning it on or off later does not change the job's images.
   */
  private async jobHdrColumn(projectId: string): Promise<Prisma.InputJsonValue> {
    const project = await this.prisma.project.findUnique({
      where: { id: projectId },
      select: { hdrEnabled: true, hdrDefaultParams: true },
    });
    return jobHdrSnapshot({
      hdrEnabled: Boolean(project?.hdrEnabled),
      hdrDefaultParams: project?.hdrDefaultParams ?? null,
    }) as unknown as Prisma.InputJsonValue;
  }

  private async saveJobs(userId: string, projectId: string, jobs: Job[]): Promise<void> {
    await this.assertOwnedProject(userId, projectId);

    let hdr: Prisma.InputJsonValue | undefined;
    const queuedHdr = async () => (hdr ??= await this.jobHdrColumn(projectId));

    for (const job of jobs) {
      const existing = await this.prisma.job.findUnique({
        where: { id: job.id },
        select: { id: true, userId: true, projectId: true, status: true },
      });

      if (existing && (existing.userId !== userId || existing.projectId !== projectId)) {
        throw new Error('Job not found');
      }

      if (existing) {
        const dbStatus = existing.status;

        // Jobs already in-flight or finished are server-managed: never let a
        // bulk client snapshot overwrite them. A stale client carrying a
        // 'pending' status (or missing taskId) for a job that is currently
        // 'processing' would otherwise wipe taskId/imageUrl and strand the
        // job — DetachedPoller filters on `taskId NOT NULL` and would never
        // see it again, holding its concurrency slot until the next restart.
        if (dbStatus === 'processing' || dbStatus === 'completed') {
          continue;
        }

        // Whitelist client-driven status transitions. Anything else (e.g.
        // stale client sending status='pending' for a job that the server
        // already moved on from) silently keeps the DB status.
        const clientStatus = job.status;
        let nextStatus = dbStatus;
        if (clientStatus === dbStatus) {
          nextStatus = dbStatus;
        } else if (dbStatus === 'draft' && clientStatus === 'pending') {
          nextStatus = 'pending';
        } else if (dbStatus === 'pending' && clientStatus === 'draft') {
          nextStatus = 'draft';
        } else if (dbStatus === 'failed' && clientStatus === 'pending') {
          nextStatus = 'pending';
        }

        const updateData: any = {
          prompt: job.prompt,
          status: nextStatus,
          imageContexts: job.imageContexts ?? [],
          videoContexts: job.videoContexts ?? [],
          audioContexts: job.audioContexts ?? [],
          modelConfigId: job.modelConfigId ?? null,
          aspectRatio: job.aspectRatio ?? null,
          quality: job.quality ?? null,
          format: job.format ?? null,
          duration: job.duration ?? null,
          resolution: job.resolution ?? null,
          sound: job.sound ?? null,
          singleFrame: job.singleFrame ?? null,
          background: (job as any).background ?? null,
          filename: job.filename ?? null,
          providerId: job.providerId ?? null,
        };

        // The workflow snapshot is write-once from the client's point of view:
        // job lists are served without it (only GET .../configuration includes
        // it), so a bulk save carries `undefined` for every job it did not just
        // create. Writing `?? null` there erased the snapshot of every draft,
        // pending, or failed job whenever a later batch of drafts was saved,
        // and the album items those jobs went on to produce then reported that
        // their workflow was no longer available. Only write what was sent.
        if (job.workflowSnapshot !== undefined) {
          updateData.workflowSnapshot = job.workflowSnapshot;
        }
        if (job.comfyInputs !== undefined) {
          updateData.comfyInputs = job.comfyInputs;
        }
        if (job.tags !== undefined) {
          updateData.tags = job.tags;
        }
        if (job.sourceItems !== undefined) {
          updateData.sourceItems = sourceItemsColumn(job.sourceItems);
        }
        // Once a Civitai job has run, its params carry the seed the server
        // rolled; a client copy taken before that must not drop it.
        if (job.civitaiParams !== undefined && dbStatus === 'draft') {
          updateData.civitaiParams = job.civitaiParams;
        }
        if (job.loras !== undefined) {
          updateData.loras = job.loras.length > 0 ? job.loras : Prisma.DbNull;
        }

        // On retry, clear the prior error so the UI doesn't keep showing it.
        if (dbStatus === 'failed' && nextStatus === 'pending') {
          updateData.error = null;
        }
        if (dbStatus !== 'pending' && nextStatus === 'pending') {
          updateData.hdr = await queuedHdr();
        }

        // Deliberately not touching: taskId, imageUrl, thumbnailUrl,
        // optimizedUrl, resultText, size, optimizedSize, thumbnailSize, error
        // (except retry above). These are server-controlled and a stale
        // client snapshot must not be allowed to mutate them.

        // Optimistic concurrency: only update if status hasn't moved since
        // we fetched. Without this, QueueManager flipping the row to
        // 'processing' between findUnique and update would let us clobber
        // the snapshot back to whatever the client said.
        await this.prisma.job.updateMany({
          where: { id: job.id, status: dbStatus },
          data: updateData,
        });
      } else {
        const createData = {
          id: job.id,
          projectId,
          userId,
          prompt: job.prompt,
          status: job.status ?? 'pending',
          imageContexts: job.imageContexts ?? [],
          videoContexts: job.videoContexts ?? [],
          audioContexts: job.audioContexts ?? [],
          imageUrl: job.imageUrl ?? null,
          thumbnailUrl: job.thumbnailUrl ?? null,
          optimizedUrl: job.optimizedUrl ?? null,
          resultText: job.resultText ?? null,
          error: job.error ?? null,
          modelConfigId: job.modelConfigId ?? null,
          aspectRatio: job.aspectRatio ?? null,
          quality: job.quality ?? null,
          format: job.format ?? null,
          duration: job.duration ?? null,
          resolution: job.resolution ?? null,
          sound: job.sound ?? null,
          singleFrame: job.singleFrame ?? null,
          background: (job as any).background ?? null,
          taskId: job.taskId ?? null,
          filename: job.filename ?? null,
          tags: job.tags ?? null,
          sourceItems: sourceItemsColumn(job.sourceItems),
          size: job.size != null ? BigInt(job.size) : null,
          createdAt: job.createdAt ? new Date(job.createdAt) : new Date(),
          providerId: job.providerId ?? null,
          workflowSnapshot: job.workflowSnapshot ?? null,
          comfyInputs: job.comfyInputs ?? null,
          civitaiParams: job.civitaiParams ?? null,
          loras: job.loras?.length ? job.loras : null,
          ...((job.status ?? 'pending') === 'pending' ? { hdr: await queuedHdr() } : {}),
        };
        await this.prisma.job.create({ data: createData as any });
      }
    }

    // Delete client-managed jobs no longer in the list. Completed rows are
    // intentionally preserved because the project viewer now pages them
    // separately and most bulk saves do not include them.
    const newIds = new Set(jobs.map((j) => j.id));
    const dbJobs = await this.prisma.job.findMany({
      where: { projectId, userId },
      select: { id: true, status: true },
    });
    const toDelete = dbJobs
      .filter((j) => !newIds.has(j.id) && ['draft', 'pending', 'failed'].includes(j.status))
      .map((j) => j.id);
    if (toDelete.length) {
      await this.prisma.job.deleteMany({
        where: { id: { in: toDelete }, projectId, userId, status: { in: ['draft', 'pending', 'failed'] } },
      });
    }
  }

  /**
   * Targeted rewrite of S3 storage keys on job rows after a project rename.
   * Bypasses `saveJobs` (which protects server-controlled fields like
   * imageUrl/taskId from client-driven overwrites) because this operation is
   * a trusted server-side migration of storage keys, not a user edit.
   */
  async rewriteJobStorageKeys(
    userId: string,
    projectId: string,
    oldPrefix: string,
    newPrefix: string,
  ): Promise<void> {
    await this.assertOwnedProject(userId, projectId);

    const jobs = await this.prisma.job.findMany({
      where: { projectId, userId },
      select: { id: true, imageContexts: true, imageUrl: true, comfyInputs: true },
    });

    for (const job of jobs) {
      const currentContexts = (job.imageContexts as unknown as string[] | null) ?? [];
      const newContexts = currentContexts.map((ctx) =>
        typeof ctx === 'string' && ctx.startsWith(oldPrefix) ? ctx.replace(oldPrefix, newPrefix) : ctx,
      );
      const contextsChanged =
        newContexts.length !== currentContexts.length ||
        newContexts.some((ctx, i) => ctx !== currentContexts[i]);

      const newImageUrl =
        job.imageUrl && job.imageUrl.startsWith(oldPrefix)
          ? job.imageUrl.replace(oldPrefix, newPrefix)
          : null;

      const currentComfyInputs = Array.isArray(job.comfyInputs) ? (job.comfyInputs as unknown as ComfyJobInput[]) : null;
      let comfyInputsChanged = false;
      const newComfyInputs = currentComfyInputs?.map((input) => {
        if (input.kind === 'text' || typeof input.value !== 'string' || !input.value.startsWith(oldPrefix)) return input;
        comfyInputsChanged = true;
        return { ...input, value: input.value.replace(oldPrefix, newPrefix) };
      });

      const data: any = {};
      if (contextsChanged) data.imageContexts = newContexts;
      if (newImageUrl !== null) data.imageUrl = newImageUrl;
      if (comfyInputsChanged) data.comfyInputs = newComfyInputs;

      if (Object.keys(data).length > 0) {
        await this.prisma.job.update({ where: { id: job.id }, data });
      }
    }
  }

  private async saveWorkflow(userId: string, projectId: string, workflow: WorkflowItem[], options: SaveWorkflowOptions = {}): Promise<string> {
    await this.assertOwnedProject(userId, projectId);

    const seenIds = new Set<string>();
    const normalizedWorkflow = workflow.map((item, idx) => {
      const trimmedId = item.id?.trim();
      const id = trimmedId && !seenIds.has(trimmedId) ? trimmedId : crypto.randomUUID();
      seenIds.add(id);
      return {
        ...item,
        id,
        order: item.order ?? idx,
      };
    });

    // Lock the project row for this transaction to strictly serialize concurrent
    // workflow updates. This prevents Postgres Read Committed race conditions where
    // concurrent DELETE and INSERT statements step on each other causing unique constraint violations.
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM "Project" WHERE id = ${projectId} FOR NO KEY UPDATE`;

      // Checked under the lock, so no other save lands between the check and the write.
      const currentRows = await tx.workflowItem.findMany({ where: { projectId, project: { userId } } });
      checkWorkflowSave(currentRows, normalizedWorkflow, options);

      await tx.workflowItem.deleteMany({
        where: {
          projectId,
          project: { userId },
        },
      });

      if (!normalizedWorkflow.length) return workflowHash([]);

      // Item ids are unique across projects. A workflow brought in from
      // another project — a reused job snapshot after its results were moved
      // or copied here — still carries that project's ids, so those items get
      // new ones rather than colliding with the rows they came from.
      const takenIds = new Set((await tx.workflowItem.findMany({
        where: { id: { in: normalizedWorkflow.map((item) => item.id) } },
        select: { id: true },
      })).map((item) => item.id));

      await tx.workflowItem.createMany({
        data: normalizedWorkflow.map((item) => {
          const civitai = sanitizeCivitaiBinding(item.civitai, item.type);
          const runnerLora = sanitizeRunnerLora(item.runnerLora, item.type);
          return {
          id: takenIds.has(item.id) ? crypto.randomUUID() : item.id,
          projectId,
          type: item.type,
          // A model item's value is its options' AIRs, and a LoRA item's their names, kept in step with them.
          value: item.type === 'model' ? civitaiModelItemValue(civitai?.options)
            : runnerLora ? runnerLoraValue(runnerLora.options)
            : (item.value ?? null),
          order: item.order,
          thumbnailUrl: item.thumbnailUrl ?? null,
          optimizedUrl: item.optimizedUrl ?? null,
          selectedTags: this.toNullableJsonArray(item.selectedTags),
          tagMatchMode: item.tagMatchMode === 'and' ? 'and' : null,
          disabled: item.disabled ?? false,
          comfyTarget: item.comfyTarget
            ? { nodeId: item.comfyTarget.nodeId, input: item.comfyTarget.input, ...(item.comfyTarget.remix ? { remix: true } : {}) }
            : Prisma.DbNull,
          civitai: civitai ? (civitai as any) : Prisma.DbNull,
          runnerLora: runnerLora ? (runnerLora as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
          };
        }),
      });
      return workflowHash(await tx.workflowItem.findMany({ where: { projectId } }));
    });
  }

  private mapJob(j: any, options: { includeWorkflowSnapshot?: boolean } = {}): Job {
    const job: Job = {
      id: j.id,
      prompt: j.prompt,
      status: j.status,
      imageContexts: (j.imageContexts as string[]) ?? [],
      videoContexts: (j.videoContexts as string[]) ?? [],
      audioContexts: (j.audioContexts as string[]) ?? [],
      imageUrl: j.imageUrl ?? undefined,
      thumbnailUrl: j.thumbnailUrl ?? undefined,
      optimizedUrl: j.optimizedUrl ?? undefined,
      error: j.error ?? undefined,
      createdAt: j.createdAt instanceof Date ? j.createdAt.getTime() : j.createdAt,
      providerId: j.providerId ?? undefined,
      modelConfigId: j.modelConfigId ?? undefined,
      aspectRatio: j.aspectRatio ?? undefined,
      quality: j.quality ?? undefined,
      format: j.format as Job['format'] ?? undefined,
      duration: j.duration ?? undefined,
      resolution: j.resolution ?? undefined,
      sound: j.sound ?? undefined,
      singleFrame: j.singleFrame ?? undefined,
      background: j.background ?? undefined,
      resultText: j.resultText ?? undefined,
      taskId: j.taskId ?? undefined,
      filename: j.filename ?? undefined,
      size: j.size != null ? Number(j.size) : undefined,
      optimizedSize: j.optimizedSize != null ? Number(j.optimizedSize) : undefined,
      thumbnailSize: j.thumbnailSize != null ? Number(j.thumbnailSize) : undefined,
    };
    if (options.includeWorkflowSnapshot && Array.isArray(j.workflowSnapshot)) {
      job.workflowSnapshot = j.workflowSnapshot as WorkflowItem[];
    }
    if (Array.isArray(j.comfyInputs)) {
      job.comfyInputs = j.comfyInputs as ComfyJobInput[];
    }
    if (j.civitaiParams && typeof j.civitaiParams === 'object') {
      job.civitaiParams = j.civitaiParams as CivitaiGenerationConfig;
    }
    if (Array.isArray(j.loras)) {
      job.loras = sanitizeLoras(j.loras);
    }
    if (Array.isArray(j.tags)) {
      job.tags = j.tags as string[];
    }
    const sourceItems = normalizeSourceItems(j.sourceItems);
    if (sourceItems) {
      job.sourceItems = sourceItems;
    }
    return job;
  }

  private mapWorkflow(w: any): WorkflowItem {
    return {
      id: w.id,
      type: w.type,
      value: w.value ?? '',
      order: w.order,
      thumbnailUrl: w.thumbnailUrl ?? undefined,
      optimizedUrl: w.optimizedUrl ?? undefined,
      selectedTags: (w.selectedTags as string[]) ?? undefined,
      tagMatchMode: w.tagMatchMode === 'and' ? 'and' : undefined,
      disabled: w.disabled ?? false,
      comfyTarget: w.comfyTarget && typeof w.comfyTarget === 'object' ? (w.comfyTarget as ComfyBinding) : undefined,
      civitai: w.civitai && typeof w.civitai === 'object' ? (w.civitai as WorkflowItem['civitai']) : undefined,
      runnerLora: w.runnerLora ? sanitizeRunnerLora(w.runnerLora, w.type) : undefined,
    };
  }

  private mapAlbumItem(a: any): AlbumItem {
    return {
      id: a.id,
      jobId: a.jobId ?? '',
      prompt: a.prompt ?? '',
      textContent: a.textContent ?? undefined,
      imageContexts: (a.imageContexts as string[]) ?? [],
      videoContexts: (a.videoContexts as string[]) ?? [],
      audioContexts: (a.audioContexts as string[]) ?? [],
      tags: (a.tags as string[]) ?? [],
      sourceItems: normalizeSourceItems(a.sourceItems),
      imageUrl: a.imageUrl ?? '',
      thumbnailUrl: a.thumbnailUrl ?? undefined,
      optimizedUrl: a.optimizedUrl ?? undefined,
      providerId: a.providerId ?? undefined,
      modelConfigId: a.modelConfigId ?? undefined,
      aspectRatio: a.aspectRatio ?? undefined,
      quality: a.quality ?? undefined,
      format: a.format as AlbumItem['format'] ?? undefined,
      duration: a.duration ?? undefined,
      resolution: a.resolution ?? undefined,
      civitaiParams: a.civitaiParams && typeof a.civitaiParams === 'object' ? (a.civitaiParams as CivitaiGenerationConfig) : undefined,
      size: a.size != null ? Number(a.size) : undefined,
      optimizedSize: a.optimizedSize != null ? Number(a.optimizedSize) : undefined,
      thumbnailSize: a.thumbnailSize != null ? Number(a.thumbnailSize) : undefined,
      rawPurgedAt: a.rawPurgedAt instanceof Date ? a.rawPurgedAt.getTime() : undefined,
      ...(a.runner ? { runner: a.runner as AlbumItem['runner'] } : {}),
      width: a.width ?? undefined,
      height: a.height ?? undefined,
      createdAt: a.createdAt instanceof Date ? a.createdAt.getTime() : a.createdAt,
      hdr: a.hdr
        ? {
            id: a.hdr.id,
            albumItemId: a.hdr.albumItemId,
            preset: a.hdr.preset ?? undefined,
            stops: a.hdr.stops,
            knee: a.hdr.knee,
            curve: a.hdr.curve,
            sat: a.hdr.sat,
            gainMapQuality: a.hdr.gainMapQuality,
            gainMapScale: a.hdr.gainMapScale,
            paramsHash: a.hdr.paramsHash,
            status: a.hdr.status,
            gainMapUrl: a.hdr.gainMapKey ?? undefined,
            optGainMapUrl: a.hdr.optGainMapKey ?? a.hdr.gainMapKey ?? undefined,
            gainMapSize: a.hdr.gainMapSize != null ? Number(a.hdr.gainMapSize) : undefined,
            optGainMapSize: a.hdr.optGainMapSize != null ? Number(a.hdr.optGainMapSize) : undefined,
            gainMapMetadata: a.hdr.gainMapMetadata ?? undefined,
            generatedHash: a.hdr.generatedHash ?? undefined,
            error: a.hdr.error ?? undefined,
            generatedAt: a.hdr.generatedAt instanceof Date ? a.hdr.generatedAt.getTime() : undefined,
            updatedAt: a.hdr.updatedAt instanceof Date ? a.hdr.updatedAt.getTime() : undefined,
          }
        : undefined,
    };
  }

  private mapProjectImportTask(t: any): any {
    return {
      id: t.id,
      userId: t.userId,
      fileName: t.fileName ?? undefined,
      status: t.status,
      projectId: t.projectId ?? undefined,
      projectName: t.projectName ?? undefined,
      current: t.current ?? 0,
      total: t.total ?? 0,
      size: t.size != null ? Number(t.size) : undefined,
      s3Key: t.s3Key ?? undefined,
      driveConnectionId: t.driveConnectionId ?? undefined,
      driveFileId: t.driveFileId ?? undefined,
      driveProvider: t.driveConnection?.provider ?? undefined,
      bytesDownloaded: t.bytesDownloaded != null ? Number(t.bytesDownloaded) : undefined,
      error: t.error ?? undefined,
      createdAt: t.createdAt instanceof Date ? t.createdAt.getTime() : t.createdAt,
      expiresAt: t.expiresAt ? (t.expiresAt instanceof Date ? t.expiresAt.getTime() : t.expiresAt) : undefined,
    };
  }

  private mapExportTask(t: any): any {
    const extra = (t.data as any) ?? {};
    return {
      id: t.id,
      userId: t.userId,
      projectId: t.projectId ?? undefined,
      status: t.status,
      downloadUrl: t.downloadUrl ?? undefined,
      error: t.error ?? undefined,
      size: t.size != null ? Number(t.size) : undefined,
      createdAt: t.createdAt instanceof Date ? t.createdAt.getTime() : t.createdAt,
      expiresAt: t.expiresAt ? (t.expiresAt instanceof Date ? t.expiresAt.getTime() : t.expiresAt) : undefined,
      ...extra,
      // Only the worker's claim selects the payload.
      ...((t.payload as any) ?? {}),
    };
  }
}

/** An album item's Ultra HDR row as kept on its trash entry. */
interface TrashedHdr {
  id: string;
  preset: string | null;
  stops: number;
  knee: number;
  curve: number;
  sat: number;
  /** Absent on entries trashed before gain map quality and size existed. */
  gainMapQuality?: number;
  gainMapScale?: number;
  paramsHash: string;
  status: string;
  gainMapKey: string | null;
  gainMapSize: string | null;
  optGainMapKey: string | null;
  optGainMapSize: string | null;
  gainMapMetadata: unknown;
  generatedHash: string | null;
  error: string | null;
  generatedAt: string | null;
}

type HdrRow = Prisma.AlbumItemHdrGetPayload<Record<string, never>>;

function trashedHdrSnapshot(row: HdrRow): TrashedHdr {
  return {
    id: row.id,
    preset: row.preset,
    stops: row.stops,
    knee: row.knee,
    curve: row.curve,
    sat: row.sat,
    gainMapQuality: row.gainMapQuality,
    gainMapScale: row.gainMapScale,
    paramsHash: row.paramsHash,
    status: row.status,
    gainMapKey: row.gainMapKey,
    gainMapSize: row.gainMapSize != null ? row.gainMapSize.toString() : null,
    optGainMapKey: row.optGainMapKey,
    optGainMapSize: row.optGainMapSize != null ? row.optGainMapSize.toString() : null,
    gainMapMetadata: row.gainMapMetadata ?? null,
    generatedHash: row.generatedHash,
    error: row.error,
    generatedAt: row.generatedAt ? row.generatedAt.toISOString() : null,
  };
}

function readTrashedHdr(value: Prisma.JsonValue | null | undefined): TrashedHdr | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const hdr = value as unknown as TrashedHdr;
  return typeof hdr.paramsHash === 'string' ? hdr : null;
}

/** What `TRASHED_HDR_BYTES` counts, for one entry already read. */
function trashedHdrBytes(hdr: TrashedHdr | null): number {
  if (!hdr || hdr.status === 'processing') return 0;
  let bytes = hdr.gainMapKey ? Number(hdr.gainMapSize ?? 0) : 0;
  if (hdr.optGainMapKey && hdr.optGainMapKey !== hdr.gainMapKey) bytes += Number(hdr.optGainMapSize ?? 0);
  return bytes;
}

function hdrGainMapKeys(hdr: { gainMapKey: string | null; optGainMapKey: string | null } | null): string[] {
  if (!hdr) return [];
  return [...new Set([hdr.gainMapKey, hdr.optGainMapKey].filter((key): key is string => !!key))];
}

/**
 * A row trashed while queued goes back in the queue. One trashed mid-run lost
 * its files (the run finds its row gone and removes what it wrote), so it
 * comes back without a gain map and is generated again.
 */
function restoredHdrStatus(hdr: TrashedHdr): string {
  return hdr.status === 'pending' || hdr.status === 'processing' ? 'pending' : hdr.status;
}

function restoredHdrRow(
  hdr: TrashedHdr,
  owner: { albumItemId: string; projectId: string; userId: string },
): Prisma.AlbumItemHdrUncheckedCreateInput {
  const lostFiles = hdr.status === 'processing';
  return {
    id: hdr.id,
    ...owner,
    preset: hdr.preset,
    stops: hdr.stops,
    knee: hdr.knee,
    curve: hdr.curve,
    sat: hdr.sat,
    gainMapQuality: hdr.gainMapQuality ?? 100,
    gainMapScale: hdr.gainMapScale ?? 1,
    paramsHash: hdr.paramsHash,
    status: restoredHdrStatus(hdr),
    gainMapKey: lostFiles ? null : hdr.gainMapKey,
    gainMapSize: lostFiles || hdr.gainMapSize == null ? null : BigInt(hdr.gainMapSize),
    optGainMapKey: lostFiles ? null : hdr.optGainMapKey,
    optGainMapSize: lostFiles || hdr.optGainMapSize == null ? null : BigInt(hdr.optGainMapSize),
    gainMapMetadata: lostFiles || hdr.gainMapMetadata == null ? Prisma.DbNull : (hdr.gainMapMetadata as Prisma.InputJsonValue),
    generatedHash: lostFiles ? null : hdr.generatedHash,
    generatedAt: lostFiles || !hdr.generatedAt ? null : new Date(hdr.generatedAt),
    error: hdr.error,
  };
}
