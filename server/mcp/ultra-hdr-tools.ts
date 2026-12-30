import { z } from 'zod';
import type { AssistantToolDefinition, ToolDependencies } from './tool-definitions';
import {
  hashUltraHdrParams,
  nextUltraHdrStatus,
  normalizeUltraHdrParams,
  projectDefaultUltraHdrParams,
  ULTRA_HDR_CUSTOM_PRESET_LIMIT,
  ULTRA_HDR_PRESET_NAME_MAX,
  ultraHdrParamColumns,
  ultraHdrParamsFromRow,
  type UltraHdrCustomPreset,
  type UltraHdrParamRow,
} from '../services/ultra-hdr/constants';
import { prepareVisualInspectionImage } from '../services/ultra-hdr/engine';
import { builtInUltraHdrPresets, UltraHdrPresetError, UltraHdrPresetService } from '../services/ultra-hdr/presets';
import { ProjectExportError, startProjectAlbumExport, type StartedProjectExport } from '../services/project-export';
import { createCampaignMediaService } from '../services/campaign-media';
import { watermarkInputShape, watermarkOptionFromInput } from './campaign-media-tools';
import { exportMaxDimensionSchema } from '../utils/watermark';
import { createAppUrlBuilder } from './app-urls';
import {
  DEFAULT_EXPORT_WAIT_SECONDS,
  describeExportTask,
  MAX_EXPORT_WAIT_SECONDS,
  waitForExportTask,
} from './export-task-helpers';
import { savedUltraHdrParams } from '../services/ultra-hdr/saved-params';
import { parseUltraHdrSettings, UltraHdrSettingsError } from '../services/ultra-hdr/settings-input';

const PRESET_FIELD = z.string().min(1).describe(
  'Preset id. Built-in: "soft_hdr" (s1.5 k0.66 c1.2 rgb0.6, default), "cinema_natural" (s2.5 k0.55 c1.2 rgb0.25), "cinema_dramatic" (s3 k0.55 c1.2 rgb0.25), "cinema_portrait" (s3 k0.62 c1.2 rgb0.25, protects skin), "high_impact" (s3.5 k0.55 c1.2 rgb0.25), "mono" (s3 k0.55 c1.2 sat=0); or the id of one of the user\'s own presets (list_hdr_presets). Look values passed alongside override the preset\'s.',
);
const STOPS_FIELD = z.number().min(1.5).max(4.0).describe('Peak highlight boost in stops above SDR white (2^stops). 2.5 = 5.7x (~1150 nits), 3.0 = 8x (~1624 nits).');
const KNEE_FIELD = z.number().min(0.35).max(0.75).describe('sRGB highlight threshold (0.35-0.75). Photography guide: portraits/skin 0.60-0.65, landscapes/general 0.55, night/neon 0.45-0.50.');
const CURVE_FIELD = z.number().min(0.8).max(2.0).describe('Ramp exponent (default 1.2; higher = steeper, more restrained highlight lift).');
const SAT_FIELD = z.number().min(0.0).max(0.6).describe('3-channel RGB highlight chroma protection strength (0 = grayscale gain map, 0.25 = natural cinematic color, 0.45 = vivid).');
const QUALITY_FIELD = z.number().int().min(1).max(100).describe(
  'Gain map JPEG quality: 100 (default, best), 98, 95 or 90; other values snap to the nearest. 98 is visually the same as 100 and noticeably smaller; 90 may band smooth gradients. Not part of a preset. Omit to keep the current value.',
);
const SCALE_FIELD = z.number().int().min(1).max(8).describe(
  'Gain map size divisor per side: 1 (default, full size, pixel-aligned), 2 or 4; other values snap to the nearest. 4 stores 1/16 of the pixels and saves the most space, but highlights can glow past sharp bright edges (speculars, neon, text). Not part of a preset. Omit to keep the current value.',
);

const ULTRA_HDR_PARAMS_SCHEMA = z.object({
  preset: PRESET_FIELD.optional(),
  stops: STOPS_FIELD.optional(),
  knee: KNEE_FIELD.optional(),
  curve: CURVE_FIELD.optional(),
  sat: SAT_FIELD.optional(),
  gainMapQuality: QUALITY_FIELD.optional(),
  gainMapScale: SCALE_FIELD.optional(),
});

/** An item's params as the tools report them, named by preset when the look matches one. */
function reportedParams(row: UltraHdrParamRow, customPresets: readonly UltraHdrCustomPreset[]) {
  const params = ultraHdrParamsFromRow(row, customPresets);
  const custom = customPresets.find((p) => p.id === params.preset);
  return custom ? { ...params, presetName: custom.name } : params;
}

