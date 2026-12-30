import { Prisma, type PrismaClient } from '@prisma/client';
import type { CivitaiGenerationConfig, ProjectGroup, ProjectGroupCover, ProjectType } from '../../src/types';
import type { ProjectRepository } from './project-repository';

export class ProjectGroupNameConflictError extends Error {
  readonly code = 'group_name_conflict';
  constructor(name: string) {
    super(`A project group named "${name}" already exists.`);
    this.name = 'ProjectGroupNameConflictError';
  }
}

export class ProjectGroupNotFoundError extends Error {
  readonly code = 'group_not_found';
  constructor() {
    super('Project group not found.');
    this.name = 'ProjectGroupNotFoundError';
  }
}

export class ProjectGroupValidationError extends Error {
  readonly code = 'invalid_group';
  constructor(message: string) {
    super(message);
    this.name = 'ProjectGroupValidationError';
  }
}

const MAX_GROUP_NAME_LENGTH = 80;
const MAX_GROUP_DESCRIPTION_LENGTH = 2000;

export function normalizeGroupName(raw: unknown): string {
  if (typeof raw !== 'string') throw new ProjectGroupValidationError('Group name is required.');
  const trimmed = raw.trim();
  if (!trimmed) throw new ProjectGroupValidationError('Group name is required.');
  if (trimmed.length > MAX_GROUP_NAME_LENGTH) {
    throw new ProjectGroupValidationError(`Group name must be at most ${MAX_GROUP_NAME_LENGTH} characters.`);
  }
  return trimmed;
}

export function normalizeGroupDescription(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== 'string') throw new ProjectGroupValidationError('Group description must be a string.');
  const trimmed = raw.trim();
  if (trimmed.length > MAX_GROUP_DESCRIPTION_LENGTH) {
    throw new ProjectGroupValidationError(`Group description must be at most ${MAX_GROUP_DESCRIPTION_LENGTH} characters.`);
  }
  return trimmed || null;
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

function normalizeIdList(raw: unknown, field: string): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new ProjectGroupValidationError(`${field} must be an array of project IDs.`);
  return Array.from(
    new Set(
      raw
        .filter((id): id is string => typeof id === 'string')
        .map((id) => id.trim())
        .filter(Boolean),
    ),
  );
}

export interface ProjectGroupUpdateInput {
  name?: string;
  description?: string | null;
  addProjectIds?: string[];
  removeProjectIds?: string[];
  setProjectIds?: string[];
}

