import type { PrismaClient } from '@prisma/client';
import { projectDefaultUltraHdrParams, ultraHdrParamsFromRow, type UltraHdrParams } from './constants';
import { UltraHdrPresetService } from './presets';

/**
 * The params each album image is packaged with as Ultra HDR: its saved settings, or the project's
 * defaults for an image that has none. The database is the only source; nothing on screen counts.
 */
export async function savedUltraHdrParams(
  prisma: PrismaClient,
  userId: string,
  projectId: string | undefined,
  albumItemIds: string[],
): Promise<Map<string, UltraHdrParams>> {
  const [customPresets, project, rows] = await Promise.all([
    new UltraHdrPresetService(prisma).list(userId),
    projectId
      ? prisma.project.findFirst({ where: { id: projectId, userId, deletedAt: null }, select: { hdrDefaultParams: true } })
      : Promise.resolve(null),
    prisma.albumItemHdr.findMany({ where: { userId, albumItemId: { in: albumItemIds } } }),
  ]);
  const defaults = projectDefaultUltraHdrParams(project?.hdrDefaultParams, customPresets);
  const byItem = new Map(rows.map((row) => [row.albumItemId, row]));
  return new Map(
    albumItemIds.map((id) => {
      const row = byItem.get(id);
      return [id, row ? ultraHdrParamsFromRow(row, customPresets) : defaults];
    }),
  );
}
