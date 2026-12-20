import type { Prisma, PrismaClient } from '@prisma/client';
import type { ProjectNote, ProjectNoteSource } from '../../src/types';

export const MAX_NOTE_TITLE_LENGTH = 200;
export const MAX_NOTE_CONTENT_LENGTH = 100_000;
export const MAX_BUNDLE_NOTES = 1000;

export class ProjectNoteNotFoundError extends Error {
  readonly code = 'note_not_found';
  constructor() {
    super('Project note not found.');
    this.name = 'ProjectNoteNotFoundError';
  }
}

export class ProjectNoteValidationError extends Error {
  readonly code = 'invalid_note';
  constructor(message: string) {
    super(message);
    this.name = 'ProjectNoteValidationError';
  }
}

const VALID_SOURCES = new Set<ProjectNoteSource>(['manual', 'assistant', 'mcp']);

export function normalizeNoteSource(raw: unknown): ProjectNoteSource {
  return typeof raw === 'string' && VALID_SOURCES.has(raw as ProjectNoteSource) ? (raw as ProjectNoteSource) : 'manual';
}

function normalizeTitle(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== 'string') throw new ProjectNoteValidationError('Note title must be a string.');
  const trimmed = raw.trim();
  if (trimmed.length > MAX_NOTE_TITLE_LENGTH) {
    throw new ProjectNoteValidationError(`Note title must be at most ${MAX_NOTE_TITLE_LENGTH} characters.`);
  }
  return trimmed || null;
}

function normalizeContent(raw: unknown, required = true): string {
  if (typeof raw !== 'string') throw new ProjectNoteValidationError('Note content must be a string.');
  if (required && !raw.trim()) throw new ProjectNoteValidationError('Note content cannot be empty.');
  if (raw.length > MAX_NOTE_CONTENT_LENGTH) {
    throw new ProjectNoteValidationError(`Note content must be at most ${MAX_NOTE_CONTENT_LENGTH} characters.`);
  }
  return raw;
}

function mapNote(row: {
  id: string;
  projectId: string;
  title: string | null;
  content: string;
  pinned: boolean;
  source: string;
  updatedBySource: string | null;
  createdAt: Date;
  updatedAt: Date;
}): ProjectNote {
  return {
    id: row.id,
    projectId: row.projectId,
    title: row.title ?? undefined,
    content: row.content,
    pinned: row.pinned,
    source: normalizeNoteSource(row.source),
    updatedBySource: row.updatedBySource ? normalizeNoteSource(row.updatedBySource) : undefined,
    createdAt: row.createdAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
  };
}

export class ProjectNoteRepository {
  constructor(private readonly prisma: PrismaClient) {}

  private async assertProject(userId: string, projectId: string): Promise<void> {
    const project = await this.prisma.project.findFirst({
      where: { id: projectId, userId, deletedAt: null },
      select: { id: true },
    });
    if (!project) {
      const err = new Error('Project not found');
      (err as any).code = 'project_not_found';
      throw err;
    }
  }

