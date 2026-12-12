import { z } from 'zod';
import type { AssistantToolDefinition, ToolDependencies } from './tool-definitions';
import {
  DEFAULT_ULTRA_HDR_PARAMS,
  hashUltraHdrParams,
  nextUltraHdrStatus,
  normalizeUltraHdrParams,
  ultraHdrParamColumns,
  type UltraHdrParams,
} from '../services/ultra-hdr/constants';
import { prepareVisualInspectionImage } from '../services/ultra-hdr/engine';
import { startProjectAlbumExport } from '../services/project-export';

const ULTRA_HDR_PRESET_VALUES = [
  'cinema_natural',
  'cinema_dramatic',
  'cinema_portrait',
  'high_impact',
  'mono',
  'custom',
] as const;

const ULTRA_HDR_PARAMS_SCHEMA = z.object({
  preset: z.enum(ULTRA_HDR_PRESET_VALUES).optional().describe(
    'Optional preset: "cinema_natural" (s2.5 k0.55 c1.2 rgb0.25, default), "cinema_dramatic" (s3 k0.55 c1.2 rgb0.25), "cinema_portrait" (s3 k0.62 c1.2 rgb0.25, protects skin), "high_impact" (s3.5 k0.55 c1.2 rgb0.25), "mono" (s3 k0.55 c1.2 sat=0), or "custom".',
  ),
  stops: z.number().min(1.5).max(4.0).optional().describe('Peak highlight boost in stops above SDR white (2^stops). 2.5 = 5.7x (~1150 nits), 3.0 = 8x (~1624 nits).'),
  knee: z.number().min(0.35).max(0.75).optional().describe('sRGB highlight threshold (0.35-0.75). Photography guide: portraits/skin 0.60-0.65, landscapes/general 0.55, night/neon 0.45-0.50.'),
  curve: z.number().min(0.8).max(2.0).optional().describe('Ramp exponent (default 1.2; higher = steeper, more restrained highlight lift).'),
  sat: z.number().min(0.0).max(0.6).optional().describe('3-channel RGB highlight chroma protection strength (0 = grayscale gain map, 0.25 = natural cinematic color, 0.45 = vivid).'),
});