function presetToolError(e: unknown) {
  if (e instanceof UltraHdrPresetError) return { text: JSON.stringify({ error: e.message }), isError: true };
  throw e;
}

export function createUltraHdrTools(deps: ToolDependencies): AssistantToolDefinition[] {
  const { prisma, storage, ultraHdrQueue, projectEvents } = deps;
  const presets = new UltraHdrPresetService(prisma, deps.liveEvents);
  const campaignMedia = createCampaignMediaService(deps);
  const appUrls = createAppUrlBuilder(deps.appBaseUrl);
  const tools: AssistantToolDefinition[] = [];

  // 1. Update project-level workflow Ultra HDR auto-generation settings
  tools.push({
    name: 'update_project_hdr_settings',
    title: 'Update Project Ultra HDR Settings',
    description:
      'Enable or disable automatic Ultra HDR gain-map generation for newly generated images in a project workflow, and set the project default HDR preset/parameters (including gain map quality and size, which new images are generated with).',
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
        where: { id: input.projectId, userId, deletedAt: null },
        select: { id: true, name: true, hdrEnabled: true, hdrDefaultParams: true },
      });
      if (!project) return { text: JSON.stringify({ error: 'Project not found' }), isError: true };

      const customPresets = await presets.list(userId);
      const hdrEnabled = typeof input.hdrEnabled === 'boolean' ? input.hdrEnabled : project.hdrEnabled;
      const current = projectDefaultUltraHdrParams(project.hdrDefaultParams, customPresets);
      let hdrDefaultParams = current;
      if (input.hdrDefaultParams !== undefined) {
        try {
          hdrDefaultParams = parseUltraHdrSettings(input.hdrDefaultParams, { customPresets, current });
        } catch (e) {
          if (e instanceof UltraHdrSettingsError) return { text: JSON.stringify({ error: e.message }), isError: true };
          throw e;
        }
      }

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
        where: { id: input.projectId, userId, deletedAt: null },
        select: { id: true, name: true, hdrEnabled: true, hdrDefaultParams: true },
      });
      if (!project) return { text: JSON.stringify({ error: 'Project not found' }), isError: true };

      const albumItems = await prisma.albumItem.findMany({
        where: { projectId: project.id, userId, imageUrl: { not: null }, duration: null },
        orderBy: { createdAt: 'desc' },
        include: { hdr: true },
      });
      const customPresets = await presets.list(userId);

      const mapped = albumItems
        .map((item) => ({
          albumItemId: item.id,
          prompt: item.prompt ? item.prompt.slice(0, 160) : undefined,
          aspectRatio: item.aspectRatio ?? undefined,
          status: item.hdr?.status ?? 'unset',
          params: item.hdr ? reportedParams(item.hdr, customPresets) : null,
          gainMapBytes: item.hdr?.gainMapSize != null ? Number(item.hdr.gainMapSize) : undefined,
          error: item.hdr?.error ?? undefined,
        }))
        .filter((item) => input.status === 'all' || item.status === input.status);

      const payload = {
        projectId: project.id,
        projectName: project.name,
        hdrEnabled: project.hdrEnabled,
        hdrDefaultParams: projectDefaultUltraHdrParams(project.hdrDefaultParams, customPresets),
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

      const customPresets = await presets.list(userId);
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
          currentHdr: item.hdr ? { status: item.hdr.status, ...reportedParams(item.hdr, customPresets) } : null,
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
      'Set tailored Ultra HDR parameters per album image (supports batch array of per-image settings): a preset (built-in or one of the user\'s own), look values, and gain map quality and size. Any value left out keeps the image\'s saved setting (or the project default for an image without HDR yet); a preset sets all four look values. Entries with no values, values that are not numbers, or an unknown preset are refused and listed under errors, and nothing is saved for them. Optionally set enqueue=true to queue gain-map generation immediately.',
    inputSchema: {
      projectId: z.string().min(1).describe('Project ID'),
      items: z.array(
        z.object({
          albumItemId: z.string().min(1),
          preset: PRESET_FIELD.optional(),
          stops: STOPS_FIELD.optional(),
          knee: KNEE_FIELD.optional(),
          curve: CURVE_FIELD.optional(),
          sat: SAT_FIELD.optional(),
          gainMapQuality: QUALITY_FIELD.optional(),
          gainMapScale: SCALE_FIELD.optional(),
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
      const [customPresets, saved] = await Promise.all([
        presets.list(userId),
        savedUltraHdrParams(prisma, userId, input.projectId, dbItems.map((it) => it.id)),
      ]);

      const results: any[] = [];
      const errors: Array<{ albumItemId: string; error: string }> = [];
      for (const spec of input.items) {
        const existing = validById.get(spec.albumItemId);
        if (!existing) {
          errors.push({ albumItemId: spec.albumItemId, error: 'Not an image in this project album.' });
          continue;
        }
        const { albumItemId: _id, ...values } = spec;
        let params;
        try {
          // Values left out keep this image's saved settings.
          params = parseUltraHdrSettings(values, { customPresets, current: saved.get(existing.id)! });
        } catch (e) {
          if (e instanceof UltraHdrSettingsError) {
            errors.push({ albumItemId: spec.albumItemId, error: e.message });
            continue;
          }
          throw e;
        }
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

      const payload = { projectId: input.projectId, updated: results.length, enqueued: input.enqueue, results, ...(errors.length ? { errors } : {}) };
      if (results.length === 0) return { text: JSON.stringify(payload), structuredContent: payload, isError: true };
      return { text: JSON.stringify(payload), structuredContent: payload };
    },
  });

  // 5. Enqueue gain map generation into the global FIFO queue
  tools.push({
    name: 'generate_album_hdr_gainmaps',
    title: 'Generate Album Ultra HDR Gain Maps',
    description:
      'Enqueue specified album items (or all pending/stale/failed/unset images in the album) into the global FIFO Ultra HDR worker queue to generate Raw + 2K Opt gain maps in S3, at each item\'s gain map quality and size.',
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
        skipped: res.skipped,
        inFlight: res.inFlight,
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
      'Start a background export task that packages the project album images as standard Ultra HDR .jpg files in a ZIP archive. Each image uses its saved Ultra HDR settings (set with update_album_hdr_params), or the project defaults when it has none: a stored gain map made with those settings is reused, and any image without one gets a gain map made during the export, so generating first is optional. Video and audio items are included unchanged. Waits up to waitSeconds for completion and returns a temporary downloadUrl.',
    inputSchema: {
      projectId: z.string().min(1).optional().describe('Project ID. Required unless taskId is given.'),
      itemIds: z.array(z.string().min(1)).optional().describe('Optional subset of albumItemIds; omit to export the entire album.'),
      exportVersion: z.enum(['raw', 'optimized']).optional().default('raw').describe('Which asset variant to package with the gain map: "raw" originals (default) or "optimized" variants where available.'),
      packageName: z.string().optional().describe('Optional ZIP archive display name.'),
      ...watermarkInputShape('none', 'The watermark is drawn on each image and held at no boost on its gain map, so it shows at the same brightness on HDR and SDR screens. Try it first with preview_watermark.'),
      maxDimension: exportMaxDimensionSchema.optional().describe('Optional longest-edge size limit in px (256-8192) when exporting with a watermark. Never enlarges smaller images.'),
      taskId: z.string().min(1).optional().describe('Resume waiting on an export already started by this tool. When set, no new export is started.'),
      waitSeconds: z
        .number()
        .int()
        .min(0)
        .max(MAX_EXPORT_WAIT_SECONDS)
        .default(DEFAULT_EXPORT_WAIT_SECONDS)
        .describe(`How long to wait for the archive before returning progress (default ${DEFAULT_EXPORT_WAIT_SECONDS}s, max ${MAX_EXPORT_WAIT_SECONDS}s)`),
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    category: 'mutate',
    requiresConfirmation: false,
    handler: async (userId, input) => {
      let taskId = typeof input.taskId === 'string' ? input.taskId.trim() : '';
      let started: StartedProjectExport | undefined;
      if (!taskId) {
        const projectId = typeof input.projectId === 'string' ? input.projectId.trim() : '';
        if (!projectId) {
          return { text: JSON.stringify({ error: 'projectId is required unless taskId is provided.' }), isError: true };
        }
        let watermarkSettings;
        try {
          watermarkSettings = await campaignMedia.resolveWatermarkOption(userId, watermarkOptionFromInput(input), 'none');
        } catch (e: any) {
          return { text: JSON.stringify({ error: e?.message || 'Invalid watermark settings' }), isError: true };
        }
        try {
          started = await startProjectAlbumExport(
            {
              repository: deps.repository,
              userRepository: deps.userRepository,
              storage: deps.storage,
              exportStorage: deps.exportStorage,
              exportManager: deps.exportManager,
            },
            userId,
            {
              projectId,
              itemIds: input.itemIds,
              packageName: input.packageName,
              exportVersion: input.exportVersion === 'optimized' ? 'optimized' : 'raw',
              includeUltraHdr: true,
              ...(watermarkSettings ? { watermarkSettings } : {}),
              ...(input.maxDimension !== undefined ? { maxDimension: input.maxDimension } : {}),
            },
          );
          taskId = started.taskId;
        } catch (e) {
          if (e instanceof ProjectExportError) return { text: JSON.stringify({ error: e.message }), isError: true };
          throw e;
        }
      }

      const waitSeconds = typeof input.waitSeconds === 'number' ? input.waitSeconds : DEFAULT_EXPORT_WAIT_SECONDS;
      const task = await waitForExportTask(deps.exportManager, userId, taskId, waitSeconds);
      if (!task) {
        return { text: JSON.stringify({ error: `Export task "${taskId}" not found.` }), isError: true };
      }

      const payload = {
        ...describeExportTask(task, 'export_album_hdr', appUrls, 'taskId'),
        ...(started ? { itemCount: started.itemCount, estimatedSize: started.estimatedSize } : {}),
      };
      return { text: JSON.stringify(payload), structuredContent: payload };
    },
  });

  // 7. Presets: the built-in looks and the user's own, which the user and the assistant can edit
  tools.push({
    name: 'list_hdr_presets',
    title: 'List Ultra HDR Presets',
    description:
      'List the built-in Ultra HDR presets (fixed) and the user\'s own presets (editable) with their look values. A preset is a named look (stops, knee, curve, sat); gain map quality and size are set per image or project, not in presets.',
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false },
    category: 'read',
    handler: async (userId) => {
      const payload = {
        builtIn: builtInUltraHdrPresets(),
        custom: await presets.list(userId),
        customLimit: ULTRA_HDR_CUSTOM_PRESET_LIMIT,
      };
      return { text: JSON.stringify(payload), structuredContent: payload };
    },
  });

  tools.push({
    name: 'create_hdr_preset',
    title: 'Create Ultra HDR Preset',
    description:
      'Save a new Ultra HDR preset of the user\'s own: a name and a look. Look values left out start from base_preset (a built-in or custom preset id), or from soft_hdr. The new preset appears next to the built-in ones in the studio and project settings, and its id can be passed as `preset` to update_album_hdr_params and update_project_hdr_settings.',
    inputSchema: {
      name: z.string().min(1).max(ULTRA_HDR_PRESET_NAME_MAX).describe('Display name, e.g. "Neon night".'),
      base_preset: z.string().min(1).optional().describe('Preset id to start from for look values left out.'),
      stops: STOPS_FIELD.optional(),
      knee: KNEE_FIELD.optional(),
      curve: CURVE_FIELD.optional(),
      sat: SAT_FIELD.optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    category: 'mutate',
    requiresConfirmation: false,
    handler: async (userId, input) => {
      try {
        const customPresets = await presets.list(userId);
        const look = normalizeUltraHdrParams({ ...input, preset: input.base_preset }, { customPresets });
        const preset = await presets.create(userId, {
          name: input.name,
          stops: look.stops,
          knee: look.knee,
          curve: look.curve,
          sat: look.sat,
        });
        return { text: JSON.stringify({ preset }), structuredContent: { preset } };
      } catch (e) {
        return presetToolError(e);
      }
    },
  });

  tools.push({
    name: 'update_hdr_preset',
    title: 'Update Ultra HDR Preset',
    description:
      'Rename one of the user\'s own Ultra HDR presets and/or change its look; values left out stay as they are. Built-in presets cannot be changed (create a custom one from them instead). Images already set from this preset keep their values: apply it again with update_album_hdr_params to move them to the new look.',
    inputSchema: {
      preset_id: z.string().min(1).describe('Id of a custom preset (from list_hdr_presets).'),
      name: z.string().min(1).max(ULTRA_HDR_PRESET_NAME_MAX).optional(),
      stops: STOPS_FIELD.optional(),
      knee: KNEE_FIELD.optional(),
      curve: CURVE_FIELD.optional(),
      sat: SAT_FIELD.optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    category: 'mutate',
    requiresConfirmation: false,
    handler: async (userId, input) => {
      try {
        const { preset_id, ...changes } = input;
        const preset = await presets.update(userId, preset_id, changes);
        return { text: JSON.stringify({ preset }), structuredContent: { preset } };
      } catch (e) {
        return presetToolError(e);
      }
    },
  });

  tools.push({
    name: 'delete_hdr_preset',
    title: 'Delete Ultra HDR Preset',
    description:
      'Delete one of the user\'s own Ultra HDR presets. Images and project defaults set from it keep their values. Built-in presets cannot be deleted.',
    inputSchema: {
      preset_id: z.string().min(1).describe('Id of a custom preset (from list_hdr_presets).'),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    category: 'mutate',
    requiresConfirmation: true,
    handler: async (userId, input) => {
      try {
        const deleted = await presets.delete(userId, input.preset_id);
        const payload = { deleted: { id: deleted.id, name: deleted.name } };
        return { text: JSON.stringify(payload), structuredContent: payload };
      } catch (e) {
        return presetToolError(e);
      }
    },
  });

  return tools;
}