  async listProjectNotes(
    userId: string,
    projectId: string,
    options: { q?: string; pinned?: boolean; sort?: 'updated' | 'created'; page?: number; limit?: number } = {},
  ): Promise<{ items: ProjectNote[]; total: number; page: number; pages: number }> {
    await this.assertProject(userId, projectId);
    const page = Math.max(1, Math.floor(options.page ?? 1));
    const limit = Math.min(100, Math.max(1, Math.floor(options.limit ?? 50)));
    const skip = (page - 1) * limit;
    const q = options.q?.trim();

    const where: Prisma.ProjectNoteWhereInput = { projectId, userId };
    if (options.pinned !== undefined) where.pinned = options.pinned;
    if (q) {
      where.OR = [
        { title: { contains: q, mode: 'insensitive' } },
        { content: { contains: q, mode: 'insensitive' } },
      ];
    }

    const orderBy: Prisma.ProjectNoteOrderByWithRelationInput[] =
      options.sort === 'created'
        ? [{ pinned: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }]
        : [{ pinned: 'desc' }, { updatedAt: 'desc' }, { id: 'desc' }];

    const [total, rows] = await Promise.all([
      this.prisma.projectNote.count({ where }),
      this.prisma.projectNote.findMany({ where, skip, take: limit, orderBy }),
    ]);

    return {
      items: rows.map(mapNote),
      total,
      page,
      pages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  async getAllProjectNotes(userId: string, projectId: string): Promise<ProjectNote[]> {
    const rows = await this.prisma.projectNote.findMany({
      where: { projectId, userId },
      orderBy: [{ pinned: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
    });
    return rows.map(mapNote);
  }

  async getProjectNote(userId: string, projectId: string, noteId: string): Promise<ProjectNote | null> {
    const row = await this.prisma.projectNote.findFirst({ where: { id: noteId, projectId, userId } });
    return row ? mapNote(row) : null;
  }

  async countProjectNotes(userId: string, projectId: string): Promise<number> {
    return this.prisma.projectNote.count({ where: { projectId, userId } });
  }

  async createProjectNote(
    userId: string,
    projectId: string,
    input: { title?: string | null; content: string; pinned?: boolean; source: ProjectNoteSource; updatedBySource?: ProjectNoteSource; createdAt?: number; updatedAt?: number },
  ): Promise<ProjectNote> {
    await this.assertProject(userId, projectId);
    const title = normalizeTitle(input.title) ?? null;
    const content = normalizeContent(input.content, true);
    const source = normalizeNoteSource(input.source);
    const updatedBySource = input.updatedBySource ? normalizeNoteSource(input.updatedBySource) : source;
    const created = await this.prisma.projectNote.create({
      data: {
        projectId,
        userId,
        title,
        content,
        pinned: Boolean(input.pinned),
        source,
        updatedBySource,
        ...(input.createdAt ? { createdAt: new Date(input.createdAt) } : {}),
        ...(input.updatedAt ? { updatedAt: new Date(input.updatedAt) } : {}),
      },
    });
    return mapNote(created);
  }

  async updateProjectNote(
    userId: string,
    projectId: string,
    noteId: string,
    input: { title?: string | null; content?: string; pinned?: boolean; actorSource: ProjectNoteSource },
  ): Promise<ProjectNote> {
    const existing = await this.prisma.projectNote.findFirst({ where: { id: noteId, projectId, userId }, select: { id: true } });
    if (!existing) throw new ProjectNoteNotFoundError();

    const data: Prisma.ProjectNoteUpdateInput = {
      updatedBySource: normalizeNoteSource(input.actorSource),
      updatedAt: new Date(),
    };
    if (input.title !== undefined) data.title = normalizeTitle(input.title) ?? null;
    if (input.content !== undefined) data.content = normalizeContent(input.content, true);
    if (input.pinned !== undefined) data.pinned = Boolean(input.pinned);

    const updated = await this.prisma.projectNote.update({ where: { id: noteId }, data });
    return mapNote(updated);
  }

  /** Atomically appends text under a row lock so concurrent MCP/Assistant appends never clobber each other. */
  async appendProjectNote(
    userId: string,
    projectId: string,
    noteId: string,
    input: { content: string; separator?: string; actorSource: ProjectNoteSource },
  ): Promise<ProjectNote> {
    const addition = normalizeContent(input.content, true);
    const separator = typeof input.separator === 'string' ? input.separator : '\n\n';
    if (separator.length > 64) {
      throw new ProjectNoteValidationError('Separator is too long.');
    }
    const actorSource = normalizeNoteSource(input.actorSource);

    return this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string; content: string }>>`
        SELECT id, content FROM "ProjectNote"
        WHERE id = ${noteId} AND "projectId" = ${projectId} AND "userId" = ${userId}
        FOR UPDATE
      `;
      if (locked.length === 0) throw new ProjectNoteNotFoundError();

      const current = locked[0].content;
      const next = current.length > 0 ? `${current}${separator}${addition}` : addition;
      if (next.length > MAX_NOTE_CONTENT_LENGTH) {
        throw new ProjectNoteValidationError(`Note content would exceed ${MAX_NOTE_CONTENT_LENGTH} characters.`);
      }

      const updated = await tx.projectNote.update({
        where: { id: noteId },
        data: { content: next, updatedBySource: actorSource, updatedAt: new Date() },
      });
      return mapNote(updated);
    });
  }

  async deleteProjectNote(userId: string, projectId: string, noteId: string): Promise<boolean> {
    const result = await this.prisma.projectNote.deleteMany({
      where: { id: noteId, projectId, userId },
    });
    return result.count > 0;
  }
}