export function createUltraHdrTools(deps: ToolDependencies): AssistantToolDefinition[] {
  const { prisma, storage, ultraHdrQueue, projectEvents } = deps;
  const tools: AssistantToolDefinition[] = [];

  // 1. Update project-level workflow Ultra HDR auto-generation settings
  tools.push({
    name: 'update_project_hdr_settings',
    title: 'Update Project Ultra HDR Settings',
    description:
      'Enable or disable automatic Ultra HDR gain-map generation for newly generated images in a project workflow, and set the project default HDR preset/parameters.',
    inputSchema: {
      projectId: z.string().min(1).describe('Project ID'),
      hdrEnabled: z.boolean().optional().describe('When true, newly generated images in this project are automatically queued for Ultra HDR gain-map generation.'),
      hdrDefaultParams: ULTRA_HDR_PARAMS_SCHEMA.optional().describe('Default Ultra HDR preset/parameters for this project.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    category: 'mutate',
    requiresConfirmation: false,
    handler: async (userId, input) => {
      const project = await prisma.project.findFirst({
        where: { id: input.projectId, userId },
        select: { id: true, name: true, hdrEnabled: true, hdrDefaultParams: true },
      });
      if (!project) return { text: JSON.stringify({ error: 'Project not found' }), isError: true };

      const hdrEnabled = typeof input.hdrEnabled === 'boolean' ? input.hdrEnabled : project.hdrEnabled;
      const hdrDefaultParams = input.hdrDefaultParams !== undefined
        ? normalizeUltraHdrParams(input.hdrDefaultParams)
        : normalizeUltraHdrParams((project.hdrDefaultParams as Partial<UltraHdrParams> | null) ?? DEFAULT_ULTRA_HDR_PARAMS);

      await prisma.project.update({
        where: { id: project.id },
        data: { hdrEnabled, hdrDefaultParams: hdrDefaultParams as any },
      });

      projectEvents?.notifyProjectChanged({
        userId,
        projectId: project.id,
        reason: 'hdr-settings-updated',
      });

      const payload = { projectId: project.id, projectName: project.name, hdrEnabled, hdrDefaultParams };
      return { text: JSON.stringify(payload), structuredContent: payload };
    },
  });

  // 2. List album items and their current Ultra HDR status (metadata only, keeps context light)
  tools.push({
    name: 'get_album_hdr_items',
    title: 'Get Album Ultra HDR Items',
    description:
      'List all image items in a project album with their current Ultra HDR parameters and queue status (pending/processing/ready/stale/failed/unset). Use inspect_album_images_for_hdr in batches of 1-6 items to visually inspect pixels before tuning.',
    inputSchema: {
      projectId: z.string().min(1).describe('Project ID'),
      status: z.enum(['all', 'unset', 'pending', 'processing', 'ready', 'stale', 'failed']).optional().default('all'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    category: 'read',
    handler: async (userId, input) => {
      const project = await prisma.project.findFirst({
        where: { id: input.projectId, userId },
        select: { id: true, name: true, hdrEnabled: true, hdrDefaultParams: true },
      });
      if (!project) return { text: JSON.stringify({ error: 'Project not found' }), isError: true };

      const albumItems = await prisma.albumItem.findMany({
        where: { projectId: project.id, userId, imageUrl: { not: null }, duration: null },
        orderBy: { createdAt: 'desc' },
        include: { hdr: true },
      });

      const mapped = albumItems
        .map((item) => ({
          albumItemId: item.id,
          prompt: item.prompt ? item.prompt.slice(0, 160) : undefined,
          aspectRatio: item.aspectRatio ?? undefined,
          status: item.hdr?.status ?? 'unset',
          params: item.hdr
            ? {
                preset: item.hdr.preset ?? 'custom',
                stops: item.hdr.stops,
                knee: item.hdr.knee,
                curve: item.hdr.curve,
                sat: item.hdr.sat,
              }
            : null,
          error: item.hdr?.error ?? undefined,
        }))
        .filter((item) => input.status === 'all' || item.status === input.status);

      const payload = {
        projectId: project.id,
        projectName: project.name,
        hdrEnabled: project.hdrEnabled,
        hdrDefaultParams: normalizeUltraHdrParams(
          (project.hdrDefaultParams as Partial<UltraHdrParams> | null) ?? DEFAULT_ULTRA_HDR_PARAMS,
        ),
        total: mapped.length,
        items: mapped,
      };
      return { text: JSON.stringify(payload), structuredContent: payload };
    },
  });

  // 3. Visually inspect 1-6 album images (returns real image pixels + luminance stats for multimodal reasoning!)
  tools.push({
    name: 'inspect_album_images_for_hdr',
    title: 'Inspect Album Images for Ultra HDR Tuning',
    description:
      'Load 1 to 6 album images (resized <=1024px) directly into visual context alongside sRGB luminance percentiles (p50/p90/p99 and % pixels above 0.55/0.62) so you can visually analyze lighting, skin tones, sky/speculars, and pick tailored Ultra HDR parameters.',
    inputSchema: {
      projectId: z.string().min(1).describe('Project ID'),
      albumItemIds: z.array(z.string().min(1)).min(1).max(6).describe('Up to 6 albumItemIds to inspect visually in one call.'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    category: 'read',
    handler: async (userId, input) => {
      const items = await prisma.albumItem.findMany({
        where: {
          projectId: input.projectId,
          userId,
          id: { in: input.albumItemIds },
          imageUrl: { not: null },
        },
        include: { hdr: true },
      });

      if (items.length === 0) {
        return { text: JSON.stringify({ error: 'No matching album images found' }), isError: true };
      }

      // Preserve requested order
      const byId = new Map(items.map((it) => [it.id, it]));
      const ordered = input.albumItemIds.map((id: string) => byId.get(id)).filter(Boolean);

      const inspected: any[] = [];
      const images: Array<{ mimeType: string; base64: string; dataUri: string }> = [];

      for (let i = 0; i < ordered.length; i++) {
        const item = ordered[i]!;
        const sourceKey = item.optimizedUrl || item.imageUrl;
        if (!sourceKey) continue;
        const buf = await storage.read(sourceKey);
        const vis = await prepareVisualInspectionImage(buf);
        images.push({ mimeType: vis.mimeType, base64: vis.base64, dataUri: vis.dataUri });
        inspected.push({
          imageIndex: i + 1,
          albumItemId: item.id,
          prompt: item.prompt ? item.prompt.slice(0, 160) : undefined,
          luminanceStats: vis.stats,
          currentHdr: item.hdr
            ? {
                status: item.hdr.status,
                preset: item.hdr.preset ?? 'custom',
                stops: item.hdr.stops,
                knee: item.hdr.knee,
                curve: item.hdr.curve,
                sat: item.hdr.sat,
              }
            : null,
        });
      }

      const payload = {
        projectId: input.projectId,
        count: inspected.length,
        tuningGuide:
          'Professional photography guide: Portraits/skin/white walls -> knee 0.60-0.65 (prevent glowing skin); Landscapes/sunsets -> knee 0.55; Night/neon -> knee 0.45-0.50; Cinema natural -> stops 2.5 sat 0.25; Dramatic backlight -> stops 3.0 sat 0.25.',
        imagesOrderNote: 'Attached images correspond 1-to-1 with imageIndex 1..N in items.',
        items: inspected,
      };

      return {
        text: JSON.stringify(payload),
        structuredContent: payload,
        images,
      };
    },
  });

  // 4. Update HDR parameters for one or more album items (and optionally enqueue generation)
  tools.push({
    name: 'update_album_hdr_params',
    title: 'Update Album Ultra HDR Parameters',
    description:
      'Set tailored Ultra HDR parameters per album image (supports batch array of per-image settings). Optionally set enqueue=true to queue full-resolution Q100 gain-map generation immediately.',
    inputSchema: {
      projectId: z.string().min(1).describe('Project ID'),
      items: z.array(
        z.object({
          albumItemId: z.string().min(1),
          preset: z.enum(ULTRA_HDR_PRESET_VALUES).optional(),
          stops: z.number().min(1.5).max(4.0).optional(),
          knee: z.number().min(0.35).max(0.75).optional(),
          curve: z.number().min(0.8).max(2.0).optional(),
          sat: z.number().min(0.0).max(0.6).optional(),
        }),
      ).min(1).max(200),
      enqueue: z.boolean().optional().default(false).describe('If true, immediately enqueue updated items into the global Ultra HDR worker queue.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    category: 'mutate',
    requiresConfirmation: false,
    handler: async (userId, input) => {
      const ids = input.items.map((x: { albumItemId: string }) => x.albumItemId);
      const dbItems = await prisma.albumItem.findMany({
        where: { projectId: input.projectId, userId, id: { in: ids }, imageUrl: { not: null }, duration: null },
        include: { hdr: true },
      });
      const validById = new Map(dbItems.map((it) => [it.id, it]));

      const results: any[] = [];
      for (const spec of input.items) {
        const existing = validById.get(spec.albumItemId);
        if (!existing) continue;
        const params = normalizeUltraHdrParams(spec);
        const paramsHash = hashUltraHdrParams(params);
        const nextStatus = nextUltraHdrStatus(existing.hdr, paramsHash, input.enqueue);
        const columns = ultraHdrParamColumns(params, paramsHash);
        await prisma.albumItemHdr.upsert({
          where: { albumItemId: spec.albumItemId },
          create: { albumItemId: spec.albumItemId, projectId: input.projectId, userId, ...columns, status: nextStatus, error: null },
          update: { ...columns, status: nextStatus, error: null },
        });
        results.push({ albumItemId: spec.albumItemId, status: nextStatus, params });
      }

      if (input.enqueue && results.length > 0) {
        ultraHdrQueue?.kick();
      }
      projectEvents?.notifyProjectChanged({
        userId,
        projectId: input.projectId,
        reason: 'hdr-batch-updated',
      });

      const payload = { projectId: input.projectId, updated: results.length, enqueued: input.enqueue, results };
      return { text: JSON.stringify(payload), structuredContent: payload };
    },
  });

  // 5. Enqueue full-res Q100 Gain Map generation into global FIFO queue
  tools.push({
    name: 'generate_album_hdr_gainmaps',
    title: 'Generate Album Ultra HDR Gain Maps',
    description:
      'Enqueue specified album items (or all pending/stale/failed/unset images in the album) into the global FIFO Ultra HDR worker queue to generate full-res Raw + 2K Opt Q100 Gain Maps in S3.',
    inputSchema: {
      projectId: z.string().min(1).describe('Project ID'),
      albumItemIds: z.array(z.string().min(1)).optional().describe('Optional subset of albumItemIds; omit to enqueue all pending/stale/failed/unset images.'),
      force: z.boolean().optional().default(false).describe('If true, regenerate even items already marked ready.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    category: 'mutate',
    requiresConfirmation: false,
    handler: async (userId, input) => {
      if (!ultraHdrQueue) {
        return { text: JSON.stringify({ error: 'Ultra HDR queue is not initialized' }), isError: true };
      }
      const res = await ultraHdrQueue.enqueueProjectItems(userId, input.projectId, input.albumItemIds, input.force);
      const queueStatus = await ultraHdrQueue.getUserQueueStatus(userId);
      const payload = {
        projectId: input.projectId,
        enqueued: res.enqueued,
        userQueue: {
          pending: queueStatus.pending,
          processing: queueStatus.processing,
          failed: queueStatus.failed,
          concurrency: queueStatus.concurrency,
        },
      };
      return { text: JSON.stringify(payload), structuredContent: payload };
    },
  });

  // 6. Export album as Ultra HDR ZIP into S3 export bucket
  tools.push({
    name: 'export_album_hdr',
    title: 'Export Album as Ultra HDR ZIP',
    description:
      'Start a background export task that packages the project album images (Raw + Gain Map -> standard Ultra HDR .jpg, with automatic SDR fallback for ungenerated items) into a ZIP archive in S3.',
    inputSchema: {
      projectId: z.string().min(1).describe('Project ID'),
      itemIds: z.array(z.string().min(1)).optional().describe('Optional subset of albumItemIds; omit to export the entire album.'),
      packageName: z.string().optional().describe('Optional ZIP archive display name.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    category: 'mutate',
    requiresConfirmation: false,
    handler: async (userId, input) => {
      const started = await startProjectAlbumExport(
        {
          repository: deps.repository,
          userRepository: deps.userRepository,
          storage: deps.storage,
          exportStorage: deps.exportStorage,
          exportManager: deps.exportManager,
        },
        userId,
        {
          projectId: input.projectId,
          itemIds: input.itemIds,
          packageName: input.packageName,
          exportVersion: 'raw',
          includeUltraHdr: true,
        },
      );
      return { text: JSON.stringify(started), structuredContent: started };
    },
  });

  return tools;
}
