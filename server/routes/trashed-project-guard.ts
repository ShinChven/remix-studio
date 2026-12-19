import type { Context, Hono, Next } from 'hono';
import type { PrismaClient } from '@prisma/client';

/**
 * Whether the project with this id sits in the recycle bin. A project id
 * belongs to one user, so no owner is needed: another user gets the same
 * "not found" the route itself would give them.
 */
export async function isProjectInTrash(prisma: PrismaClient, projectId: string): Promise<boolean> {
  if (!projectId) return false;
  const row = await prisma.project.findFirst({ where: { id: projectId, deletedAt: { not: null } }, select: { id: true } });
  return row !== null;
}

/**
 * Answer every request under a project's own paths with "not found" while the
 * project is in the recycle bin, before any route reads its jobs, album,
 * workflow or exports. Paths that only look like a project id (such as
 * `/api/projects/rename`) match no project and pass through.
 */
export function guardTrashedProjects(
  app: Hono<any>,
  prisma: PrismaClient,
  routes: { prefix: string; param: string; notFound: (c: Context) => Response }[],
) {
  for (const { prefix, param, notFound } of routes) {
    const guard = async (c: Context, next: Next) => {
      if (await isProjectInTrash(prisma, c.req.param(param) ?? '')) return notFound(c);
      await next();
    };
    app.use(`${prefix}/:${param}`, guard);
    app.use(`${prefix}/:${param}/*`, guard);
  }
}