export class ProjectGroupRepository {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly projects: ProjectRepository,
  ) {}

  private async assertOwnedProjects(tx: Prisma.TransactionClient, userId: string, projectIds: string[]): Promise<void> {
    if (projectIds.length === 0) return;
    const rows = await tx.project.findMany({
      where: { id: { in: projectIds }, userId, deletedAt: null },
      select: { id: true },
    });
    if (rows.length !== projectIds.length) {
      const found = new Set(rows.map((r) => r.id));
      const missing = projectIds.find((id) => !found.has(id));
      throw new ProjectGroupValidationError(`Project not found or unavailable: ${missing ?? ''}`.trim());
    }
  }

  private async hydrateGroups(
    userId: string,
    groups: Array<{ id: string; name: string; description: string | null; createdAt: Date; updatedAt: Date }>,
    includeProjectIds = false,
    excludeAgentBlocked = false,
  ): Promise<ProjectGroup[]> {
    if (groups.length === 0) return [];
    const groupIds = groups.map((g) => g.id);

    const memberProjects = await this.prisma.project.findMany({
      where: { userId, groupId: { in: groupIds }, deletedAt: null, ...(excludeAgentBlocked ? { agentBlocked: false } : {}) },
      select: { id: true, groupId: true, name: true, type: true, status: true, civitaiConfig: true, createdAt: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });

    const allProjectIds = memberProjects.map((p) => p.id);
    // Batch both lookups once across the whole page to avoid N+1 queries.
    const [sizes, covers] = allProjectIds.length > 0
      ? await Promise.all([
          this.projects.getProjectSizes(userId, allProjectIds),
          this.projects.getAlbumCovers(allProjectIds),
        ])
      : [{}, new Map()];

    const byGroup = new Map<string, typeof memberProjects>();
    for (const p of memberProjects) {
      if (!p.groupId) continue;
      const list = byGroup.get(p.groupId) ?? [];
      list.push(p);
      byGroup.set(p.groupId, list);
    }

    return groups.map((group) => {
      const members = byGroup.get(group.id) ?? [];
      let activeProjectCount = 0;
      let archivedProjectCount = 0;
      let totalSize = 0;
      const typeCounts: Partial<Record<ProjectType, number>> = {};
      const groupCovers: ProjectGroupCover[] = [];

      for (const m of members) {
        if (m.status === 'archived') archivedProjectCount += 1;
        else activeProjectCount += 1;
        const type = (m.type || 'image') as ProjectType;
        typeCounts[type] = (typeCounts[type] ?? 0) + 1;
        totalSize += sizes[m.id] || 0;
      }

      // Prefer projects that actually have a visual cover first, then fill up to 3.
      const sortedForCover = [...members].sort((a, b) => {
        const aHas = covers.has(a.id) ? 1 : 0;
        const bHas = covers.has(b.id) ? 1 : 0;
        return bHas - aHas;
      });
      for (const m of sortedForCover.slice(0, 3)) {
        const cover = covers.get(m.id);
        const type = (m.type || 'image') as ProjectType;
        const mediaType = type === 'civitai' ? (m.civitaiConfig as CivitaiGenerationConfig | null)?.mediaType : undefined;
        groupCovers.push({
          projectId: m.id,
          name: m.name,
          type,
          ...(mediaType ? { mediaType } : {}),
          coverUrl: cover?.thumbnailUrl || cover?.optimizedUrl || (type === 'image' || type === 'comfyui' || (type === 'civitai' && mediaType !== 'video') ? cover?.imageUrl : null) || null,
        });
      }

      return {
        id: group.id,
        name: group.name,
        description: group.description ?? undefined,
        projectCount: members.length,
        activeProjectCount,
        archivedProjectCount,
        typeCounts,
        totalSize,
        covers: groupCovers,
        ...(includeProjectIds ? { projectIds: members.map((m) => m.id) } : {}),
        createdAt: group.createdAt.getTime(),
        updatedAt: group.updatedAt.getTime(),
      };
    });
  }

  async listProjectGroups(
    userId: string,
    options: { page?: number; limit?: number; q?: string; excludeAgentBlocked?: boolean } = {},
  ): Promise<{ items: ProjectGroup[]; total: number; page: number; pages: number }> {
    const page = Math.max(1, Math.floor(options.page ?? 1));
    const limit = Math.min(100, Math.max(1, Math.floor(options.limit ?? 24)));
    const skip = (page - 1) * limit;
    const q = options.q?.trim();

    const where: Prisma.ProjectGroupWhereInput = { userId };
    if (q) {
      where.OR = [
        { name: { contains: q, mode: 'insensitive' } },
        { description: { contains: q, mode: 'insensitive' } },
      ];
    }

    const [total, rows] = await Promise.all([
      this.prisma.projectGroup.count({ where }),
      this.prisma.projectGroup.findMany({
        where,
        skip,
        take: limit,
        orderBy: [{ updatedAt: 'desc' }, { name: 'asc' }],
      }),
    ]);

    const items = await this.hydrateGroups(userId, rows, false, options.excludeAgentBlocked);
    return {
      items,
      total,
      page,
      pages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  async getProjectGroup(userId: string, groupId: string): Promise<ProjectGroup | null> {
    const row = await this.prisma.projectGroup.findFirst({ where: { id: groupId, userId } });
    if (!row) return null;
    const [hydrated] = await this.hydrateGroups(userId, [row], true);
    return hydrated ?? null;
  }

  async createProjectGroup(
    userId: string,
    input: { name: string; description?: string | null; projectIds?: string[] },
  ): Promise<ProjectGroup> {
    const name = normalizeGroupName(input.name);
    const description = normalizeGroupDescription(input.description) ?? null;
    const projectIds = normalizeIdList(input.projectIds, 'projectIds');

    try {
      const created = await this.prisma.$transaction(async (tx) => {
        if (projectIds && projectIds.length > 0) {
          await this.assertOwnedProjects(tx, userId, projectIds);
        }
        const group = await tx.projectGroup.create({
          data: { userId, name, description },
        });
        if (projectIds && projectIds.length > 0) {
          await tx.project.updateMany({
            where: { id: { in: projectIds }, userId, deletedAt: null },
            data: { groupId: group.id },
          });
        }
        return group;
      });
      const [hydrated] = await this.hydrateGroups(userId, [created], true);
      return hydrated;
    } catch (error) {
      if (isUniqueViolation(error)) throw new ProjectGroupNameConflictError(name);
      throw error;
    }
  }

  async updateProjectGroup(
    userId: string,
    groupId: string,
    input: ProjectGroupUpdateInput,
  ): Promise<{ group: ProjectGroup; affectedProjectIds: string[] }> {
    const name = input.name !== undefined ? normalizeGroupName(input.name) : undefined;
    const description = normalizeGroupDescription(input.description);
    const addProjectIds = normalizeIdList(input.addProjectIds, 'addProjectIds');
    const removeProjectIds = normalizeIdList(input.removeProjectIds, 'removeProjectIds');
    const setProjectIds = normalizeIdList(input.setProjectIds, 'setProjectIds');

    if (setProjectIds !== undefined && (addProjectIds !== undefined || removeProjectIds !== undefined)) {
      throw new ProjectGroupValidationError('Cannot combine setProjectIds with addProjectIds or removeProjectIds.');
    }

    try {
      const { updated, affectedProjectIds } = await this.prisma.$transaction(async (tx) => {
        const existing = await tx.projectGroup.findFirst({ where: { id: groupId, userId } });
        if (!existing) throw new ProjectGroupNotFoundError();

        const affected = new Set<string>();

        if (setProjectIds !== undefined) {
          await this.assertOwnedProjects(tx, userId, setProjectIds);
          const currentActiveMembers = await tx.project.findMany({
            where: { userId, groupId, deletedAt: null },
            select: { id: true },
          });
          const targetSet = new Set(setProjectIds);
          const toRemove = currentActiveMembers.map((p) => p.id).filter((id) => !targetSet.has(id));
          const currentSet = new Set(currentActiveMembers.map((p) => p.id));
          const toAdd = setProjectIds.filter((id) => !currentSet.has(id));

          // Only non-trashed members are updated; trashed projects keep their original groupId.
          if (toRemove.length > 0) {
            await tx.project.updateMany({
              where: { id: { in: toRemove }, userId, groupId, deletedAt: null },
              data: { groupId: null },
            });
            toRemove.forEach((id) => affected.add(id));
          }
          if (toAdd.length > 0) {
            await tx.project.updateMany({
              where: { id: { in: toAdd }, userId, deletedAt: null },
              data: { groupId },
            });
            toAdd.forEach((id) => affected.add(id));
          }
        } else {
          if (addProjectIds && addProjectIds.length > 0) {
            await this.assertOwnedProjects(tx, userId, addProjectIds);
            await tx.project.updateMany({
              where: { id: { in: addProjectIds }, userId, deletedAt: null },
              data: { groupId },
            });
            addProjectIds.forEach((id) => affected.add(id));
          }
          if (removeProjectIds && removeProjectIds.length > 0) {
            await tx.project.updateMany({
              where: { id: { in: removeProjectIds }, userId, groupId, deletedAt: null },
              data: { groupId: null },
            });
            removeProjectIds.forEach((id) => affected.add(id));
          }
        }

        const data: Prisma.ProjectGroupUpdateInput = { updatedAt: new Date() };
        if (name !== undefined) data.name = name;
        if (description !== undefined) data.description = description;
        const row = await tx.projectGroup.update({ where: { id: groupId }, data });
        return { updated: row, affectedProjectIds: [...affected] };
      });

      const [hydrated] = await this.hydrateGroups(userId, [updated], true);
      return { group: hydrated, affectedProjectIds };
    } catch (error) {
      if (isUniqueViolation(error)) throw new ProjectGroupNameConflictError(name ?? '');
      throw error;
    }
  }

  async deleteProjectGroup(
    userId: string,
    groupId: string,
  ): Promise<{ affectedProjects: number; affectedProjectIds: string[] }> {
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.projectGroup.findFirst({ where: { id: groupId, userId }, select: { id: true } });
      if (!existing) throw new ProjectGroupNotFoundError();

      const members = await tx.project.findMany({
        where: { userId, groupId, deletedAt: null },
        select: { id: true },
      });
      await tx.projectGroup.delete({ where: { id: groupId } });
      return { affectedProjects: members.length, affectedProjectIds: members.map((m) => m.id) };
    });
  }
}
