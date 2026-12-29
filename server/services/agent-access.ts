import type { PrismaClient } from '@prisma/client';

/**
 * What the user has closed to AI agents: libraries, projects, project albums
 * and campaigns they marked as blocked. The in-app assistant and MCP clients
 * then cannot list, read, use or change them; the user's own pages are
 * unaffected.
 */

/** Projects whose album agents cannot reach: closed by itself or with the whole project. */
const ALBUM_BLOCKED = { OR: [{ albumAgentBlocked: true }, { agentBlocked: true }] };

/** The user's libraries among `ids` that are blocked. */
export async function findBlockedLibraryIds(prisma: PrismaClient, userId: string, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await prisma.library.findMany({ where: { id: { in: ids }, userId, agentBlocked: true }, select: { id: true } });
  return new Set(rows.map((row) => row.id));
}

/**
 * The user's projects that are blocked as a whole, among `projectIds` and the
 * projects that `batchIds` (generation batches) and `groupIds` (project
 * groups) belong to or hold.
 */
export async function findBlockedProjectIds(
  prisma: PrismaClient,
  userId: string,
  { projectIds = [], batchIds = [], groupIds = [] }: { projectIds?: string[]; batchIds?: string[]; groupIds?: string[] },
): Promise<Set<string>> {
  if (projectIds.length === 0 && batchIds.length === 0 && groupIds.length === 0) return new Set();
  const rows = await prisma.project.findMany({
    where: {
      userId,
      agentBlocked: true,
      OR: [{ id: { in: projectIds } }, { jobBatches: { some: { id: { in: batchIds } } } }, { groupId: { in: groupIds }, deletedAt: null }],
    },
    select: { id: true },
  });
  return new Set(rows.map((row) => row.id));
}

/** The user's projects among `ids` whose album is blocked, by itself or with the whole project. */
export async function findBlockedAlbumIds(prisma: PrismaClient, userId: string, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await prisma.project.findMany({ where: { id: { in: ids }, userId, ...ALBUM_BLOCKED }, select: { id: true } });
  return new Set(rows.map((row) => row.id));
}

/** The user's campaigns that are blocked, among `campaignIds` and the campaigns `postIds` belong to. */
export async function findBlockedCampaignIds(
  prisma: PrismaClient,
  userId: string,
  { campaignIds = [], postIds = [] }: { campaignIds?: string[]; postIds?: string[] },
): Promise<Set<string>> {
  if (campaignIds.length === 0 && postIds.length === 0) return new Set();
  const rows = await prisma.campaign.findMany({
    where: {
      userId,
      agentBlocked: true,
      OR: [{ id: { in: campaignIds } }, { posts: { some: { id: { in: postIds } } } }],
    },
    select: { id: true },
  });
  return new Set(rows.map((row) => row.id));
}

/** The libraries a project's workflow reads from; `enabledOnly` leaves out steps that are turned off. */
export async function findWorkflowLibraryIds(
  prisma: PrismaClient,
  userId: string,
  projectId: string,
  { enabledOnly = false }: { enabledOnly?: boolean } = {},
): Promise<string[]> {
  const rows = await prisma.workflowItem.findMany({
    where: { projectId, project: { userId }, type: 'library' },
    select: { value: true, disabled: true },
  });
  return [...new Set(rows.filter((row) => !(enabledOnly && row.disabled)).map((row) => row.value))];
}

/**
 * The storage keys among `keys` that hold a file of something blocked. A file
 * named both by a blocked place and an open one counts as blocked.
 */
export async function findBlockedStorageKeys(prisma: PrismaClient, userId: string, keys: string[]): Promise<Set<string>> {
  const requested = new Set(keys);
  if (requested.size === 0) return new Set();

  const inList = { in: [...requested] };
  const resultFiles = { OR: [{ imageUrl: inList }, { thumbnailUrl: inList }, { optimizedUrl: inList }] };
  const [libraryItems, albumItems, jobs, postMedia] = await Promise.all([
    prisma.libraryItem.findMany({
      where: {
        library: { userId, agentBlocked: true },
        OR: [{ content: inList }, { thumbnailUrl: inList }, { optimizedUrl: inList }],
      },
      select: { content: true, thumbnailUrl: true, optimizedUrl: true },
    }),
    prisma.albumItem.findMany({
      where: { project: { userId, ...ALBUM_BLOCKED }, ...resultFiles },
      select: { imageUrl: true, thumbnailUrl: true, optimizedUrl: true },
    }),
    prisma.job.findMany({
      where: { project: { userId, ...ALBUM_BLOCKED }, ...resultFiles },
      select: { imageUrl: true, thumbnailUrl: true, optimizedUrl: true },
    }),
    prisma.postMedia.findMany({
      where: {
        post: { campaign: { userId, agentBlocked: true } },
        OR: [{ sourceUrl: inList }, { processedUrl: inList }, { thumbnailUrl: inList }],
      },
      select: { sourceUrl: true, processedUrl: true, thumbnailUrl: true },
    }),
  ]);

  const files = [...libraryItems, ...albumItems, ...jobs, ...postMedia].flatMap((row) => Object.values(row));
  return new Set(files.filter((file): file is string => file !== null && requested.has(file)));
}
