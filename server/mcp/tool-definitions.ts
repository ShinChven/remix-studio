import { z } from 'zod';
import { WorkflowConflictError, WorkflowWipeError } from '../db/workflow-guard';
import crypto from 'crypto';
import { PrismaClient } from '@prisma/client';
import type { IRepository } from '../db/repository';
import type { UserRepository } from '../auth/user-repository';
import type { ProviderRepository } from '../db/provider-repository';
import type { S3Storage } from '../storage/s3-storage';
import type { QueueManager } from '../queue/queue-manager';
import type { ExportManager } from '../queue/export-manager';
import type { UltraHdrQueue } from '../queue/ultra-hdr-queue';
import { createUltraHdrTools } from './ultra-hdr-tools';
import { idsInToolInput, withAgentAccess } from './agent-access';
import { findBlockedAlbumIds, findBlockedProjectIds, findBlockedStorageKeys } from '../services/agent-access';
import { createProjectGroupTools } from './project-group-tools';
import { createProjectNoteTools } from './project-note-tools';
import {
  DEFAULT_EXPORT_WAIT_SECONDS,
  describeExportTask,
  MAX_EXPORT_WAIT_SECONDS,
  waitForExportTask,
} from './export-task-helpers';
import {
  createCampaignMediaTools,
  mediaSourceSchema,
  toImportSource,
  watermarkInputShape,
  watermarkOptionFromInput,
} from './campaign-media-tools';
import type { ProjectEventPublisher } from '../live/project-live-hub';
import type { LiveEventPublisher, LiveResourceChange } from '../live/user-live-hub';
import { checkStorageLimit } from '../utils/storage-check';
import { normalizePostTags, postTagsInput } from '../utils/post-tags';
import { isInStorageFolder } from '../utils/storage-ownership';
import {
  ProjectExportError,
  startProjectAlbumExport,
  startProjectBundleExport,
  type StartedProjectExport,
} from '../services/project-export';
import {
  AlbumRenameError,
  basenameFromKey,
  renameAlbumItems,
  trimPrefix,
} from '../services/album-rename';
import { createAppUrlBuilder, type AppUrlBuilder } from './app-urls';
import { AssistantRepository } from '../db/assistant-repository';
import {
  copyStagedFiles,
  createStagedUpload,
  describeStagedUpload,
  newMediaBaseKey,
  resolveReadyStagedUploads,
  StagedUploadError,
  type ReadyStagedUpload,
} from '../services/staged-uploads';
import {
  createCampaignMediaService,
  StorageLimitError,
  type ImportMediaInput,
} from '../services/campaign-media';
import { exportMaxDimensionSchema, type PostWatermarkConfig } from '../utils/watermark';
import type { CampaignPostBatchQueue } from '../services/campaign-post-batch';
import { composeDraftJobs } from '../services/draft-jobs';
import { createJobBatch, getJobBatchSnapshot } from '../services/job-batches';
import { findMediaVariants } from '../services/media-variants';
import {
  CIVITAI_DEFAULT_VIDEO_ENGINE,
  CIVITAI_SCHEDULERS,
  CIVITAI_VIDEO_ENGINES,
  civitaiModelItems,
  civitaiResourceLabel,
  isCivitaiEmbedding,
  isCivitaiVideo,
  normalizeCivitaiAir,
  sanitizeCivitaiConfig,
} from '../../src/lib/civitai';
import { RUNNER_LORA_LIMITS, clampLoraStrength, runnerLoraValue } from '../../src/lib/runnerLoras';
import { CivitaiClient } from '../civitai/civitai-client';
import { assertSafeProviderApiUrl } from '../utils/url-safety';
import {
  PROVIDER_MODELS_MAP,
  getProviderRecordModels,
  isDeploymentIdRequiredProvider,
  isManualModelActivationProvider,
  parseProviderModelSettings,
  resolveCustomModels,
  resolveSupportedAspectRatio,
  resolveSupportedOption,
} from '../../src/types';
import type { ProjectJobCounts, ProjectViewResult, ProjectWorkflowStep, PostViewResult } from '../../src/mcp-apps/shared/contracts';
import type { AlbumItem, CivitaiBinding, CivitaiGenerationConfig, CivitaiResource, CivitaiVideoEngine, CivitaiVideoSettings, CustomModelAlias, JobLora, ModelConfig, Project, Provider, ProviderModelSettings, ProviderType, RunnerLoraBinding, WorkflowItem } from '../../src/types';
import { VISUAL_PROJECT_TYPES } from '../../src/lib/project-media';

const MODEL_CATEGORY_VALUES = ['text', 'image', 'audio', 'video'] as const;
const PROVIDER_TYPE_VALUES = Object.keys(PROVIDER_MODELS_MAP) as [
  keyof typeof PROVIDER_MODELS_MAP,
  ...(keyof typeof PROVIDER_MODELS_MAP)[]
];
const WORKFLOW_ITEM_TYPES = [
  'text',
  'library',
  'text_from_library', 'text_library',
  'image', 'image_from_library', 'image_library',
  'audio', 'audio_from_library', 'audio_library',
  'video', 'video_from_library', 'video_library',
  // Civitai projects only
  'negative_text', 'negative_text_library',
  'checkpoint', 'lora',
  // Remix Runner models that take LoRAs
  'runner_lora',
] as const;
const CIVITAI_ONLY_ITEM_TYPES = new Set(['negative_text', 'negative_text_library', 'checkpoint', 'lora']);
const CIVITAI_SCHEDULER_VALUES = CIVITAI_SCHEDULERS.map((s) => s.value) as [string, ...string[]];
const CIVITAI_VIDEO_ENGINE_VALUES = CIVITAI_VIDEO_ENGINES.map((engine) => engine.value) as [CivitaiVideoEngine, ...CivitaiVideoEngine[]];
const CIVITAI_VIDEO_ENGINE_SUMMARY = CIVITAI_VIDEO_ENGINES.map((engine) => {
  const lengths = engine.durations ? `${engine.durations.join('/')}s` : engine.durationRange ? `${engine.durationRange.min}–${engine.durationRange.max}s` : 'fixed length';
  const parts = [
    engine.resolutions.join('/'),
    lengths,
    engine.loras ? `up to ${engine.loras} LoRAs` : 'no LoRAs',
    engine.negativePrompt ? 'negative prompt' : 'no negative prompt',
    engine.imageToVideo ? (engine.endFrame ? 'first image = start frame, second = end frame' : 'first image = start frame') : 'text only',
  ];
  return `"${engine.value}" (${engine.label}): ${parts.join(', ')}.`;
}).join(' ');
const CIVITAI_MODELS_SCHEMA = z.array(z.object({
  ref: z.string().min(1).describe('A Civitai model page link (https://civitai.com/models/<id>?modelVersionId=<v>) or AIR (urn:air:…). get_project returns the AIR here.'),
  strength: z.number().min(-5).max(5).optional().describe('LoRA strength (default 1). Ignored for checkpoints and embeddings.'),
})).max(20).optional().describe('For "checkpoint" and "lora" items (Civitai projects): the options this slot chooses between. Each job uses one, so several options multiply the combinations like a library does — e.g. two checkpoints, or one LoRA listed twice at different strengths.');
const RUNNER_LORAS_SCHEMA = z.array(z.object({
  key: z.string().regex(/^[0-9a-f]{64}$/).describe('The LoRA\'s key from the model\'s "loras" in list_available_models, or from get_project'),
  strength: z.number().min(RUNNER_LORA_LIMITS.strength.min).max(RUNNER_LORA_LIMITS.strength.max).optional().describe('Default: the strength its runner suggests'),
})).max(RUNNER_LORA_LIMITS.options).optional().describe('For "runner_lora" items (Remix Runner models with "loras"): the LoRAs this step chooses between. Each job uses one, so several multiply the combinations.');
const CIVITAI_SETTINGS_SCHEMA = z.object({
  sampler: z.enum(CIVITAI_SCHEDULER_VALUES).optional().describe('Sampler, e.g. "eulerA", "dpM2MKarras"'),
  steps: z.number().int().min(1).max(100).optional(),
  cfgScale: z.number().min(1).max(30).optional(),
  width: z.number().int().min(64).max(2048).optional().describe('Image width; snapped to a multiple of 8. With a source image, the output keeps the source shape at this area.'),
  height: z.number().int().min(64).max(2048).optional(),
  clipSkip: z.number().int().min(1).max(12).optional(),
  seed: z.number().int().min(0).max(4294967295).nullable().optional().describe('A fixed seed for every job; null or omitted rolls one per job. Video projects use at most 2147483647.'),
  denoise: z.number().min(0.05).max(1).optional().describe('Image-to-image strength: how far the result may move from the source image (default 0.7).'),
  allowMatureContent: z.boolean().optional().describe('Let Civitai return mature results instead of blocking them.'),
  mediaType: z.enum(['image', 'video']).optional().describe('What the project makes (default "image"). Fixed once the project has jobs or results. A video project needs no checkpoint item: its engine brings the model.'),
  video: z.object({
    engine: z.enum(CIVITAI_VIDEO_ENGINE_VALUES).optional().describe(`Video engine (default "${CIVITAI_DEFAULT_VIDEO_ENGINE}"). ${CIVITAI_VIDEO_ENGINE_SUMMARY}`),
    resolution: z.string().optional().describe('One of the engine\'s resolutions, e.g. "480p", "720p".'),
    aspectRatio: z.string().optional().describe('Text-to-video shape, e.g. "16:9", "1:1", "9:16". Image-to-video takes the shape closest to the start frame.'),
    duration: z.number().int().optional().describe('Seconds: one of the engine\'s lengths, or within its range.'),
    cfgScale: z.number().optional(),
    steps: z.number().int().optional().describe('Wan 2.2 5B and Hunyuan only.'),
    shift: z.number().optional().describe('Wan 2.2 and 2.2 5B only (1–20, default 8).'),
    interpolator: z.enum(['none', 'film', 'rife']).optional().describe('Wan 2.2 5B only: frame interpolation.'),
    promptExpansion: z.boolean().optional().describe('Wan 2.7 and 3.0: let the engine rewrite the prompt.'),
    usePrime: z.boolean().optional().describe('Wan 3.0: faster, pricier tier.'),
  }).optional().describe('Video projects: the engine and its settings; omitted fields keep their value (or the engine default).'),
}).optional().describe('Civitai projects: settings shared by every job — an image project\'s sampling, a video project\'s engine. The checkpoint, LoRAs, prompt, negative prompt and source images are workflow items.');

type CivitaiSettingsInput = {
  sampler?: string;
  steps?: number;
  cfgScale?: number;
  width?: number;
  height?: number;
  clipSkip?: number;
  seed?: number | null;
  denoise?: number;
  allowMatureContent?: boolean;
  mediaType?: 'image' | 'video';
  video?: CivitaiVideoSettings;
};

function civitaiConfigToSettings(config: CivitaiGenerationConfig | undefined): CivitaiSettingsInput {
  const { scheduler, seed, model, resources, negativePrompt, ...rest } = config || {};
  return { ...rest, ...(scheduler ? { sampler: scheduler } : {}), seed: seed ?? null };
}

function civitaiSettingsToConfig(settings: CivitaiSettingsInput): Record<string, unknown> {
  const { sampler, seed, ...rest } = settings;
  return { ...rest, ...(sampler !== undefined ? { scheduler: sampler } : {}), ...(seed !== undefined ? { seed: seed ?? undefined } : {}) };
}
const SOCIAL_ACCOUNT_STATUS_VALUES = ['active', 'disconnected', 'expired'] as const;
const CAMPAIGN_STATUS_VALUES = ['active', 'completed', 'archived'] as const;
const MCP_POST_STATUS_VALUES = ['draft', 'scheduled'] as const;
// Posts also reach 'completed'/'failed' through the publishing engine, so reads
// can filter on states the write tools are not allowed to set.
const POST_STATUS_FILTER_VALUES = ['draft', 'scheduled', 'completed', 'failed'] as const;
const POST_MEDIA_TYPE_VALUES = ['image', 'video', 'gif'] as const;
const SAFE_SOCIAL_ACCOUNT_SELECT = {
  id: true,
  platform: true,
  accountId: true,
  profileName: true,
  avatarUrl: true,
  scopes: true,
  expiresAt: true,
  status: true,
  rateLimitResetAt: true,
  createdAt: true,
  updatedAt: true,
};

/**
 * Shared tool registry for Remix Studio.
 *
 * Both `server/mcp/mcp-server.ts` (for external MCP clients over HTTP) and
 * `server/assistant/` (for the in-app assistant, invoked in-process) register
 * tools from this single source. Handlers are transport-agnostic and take a
 * resolved `userId` plus already-validated input.
 */

export interface ToolResult {
  /** Primary text payload fed back to the model. */
  text: string;
  /** Optional structured payload for clients that can render it. */
  structuredContent?: unknown;
  /** Optional multimodal images returned for visual reasoning (in-memory only, never persisted to DB). */
  images?: Array<{ mimeType: string; base64: string; dataUri: string }>;
  /** When true, signals the caller the tool failed. */
  isError?: boolean;
}

export type ToolCategory = 'read' | 'mutate' | 'destructive';

export interface AssistantToolDefinition<Shape extends z.ZodRawShape = z.ZodRawShape> {
  name: string;
  title: string;
  description: string;
  /**
   * Zod shape (record of field schemas) — compatible with MCP SDK's
   * `registerTool({ inputSchema })` and can be wrapped with `z.object(shape)`
   * for in-process validation by the assistant runner.
   */
  inputSchema: Shape;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  category: ToolCategory;
  /** Optional explicit override. When omitted, non-read tools are gated for
   *  confirmation by the assistant runner and external MCP transport. */
  requiresConfirmation?: boolean;
  /** Only offered to external MCP clients. The in-app assistant cannot send
   *  file bytes, so tools built around uploading them are left out there. */
  mcpOnly?: boolean;
  handler: (userId: string, input: any, context?: ToolExecutionContext) => Promise<ToolResult>;
}

export interface ToolExecutionContext {
  /** Set when invoked inside an in-app assistant conversation. */
  conversationId?: string;
}

export interface ToolDependencies {
  repository: IRepository;
  userRepository: UserRepository;
  prisma: PrismaClient;
  providerRepository: ProviderRepository;
  /** Caller surface used to stamp note authorship server-side ('assistant' or 'mcp'). */
  actorSource?: 'assistant' | 'mcp';
  /** Media bucket, used to mint presigned download URLs for owned storage keys. */
  storage: S3Storage;
  /** Archive bucket: storage-quota checks, and where finished exports land. */
  exportStorage: S3Storage;
  /** Generation queue, used to enqueue jobs the tools move to 'pending'. */
  queueManager: QueueManager;
  /** Queue that builds export archives in the background. */
  exportManager: ExportManager;
  /** Global FIFO Ultra HDR gain-map queue. */
  ultraHdrQueue?: UltraHdrQueue;
  /** Batch post creation queue, shared with the campaign pages. */
  campaignPostBatches?: CampaignPostBatchQueue;
  /** Optional live-update hub so open project views refresh after job changes. */
  projectEvents?: ProjectEventPublisher;
  /** Optional per-user change feed so open library, campaign and post pages refresh. */
  liveEvents?: LiveEventPublisher;
  /**
   * Public origin used to build browser links (library/project/campaign URLs)
   * returned by tools. Only consulted when `APP_URL` is not configured.
   */
  appBaseUrl?: string;
}

const MAX_CONTENT_PREVIEW_CHARS = 4096;
// A page of posts carries many bodies at once, so previews stay short — callers
// fetch the full copy with get_post_text once they know which post they want.
const MAX_POST_PREVIEW_CHARS = 280;
const MAX_DRAFT_JOBS_PER_CALL = 10000;
/** Same rough per-job reservation the REST job routes use for quota checks. */
const JOB_STORAGE_ESTIMATE_BYTES = 25 * 1024 * 1024;
/** Fallback quota for users created before a limit was stored on the record. */
const DEFAULT_STORAGE_LIMIT_BYTES = 5 * 1024 * 1024 * 1024;
const MAX_SIGNED_KEYS_PER_CALL = 50;
const MAX_UPLOADS_PER_CALL = 50;
const MAX_UPLOAD_POSTS_PER_CALL = 20;
const DEFAULT_SIGNED_URL_TTL_SECONDS = 3600;
const MAX_SIGNED_URL_TTL_SECONDS = 86400;

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function paginationHints(page: number, pages: number) {
  const hasMore = page < pages;
  return { hasMore, nextPage: hasMore ? page + 1 : null };
}

function paginateItems<T>(items: T[], page: number, limit: number) {
  const total = items.length;
  const pages = Math.max(1, Math.ceil(total / limit));
  const start = (page - 1) * limit;
  return {
    items: items.slice(start, start + limit),
    total,
    page,
    pages,
    ...paginationHints(page, pages),
  };
}

function normalizeSearchToken(value: string): string {
  return value.toLowerCase().replace(/[-_./:]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function matchesSearchQuery(fields: Array<string | undefined>, query?: string) {
  if (!query) return true;
  const rawTokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (rawTokens.length === 0) return true;
  const combinedRaw = fields.filter(Boolean).join(' ').toLowerCase();
  const combinedNorm = normalizeSearchToken(combinedRaw);
  const combinedCompact = combinedRaw.replace(/[-_./:\s]+/g, '');
  return rawTokens.every((token) => {
    const normToken = normalizeSearchToken(token);
    const compactToken = token.replace(/[-_./:\s]+/g, '');
    return (
      combinedRaw.includes(token) ||
      (normToken.length > 0 && combinedNorm.includes(normToken)) ||
      (compactToken.length > 0 && combinedCompact.includes(compactToken))
    );
  });
}

function scoreModelMatch(
  model: { modelName: string; modelId: string; modelConfigId: string; providerName: string; providerType: string; category: string },
  query?: string,
): number {
  if (!query) return 0;
  const q = query.trim().toLowerCase();
  const qNorm = normalizeSearchToken(q);
  const name = model.modelName.toLowerCase();
  const id = model.modelId.toLowerCase();
  const cfgId = model.modelConfigId.toLowerCase();
  if (id === q || cfgId === q || name === q) return 100;
  if (normalizeSearchToken(name) === qNorm || normalizeSearchToken(id) === qNorm) return 90;
  if (name.startsWith(q) || id.startsWith(q)) return 75;
  if (name.includes(q) || id.includes(q) || cfgId.includes(q)) return 55;
  if (normalizeSearchToken(name).includes(qNorm) || normalizeSearchToken(id).includes(qNorm)) return 45;
  return 20;
}

function truncateContent(content: string, maxLen: number = MAX_CONTENT_PREVIEW_CHARS): {
  text: string;
  truncated: boolean;
  originalLength: number;
} {
  if (content.length <= maxLen) {
    return { text: content, truncated: false, originalLength: content.length };
  }
  return {
    text: content.slice(0, maxLen),
    truncated: true,
    originalLength: content.length,
  };
}

function parseScheduledAt(value: string | undefined, fieldName = 'scheduledAt'): Date | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;

  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`${fieldName} must be a valid ISO date string`);
  }
  if (date.getTime() < Date.now()) {
    throw new Error(`${fieldName} must not be in the past`);
  }
  return date;
}

async function resolveOwnedSocialAccountIds(
  prisma: PrismaClient,
  userId: string,
  socialAccountIds: string[] | undefined,
) {
  if (socialAccountIds === undefined) return undefined;

  const uniqueIds = [...new Set(socialAccountIds)];
  if (uniqueIds.length === 0) return [];

  const owned = await prisma.socialAccount.findMany({
    where: { userId, id: { in: uniqueIds } },
    select: { id: true },
  });
  if (owned.length !== uniqueIds.length) {
    throw new Error('One or more social accounts were not found');
  }
  return uniqueIds;
}

async function assertCampaignHasActiveSocialAccount(prisma: PrismaClient, campaignId: string) {
  const campaign = await prisma.campaign.findUnique({
    where: { id: campaignId },
    select: {
      id: true,
      socialAccounts: {
        where: { status: 'active' },
        select: { id: true },
        take: 1,
      },
    },
  });
  if (!campaign || campaign.socialAccounts.length === 0) {
    throw new Error('Cannot schedule post: Campaign has no active linked social accounts.');
  }
}

async function assertPostMediaReady(prisma: PrismaClient, postId: string) {
  const notReady = await prisma.postMedia.count({
    where: {
      postId,
      status: { not: 'ready' },
    },
  });
  if (notReady > 0) {
    throw new Error('Cannot schedule post: Some media is still processing or failed.');
  }
}

export function isInternalStorageValue(value: string) {
  return !/^https?:\/\//i.test(value) && !value.startsWith('data:') && !value.startsWith('/');
}

async function assertPostMediaSourceAllowed(
  prisma: PrismaClient,
  userId: string,
  campaignId: string,
  sourceUrl: string,
) {
  const source = sourceUrl.trim();
  if (!source || !isInternalStorageValue(source)) {
    throw new Error('sourceUrl must be an internal storage key owned by the authenticated user');
  }

  if (isInStorageFolder(`campaigns/${campaignId}`, source)) return source;
  if ((await findBlockedStorageKeys(prisma, userId, [source])).size > 0) {
    throw new Error('sourceUrl is a file the user has hidden from AI agents');
  }

  const [libraryMatch, albumMatch, postMediaMatch] = await Promise.all([
    prisma.libraryItem.findFirst({
      where: {
        library: {
          userId,
          type: { in: ['image', 'video'] },
        },
        OR: [
          { content: source },
          { thumbnailUrl: source },
          { optimizedUrl: source },
        ],
      },
      select: { id: true },
    }),
    prisma.albumItem.findFirst({
      where: {
        userId,
        project: {
          userId,
          type: { in: [...VISUAL_PROJECT_TYPES] },
        },
        OR: [
          { imageUrl: source },
          { thumbnailUrl: source },
          { optimizedUrl: source },
        ],
      },
      select: { id: true },
    }),
    prisma.postMedia.findFirst({
      where: {
        sourceUrl: source,
        post: { userId },
      },
      select: { id: true },
    }),
  ]);

  if (!libraryMatch && !albumMatch && !postMediaMatch) {
    throw new Error('sourceUrl does not reference media owned by the authenticated user');
  }
  return source;
}

/**
 * Batch ownership check for raw storage keys. A key passes only when it is
 * stored in the account and still referenced by a record the authenticated user
 * owns — library items, album items, job outputs, project workflow items, or
 * campaign post media — and none of those is hidden from AI agents. Files the
 * workflow of `workflowProjectId` already holds pass regardless, so its steps
 * can be saved again.
 * Returns the subset of `keys` that passed, so callers can report the rest as
 * denied.
 */
async function resolveOwnedStorageKeys(
  prisma: PrismaClient,
  repository: IRepository,
  userId: string,
  keys: string[],
  workflowProjectId?: string,
): Promise<Set<string>> {
  const named = [...new Set(keys.map((key) => key.trim()).filter((key) => key && isInternalStorageValue(key)))];
  const foreign = new Set(await repository.foreignFiles(userId, named));
  const candidates = named.filter((key) => !foreign.has(key));
  if (candidates.length === 0) return new Set();

  const inList = { in: candidates };
  const [blocked, libraryItems, albumItems, jobs, workflowItems, postMedia] = await Promise.all([
    findBlockedStorageKeys(prisma, userId, candidates),
    prisma.libraryItem.findMany({
      where: {
        library: { userId },
        OR: [{ content: inList }, { thumbnailUrl: inList }, { optimizedUrl: inList }],
      },
      select: { content: true, thumbnailUrl: true, optimizedUrl: true },
    }),
    prisma.albumItem.findMany({
      where: {
        userId,
        OR: [{ imageUrl: inList }, { thumbnailUrl: inList }, { optimizedUrl: inList }],
      },
      select: { imageUrl: true, thumbnailUrl: true, optimizedUrl: true },
    }),
    prisma.job.findMany({
      where: {
        userId,
        OR: [{ imageUrl: inList }, { thumbnailUrl: inList }, { optimizedUrl: inList }],
      },
      select: { imageUrl: true, thumbnailUrl: true, optimizedUrl: true },
    }),
    prisma.workflowItem.findMany({
      where: {
        project: { userId, agentBlocked: false },
        OR: [{ value: inList }, { thumbnailUrl: inList }, { optimizedUrl: inList }],
      },
      select: { projectId: true, type: true, value: true, thumbnailUrl: true, optimizedUrl: true },
    }),
    prisma.postMedia.findMany({
      where: {
        post: { userId },
        OR: [{ sourceUrl: inList }, { processedUrl: inList }, { thumbnailUrl: inList }],
      },
      select: { sourceUrl: true, processedUrl: true, thumbnailUrl: true },
    }),
  ]);

  // A row can match on one column while its other columns hold keys the caller
  // never asked for, so every value is re-checked against the requested set.
  const requested = new Set(candidates);
  const owned = new Set<string>();
  const allow = (value?: string | null, evenBlocked = false) => {
    if (value && requested.has(value) && (evenBlocked || !blocked.has(value))) owned.add(value);
  };
  for (const item of libraryItems) {
    allow(item.content);
    allow(item.thumbnailUrl);
    allow(item.optimizedUrl);
  }
  for (const item of albumItems) {
    allow(item.imageUrl);
    allow(item.thumbnailUrl);
    allow(item.optimizedUrl);
  }
  for (const job of jobs) {
    allow(job.imageUrl);
    allow(job.thumbnailUrl);
    allow(job.optimizedUrl);
  }
  for (const item of workflowItems) {
    // A text item's value is prompt text, not a file, even if it happens to
    // match a key.
    const alreadyInUse = item.projectId === workflowProjectId;
    if (item.type === 'image' || item.type === 'video' || item.type === 'audio') allow(item.value, alreadyInUse);
    allow(item.thumbnailUrl, alreadyInUse);
    allow(item.optimizedUrl, alreadyInUse);
  }
  for (const media of postMedia) {
    allow(media.sourceUrl);
    allow(media.processedUrl);
    allow(media.thumbnailUrl);
  }
  return owned;
}

function basenameForKey(key: string): string {
  const name = key.split('/').pop() || 'download';
  return name.replace(/["\\]/g, '');
}

/** Look a catalog model up by its config id, across every provider type. */
function findCatalogModel(modelConfigId: string): ModelConfig | undefined {
  for (const models of Object.values(PROVIDER_MODELS_MAP)) {
    const match = models.find((m) => m.id === modelConfigId);
    if (match) return match;
  }
  return undefined;
}

/** Look a model up on the provider that will run it, whose list may be its own (Remix Runner), then in the catalog. */
function findProviderModel(provider: Provider | null, modelConfigId: string): ModelConfig | undefined {
  return (provider ? getProviderRecordModels(provider) : []).find((m) => m.id === modelConfigId) ?? findCatalogModel(modelConfigId);
}

/**
 * The first generation setting the model does not offer, phrased for the
 * caller. The option enums differ per model — pixel sizes on OpenAI's GPT
 * Image entries, ratios on RunningHub's — so a value carried over from another
 * model is a job the provider rejects at submit time.
 */
function unsupportedOptionError(
  model: ModelConfig | undefined,
  settings: { aspectRatio?: string; quality?: string; resolution?: string },
): string | undefined {
  if (!model) return undefined;
  const checks: [string, string | undefined, string[] | undefined][] = [
    ['aspectRatio', settings.aspectRatio, model.options.aspectRatios],
    ['quality', settings.quality, model.options.qualities],
    ['resolution', settings.resolution, model.options.resolutions],
  ];
  for (const [field, value, allowed] of checks) {
    if (!value || !allowed || allowed.length === 0 || allowed.includes(value)) continue;
    return `${field} "${value}" is not offered by model "${model.name}". Supported values: ${allowed.join(', ')}.`;
  }
  return undefined;
}

function toToolWorkflowItem(item: {
  id?: string;
  type: string;
  value?: string;
  selectedTags?: string[];
  disabled?: boolean;
  thumbnailUrl?: string;
  optimizedUrl?: string;
  civitai?: CivitaiBinding;
  runnerLora?: RunnerLoraBinding;
}) {
  if (item.type === 'lora') {
    return { id: item.id, itemType: 'runner_lora', loras: item.runnerLora?.options ?? [], disabled: item.disabled ?? false };
  }
  if (item.type === 'model') {
    const slot = item.civitai?.slot === 'checkpoint' ? 'checkpoint' : 'lora';
    return {
      id: item.id,
      itemType: slot,
      models: (item.civitai?.options || []).map((option) => ({
        ref: option.air,
        name: civitaiResourceLabel(option),
        ...(option.type ? { type: option.type } : {}),
        ...(slot === 'lora' && !isCivitaiEmbedding(option) ? { strength: option.strength ?? 1 } : {}),
        ...(option.trainedWords?.length ? { triggerWords: option.trainedWords } : {}),
      })),
      disabled: item.disabled ?? false,
    };
  }
  const isLibrary = item.type === 'library';
  const negative = item.civitai?.slot === 'negative';
  return {
    id: item.id,
    itemType: isLibrary ? (negative ? 'negative_text_library' : 'library') : (negative ? 'negative_text' : item.type),
    value: isLibrary ? undefined : item.value ?? '',
    libraryId: isLibrary ? item.value ?? '' : undefined,
    selectedTags: item.selectedTags,
    disabled: item.disabled ?? false,
    thumbnailUrl: item.thumbnailUrl,
    optimizedUrl: item.optimizedUrl,
  };
}

/**
 * One album item as get_album_items and get_album_item report it. The prompt
 * fields come from the caller: the paged listing truncates them, the
 * single-item read returns them in full.
 */
function toToolAlbumItem<Text extends object>(item: AlbumItem, text: Text) {
  return {
    id: item.id,
    jobId: item.jobId ?? null,
    filename: item.imageUrl ? (basenameFromKey(item.imageUrl) || null) : null,
    ...text,
    tags: item.tags ?? [],
    // The library items its job was drafted from: get_library_item reads each.
    ...(item.sourceItems ? { sourceItems: item.sourceItems } : {}),
    storageKey: item.imageUrl || null,
    thumbnailKey: item.thumbnailUrl ?? null,
    optimizedKey: item.optimizedUrl ?? null,
    format: item.format ?? null,
    aspectRatio: item.aspectRatio ?? null,
    ...(item.duration != null ? { duration: item.duration } : {}),
    ...(item.resolution ? { resolution: item.resolution } : {}),
    size: item.size ?? null,
    sizeFormatted: item.size ? formatSize(item.size) : null,
    ...(item.hdr ? { hdrStatus: item.hdr.status } : {}),
    // The runner that made it, with the seed and LoRAs it used.
    ...(item.runner ? { runner: item.runner } : {}),
    // What a Civitai result was generated with: checkpoint or video engine, LoRAs, negative prompt, seed and settings.
    ...(item.civitaiParams ? { civitaiParams: item.civitaiParams } : {}),
    createdAt: item.createdAt,
  };
}

export function createAssistantToolDefinitions(deps: ToolDependencies): AssistantToolDefinition[] {
  const { repository, userRepository, prisma, providerRepository, storage, exportStorage, exportManager, queueManager, projectEvents, liveEvents } = deps;
  const exportDeps = { repository, userRepository, storage, exportStorage, exportManager };
  const stagedUploadDeps = { prisma, storage, exportStorage, repository, userRepository };
  const campaignMedia = createCampaignMediaService(stagedUploadDeps);
  const appUrls = createAppUrlBuilder(deps.appBaseUrl);
  const assistantRepository = new AssistantRepository(prisma);

  const tools: AssistantToolDefinition[] = [];

  /** Tell the user's open pages that a library, campaign or post changed. */
  function publishChange(userId: string, change: LiveResourceChange) {
    liveEvents?.publishChange(userId, change);
  }

  /** Draft / queue / done / album tallies for one project, shared by the job tools. */
  async function readProjectCounts(userId: string, projectId: string): Promise<ProjectJobCounts> {
    const [statusCounts, albumItems] = await Promise.all([
      repository.countProjectJobsByStatus(userId, projectId),
      findBlockedAlbumIds(prisma, userId, [projectId]).then(async (blocked) =>
        blocked.size > 0 ? undefined : (await repository.getProjectAlbum(userId, projectId, { limit: 1 })).total),
    ]);

    return {
      drafts: statusCounts.draft,
      pending: statusCounts.pending,
      processing: statusCounts.processing,
      queued: statusCounts.pending + statusCounts.processing,
      completed: statusCounts.completed,
      failed: statusCounts.failed,
      totalJobs:
        statusCounts.draft + statusCounts.pending + statusCounts.processing
        + statusCounts.completed + statusCounts.failed,
      ...(albumItems === undefined ? {} : { albumItems }),
    };
  }

  /**
   * A project's saved workflow as the project tools report it, each library
   * step with its library's name, type and size, plus the version
   * update_project checks a replacement against.
   */
  async function readProjectWorkflowSteps(userId: string, projectId: string) {
    const { items, workflowHash } = await repository.getProjectWorkflowState(userId, projectId);
    const steps: ProjectWorkflowStep[] = items.map(toToolWorkflowItem);
    const libraryIds = [...new Set(steps.map((step) => step.libraryId).filter((id): id is string => Boolean(id)))];
    const libraries = new Map(await Promise.all(
      libraryIds.map(async (id) => [id, await repository.getLibrarySummary(userId, id, true)] as const),
    ));
    for (const step of steps) {
      if (!step.libraryId) continue;
      const library = libraries.get(step.libraryId);
      if (library?.agentBlocked) {
        // The step stays visible so the workflow can be edited around it; what the library holds does not.
        step.libraryBlocked = true;
        continue;
      }
      step.libraryName = library?.name ?? null;
      step.libraryType = library?.type ?? null;
      step.libraryItemCount = library?.itemCount ?? null;
    }
    return { steps, workflowHash };
  }

  /** The fields every project result starts with. */
  function projectViewFields(project: Project): Omit<ProjectViewResult, 'action'> {
    return {
      projectId: project.id,
      url: appUrls.project(project.id),
      name: project.name,
      description: project.description ?? null,
      groupId: project.groupId ?? null,
      groupName: project.group?.name ?? null,
      type: project.type ?? null,
      status: project.status ?? null,
      modelConfigId: project.modelConfigId ?? null,
      aspectRatio: project.aspectRatio ?? null,
      quality: project.quality ?? null,
      format: project.format ?? null,
      resolution: project.resolution ?? null,
      duration: project.duration ?? null,
      ...(project.albumAgentBlocked ? { albumBlocked: true } : {}),
    };
  }

  /**
   * Reserve quota for jobs that are about to occupy storage, using the same
   * per-job estimate as the REST routes so both paths refuse at the same point.
   */
  async function assertStorageHeadroom(userId: string, jobCount: number): Promise<ToolResult | null> {
    if (jobCount <= 0) return null;

    const { allowed, currentUsage, limit } = await checkStorageLimit(
      userId,
      jobCount * JOB_STORAGE_ESTIMATE_BYTES,
      userRepository,
      storage,
      exportStorage,
      repository,
    );
    if (allowed) return null;

    return {
      text: JSON.stringify({
        error: 'Storage limit exceeded.',
        remainingBytes: Math.max(0, limit - currentUsage),
        requiredBytes: jobCount * JOB_STORAGE_ESTIMATE_BYTES,
        message: `Storage limit exceeded. Remaining: ${formatSize(Math.max(0, limit - currentUsage))}. Required for ${jobCount} job${jobCount === 1 ? '' : 's'}: ~${formatSize(jobCount * JOB_STORAGE_ESTIMATE_BYTES)}.`,
      }),
      isError: true,
    };
  }

  function errorResult(message: string, extra?: Record<string, unknown>): ToolResult {
    return { text: JSON.stringify({ error: message, ...extra }), isError: true };
  }

  /** A StagedUploadError becomes a tool error the model can act on; anything else propagates. */
  function stagedUploadErrorResult(error: unknown): ToolResult {
    if (error instanceof StagedUploadError || error instanceof StorageLimitError) return errorResult(error.message);
    throw error;
  }

  /** Refuse a write that would push the user past their storage limit. */
  async function assertBytesHeadroom(userId: string, bytes: number): Promise<ToolResult | null> {
    if (bytes <= 0) return null;
    const { allowed, currentUsage, limit } = await checkStorageLimit(
      userId,
      bytes,
      userRepository,
      storage,
      exportStorage,
      repository,
    );
    if (allowed) return null;
    return errorResult(
      `Storage limit exceeded. Remaining: ${formatSize(Math.max(0, limit - currentUsage))}. Required: ~${formatSize(bytes)}.`,
    );
  }

  type WorkflowMediaInput = {
    itemType: string;
    value?: string;
    uploadId?: string;
    thumbnailUrl?: string;
    optimizedUrl?: string;
  };
  type WorkflowMediaFiles = { value: string; thumbnailUrl?: string; optimizedUrl?: string };

  /**
   * Check the files a workflow write pins to image, video and audio items, then
   * copy any staged uploads into the project's folder. Items naming storage
   * keys must name files the user already owns, and get the keys of their
   * thumbnail and optimized copy. Everything is validated before the first
   * copy, so a rejected call leaves storage untouched.
   */
  /**
   * Civitai projects: turn the "models" of checkpoint and LoRA items into
   * resources, looked up on Civitai with the project's account. An AIR the
   * project already holds keeps what was looked up before, so carrying items
   * forward through update_project does not look every model up again.
   */
  async function resolveCivitaiItems(
    userId: string,
    projectType: string | undefined,
    providerId: string | undefined,
    items: Array<{ itemType: string; models?: Array<{ ref: string; strength?: number }> }>,
    existing: WorkflowItem[],
  ): Promise<{ options: Map<number, CivitaiResource[]> } | { error: ToolResult }> {
    const options = new Map<number, CivitaiResource[]>();
    const civitaiItems = items.map((item, index) => ({ item, index })).filter(({ item }) => CIVITAI_ONLY_ITEM_TYPES.has(item.itemType));
    if (civitaiItems.length === 0) return { options };
    if (projectType !== 'civitai') {
      return { error: errorResult(`workflowItems[${civitaiItems[0].index}] has itemType "${civitaiItems[0].item.itemType}", which only Civitai projects take.`) };
    }
    if (items.filter((item) => item.itemType === 'checkpoint').length > 1) {
      return { error: errorResult('A Civitai project has one "checkpoint" item. List several checkpoints in its "models" to vary them.') };
    }
    const modelItems = civitaiItems.filter(({ item }) => item.itemType === 'checkpoint' || item.itemType === 'lora');
    if (modelItems.length === 0) return { options };
    for (const { item, index } of modelItems) {
      if (!item.models?.length) return { error: errorResult(`workflowItems[${index}] ("${item.itemType}") needs at least one entry in "models".`) };
    }

    if (!providerId) return { error: errorResult('Checkpoint and LoRA items are looked up with the project\'s Civitai account. Set providerId to a Civitai provider (list_available_models → civitaiAccounts).') };
    const provider = await providerRepository.getProvider(userId, providerId);
    if (!provider || provider.type !== 'Civitai') return { error: errorResult(`providerId "${providerId}" is not a Civitai provider.`) };
    const apiKey = await providerRepository.getDecryptedApiKey(userId, provider.id);
    if (!apiKey) return { error: errorResult('The Civitai provider has no API key.') };
    const client = new CivitaiClient(apiKey, assertSafeProviderApiUrl('Civitai', provider.apiUrl));

    const known = new Map<string, CivitaiResource>();
    for (const item of existing) for (const option of item.civitai?.options || []) known.set(option.air, option);

    for (const { item, index } of modelItems) {
      const slot = item.itemType as 'checkpoint' | 'lora';
      const resolved: CivitaiResource[] = [];
      for (const model of item.models!) {
        const air = normalizeCivitaiAir(model.ref);
        let resource = air ? known.get(air) : undefined;
        if (!resource) {
          try {
            resource = await client.resolveResource(model.ref);
          } catch (e: any) {
            return { error: errorResult(`workflowItems[${index}]: could not look up "${model.ref}" on Civitai: ${e?.message || e}`) };
          }
          known.set(resource.air, resource);
        }
        const isCheckpoint = !resource.type || resource.type === 'Checkpoint';
        if (slot === 'checkpoint' && !isCheckpoint) return { error: errorResult(`workflowItems[${index}]: "${model.ref}" is a ${resource.type}, not a checkpoint. Put it in a "lora" item.`) };
        if (slot === 'lora' && resource.type === 'Checkpoint') return { error: errorResult(`workflowItems[${index}]: "${model.ref}" is a checkpoint. Put it in the "checkpoint" item.`) };
        const { strength: _ignored, ...base } = resource;
        resolved.push(slot === 'lora' && !isCivitaiEmbedding(base) ? { ...base, strength: model.strength ?? 1 } : base);
      }
      options.set(index, resolved);
    }
    return { options };
  }

  /** The stored form of a workflow item type that only Civitai projects take. */
  function civitaiWorkflowItem(itemType: string, libraryId: string | undefined, value: string | undefined, options: CivitaiResource[] | undefined) {
    switch (itemType) {
      case 'negative_text':
        return { type: 'text' as const, value: value || '', civitai: { slot: 'negative' as const } };
      case 'negative_text_library':
        return { type: 'library' as const, value: libraryId || '', civitai: { slot: 'negative' as const } };
      case 'checkpoint':
      case 'lora':
        return { type: 'model' as const, value: '', civitai: { slot: itemType, options: options || [] } };
      default:
        return null;
    }
  }

  /**
   * The stored form of "runner_lora" items. A LoRA has to be on a runner for
   * this model, or in the project already, so an update can carry it forward
   * while its runner has it no more.
   */
  function resolveRunnerLoras(
    items: Array<{ itemType: string; loras?: Array<{ key: string; strength?: number }> }>,
    model: ModelConfig | undefined,
    existing: WorkflowItem[],
  ): { options: Map<number, JobLora[]> } | { error: ToolResult } {
    const options = new Map<number, JobLora[]>();
    const known = new Map<string, JobLora>(existing.flatMap((item) => (item.runnerLora?.options ?? []).map((lora) => [lora.key, lora] as const)));
    for (const lora of model?.loras?.items ?? []) known.set(lora.key, lora);
    for (const [index, item] of items.entries()) {
      if (item.itemType !== 'runner_lora') {
        if (item.loras?.length) return { error: errorResult(`workflowItems[${index}] has "loras", which only "runner_lora" items take.`) };
        continue;
      }
      if (!item.loras) return { error: errorResult(`workflowItems[${index}] ("runner_lora") needs "loras".`) };
      // A step the user has not filled in yet comes back from get_project empty, and may stay so.
      if (item.loras.length > 0 && !model?.loras && known.size === 0) {
        return { error: errorResult(`workflowItems[${index}] is a "runner_lora" item, but ${model ? `model "${model.name}"` : 'the project\'s model'} does not take LoRAs. Pick a Remix Runner model whose list_available_models entry has "loras".`) };
      }
      const picked: JobLora[] = [];
      for (const { key, strength } of item.loras) {
        const lora = known.get(key);
        if (!lora) return { error: errorResult(`workflowItems[${index}]: no runner has the LoRA "${key}" for this model. Take a key from the model's "loras" in list_available_models.`) };
        picked.push({ key, name: lora.name, strength: clampLoraStrength(strength ?? lora.strength) });
      }
      options.set(index, picked);
    }
    return { options };
  }

  function runnerLoraItem(options: JobLora[]) {
    return { type: 'lora' as const, value: runnerLoraValue(options), runnerLora: { options } };
  }

  /** Checked before uploads are copied in, so a bad group ID leaves no copied files behind. */
  async function projectGroupExists(userId: string, groupId: string): Promise<boolean> {
    const group = await prisma.projectGroup.findFirst({ where: { id: groupId, userId }, select: { id: true } });
    return group !== null;
  }

  async function resolveWorkflowMedia(
    userId: string,
    projectId: string,
    items: WorkflowMediaInput[],
  ): Promise<{ files: Map<number, WorkflowMediaFiles> } | { error: ToolResult }> {
    const isMediaSlot = (itemType: string) => itemType === 'image' || itemType === 'video' || itemType === 'audio';
    const uploadIndexes: number[] = [];
    const keyFields: { index: number; field: 'value' | 'thumbnailUrl' | 'optimizedUrl'; key: string }[] = [];

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.uploadId) {
        if (!isMediaSlot(item.itemType)) {
          return { error: errorResult(`workflowItems[${i}] has an uploadId, but only "image", "video" and "audio" items take one.`) };
        }
        if (item.value || item.thumbnailUrl || item.optimizedUrl) {
          return { error: errorResult(`workflowItems[${i}] has both an uploadId and file keys. Pass only the uploadId; the server fills in value, thumbnailUrl and optimizedUrl.`) };
        }
        uploadIndexes.push(i);
        continue;
      }
      if (!isMediaSlot(item.itemType)) continue;
      for (const field of ['value', 'thumbnailUrl', 'optimizedUrl'] as const) {
        const key = item[field]?.trim();
        if (key && isInternalStorageValue(key)) keyFields.push({ index: i, field, key });
      }
    }

    if (keyFields.length > 0) {
      const owned = await resolveOwnedStorageKeys(prisma, repository, userId, keyFields.map((entry) => entry.key), projectId);
      const denied = keyFields.filter((entry) => !owned.has(entry.key));
      if (denied.length > 0) {
        return {
          error: errorResult(
            `Some workflow items point at files that are not in this account, or that the user has hidden from AI agents: ${denied
              .map((entry) => `workflowItems[${entry.index}].${entry.field} "${entry.key}"`)
              .join(', ')}. Use storage keys from get_project, get_library_items or get_album_items, or upload the file with create_upload and pass its uploadId.`,
          ),
        };
      }
    }

    const files = new Map<number, WorkflowMediaFiles>();
    // A stored file usually has small copies next to it. Without them the
    // workflow card loads the original, so name them where the caller did not.
    const bare = keyFields.filter(({ index, field }) =>
      field === 'value' && items[index].itemType !== 'audio' && !(items[index].thumbnailUrl && items[index].optimizedUrl));
    const variants = await findMediaVariants({ prisma, storage }, userId, bare.map((entry) => entry.key));
    for (const { index, key } of bare) {
      files.set(index, {
        value: key,
        thumbnailUrl: items[index].thumbnailUrl || variants.get(key)?.thumbnailUrl,
        optimizedUrl: items[index].optimizedUrl || variants.get(key)?.optimizedUrl,
      });
    }
    if (uploadIndexes.length === 0) return { files };

    let uploads: ReadyStagedUpload[];
    try {
      uploads = await resolveReadyStagedUploads(prisma, userId, uploadIndexes.map((i) => items[i].uploadId!));
    } catch (error) {
      return { error: stagedUploadErrorResult(error) };
    }
    const mismatched = uploadIndexes
      .map((index, n) => ({ index, upload: uploads[n] }))
      .filter(({ index, upload }) => upload.kind !== items[index].itemType);
    if (mismatched.length > 0) {
      return {
        error: errorResult(
          `Upload type does not match the workflow item: ${mismatched
            .map(({ index, upload }) => `workflowItems[${index}] is "${items[index].itemType}" but upload ${upload.id} is ${upload.kind}`)
            .join('; ')}.`,
        ),
      };
    }

    const headroom = await assertBytesHeadroom(userId, uploads.reduce((sum, upload) => sum + Number(upload.storedSize), 0));
    if (headroom) return { error: headroom };

    for (let n = 0; n < uploadIndexes.length; n++) {
      const copied = await copyStagedFiles(storage, uploads[n], newMediaBaseKey(userId, projectId));
      files.set(uploadIndexes[n], {
        value: copied.key,
        thumbnailUrl: copied.thumbnailKey,
        optimizedUrl: copied.optimizedKey,
      });
    }
    return { files };
  }

  // ─── get_current_account ───
  tools.push({
    name: 'get_current_account',
    title: 'Get Current Account',
    description: 'Identify the Remix Studio account this session is acting as ("who am I?"). Returns the user id, email, role ("admin" or "user"), account status, storage limit, sign-in methods, and account timestamps. Every other tool operates on this account. Call it when the user asks who they are signed in as, when confirming that a token belongs to the expected account, or before an action whose availability depends on their role. For actual storage consumption, call get_storage_usage.',
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    category: 'read',
    handler: async (userId) => {
      const user = await userRepository.findById(userId);
      if (!user) {
        return {
          text: JSON.stringify({ error: 'The authenticated account no longer exists.' }),
          isError: true,
        };
      }

      const storageLimit = user.storageLimit || DEFAULT_STORAGE_LIMIT_BYTES;
      const response = {
        id: user.sk,
        email: user.email,
        role: user.role,
        status: user.status,
        storageLimit,
        storageLimitFormatted: formatSize(storageLimit),
        hasPassword: Boolean(user.passwordHash),
        twoFactorEnabled: Boolean(user.twoFactorEnabled),
        createdAt: new Date(user.createdAt).toISOString(),
        updatedAt: user.updatedAt ? new Date(user.updatedAt).toISOString() : null,
        lastLoginAt: user.lastLoginAt ? new Date(user.lastLoginAt).toISOString() : null,
      };

      return {
        text: JSON.stringify(response, null, 2),
        structuredContent: response,
      };
    },
  });

  // ─── create_library ───
  tools.push({
    name: 'create_library',
    title: 'Create Library',
    description: 'Create a new library of a specific type (text, image, audio, video). Description is optional and should explain what the library contains or when to use it. Returns the library "url" — share it with the user so they can open the new library.',
    inputSchema: {
      name: z.string().min(1).max(256).describe('Library name'),
      description: z.string().max(2000).optional().describe('Optional library description explaining what it contains or how it should be used'),
      type: z.enum(['text', 'image', 'audio', 'video']).default('text').describe('Library type (default "text")'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    category: 'mutate',
    handler: async (userId, input) => {
      const { name, description, type } = input as { name: string; description?: string; type: 'text' | 'image' | 'audio' | 'video' };
      const id = crypto.randomUUID();
      const nextDescription = description?.trim() || undefined;
      await repository.createLibrary(userId, { id, name, description: nextDescription, type });
      publishChange(userId, { resource: 'library', action: 'created', id });
      return {
        text: JSON.stringify({ id, name, description: nextDescription ?? null, type, url: appUrls.library(id), message: 'Library created successfully' }),
      };
    },
  });

  // ─── update_library ───
  tools.push({
    name: 'update_library',
    title: 'Update Library',
    description: 'Update an existing library name and/or description. Only provided fields are changed. Returns the library "url" so it can be linked back to the user.',
    inputSchema: {
      library_id: z.string().describe('The library ID to update'),
      name: z.string().min(1).max(256).optional().describe('New library name'),
      description: z.string().max(2000).optional().describe('New library description. Pass an empty string to clear it.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    category: 'mutate',
    handler: async (userId, input) => {
      const { library_id, name, description } = input as { library_id: string; name?: string; description?: string };
      const nextName = name?.trim();
      const hasDescription = description !== undefined;

      const library = await repository.getLibrarySummary(userId, library_id);
      if (!library) {
        return { text: JSON.stringify({ error: `Library "${library_id}" not found.` }), isError: true };
      }
      if (!nextName && !hasDescription) {
        return { text: JSON.stringify({ error: 'No fields to update. Provide name and/or description.' }), isError: true };
      }

      await repository.updateLibrary(userId, library_id, {
        ...(nextName ? { name: nextName } : {}),
        ...(hasDescription ? { description: description.trim() || null } : {}),
      });
      publishChange(userId, { resource: 'library', action: 'updated', id: library_id });
      return {
        text: JSON.stringify({
          library_id,
          url: appUrls.library(library_id),
          name: nextName ?? library.name,
          description: hasDescription ? (description.trim() || null) : (library.description ?? null),
          previousName: library.name,
          previousDescription: library.description ?? null,
          message: 'Library updated successfully.',
        }),
      };
    },
  });

  // ─── create_prompt ───
  tools.push({
    name: 'create_prompt',
    title: 'Create Prompt',
    description: 'Create a text prompt (item) in a library. The content is the prompt text. Tags are optional.',
    inputSchema: {
      library_id: z.string().describe('The library ID to add the prompt to'),
      content: z.string().min(1).describe('The prompt text content'),
      title: z.string().optional().describe('Optional title for the prompt'),
      tags: z.array(z.string()).optional().describe('Optional tags for categorization'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    category: 'mutate',
    handler: async (userId, input) => {
      const { library_id, content, title, tags } = input as {
        library_id: string;
        content: string;
        title?: string;
        tags?: string[];
      };
      const library = await repository.getLibrarySummary(userId, library_id);
      if (!library) {
        return { text: JSON.stringify({ error: `Library "${library_id}" not found.` }), isError: true };
      }
      const id = crypto.randomUUID();
      await repository.createLibraryItem(userId, library_id, { id, content, title, tags });
      publishChange(userId, { resource: 'library', action: 'updated', id: library_id });
      return {
        text: JSON.stringify({ id, library_id, libraryUrl: appUrls.library(library_id), name: library.name, title, tags, message: 'Prompt created successfully' }),
      };
    },
  });

  // ─── batch_create_prompts ───
  tools.push({
    name: 'batch_create_prompts',
    title: 'Batch Create Prompts',
    description: 'Create multiple text prompts (library items) in a library in a single batch. Each item requires content; title and tags are optional. Batches of about 20-25 items work best: large enough to finish a big library quickly, small enough to stay inside the output token limit and keep each prompt well written. When the user asks for more items than one batch should carry, keep calling this tool in later turns until the full requested count exists — the result reports libraryTotal so you can check progress against the target. Never stop at the first batch and report the job done while items remain.',
    inputSchema: {
      library_id: z.string().describe('The library ID to add the prompts to'),
      items: z.array(z.object({
        content: z.string().min(1).describe('The prompt text content'),
        title: z.string().optional().describe('Optional title for the prompt'),
        tags: z.array(z.string()).optional().describe('Optional tags for categorization'),
      })).min(1).max(100).describe('Array of prompts to create (1-100 items). Prefer batches of about 20-25 items; for larger library builds, call this tool repeatedly until all items are created.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    category: 'mutate',
    handler: async (userId, input) => {
      const { library_id, items } = input as {
        library_id: string;
        items: { content: string; title?: string; tags?: string[] }[];
      };
      const library = await repository.getLibrarySummary(userId, library_id, true);
      if (!library) {
        return { text: JSON.stringify({ error: `Library "${library_id}" not found.` }), isError: true };
      }
      const libraryItems = items.map((item) => ({
        id: crypto.randomUUID(),
        content: item.content,
        title: item.title,
        tags: item.tags,
      }));
      await repository.createLibraryItemsBatch(userId, library_id, libraryItems);
      publishChange(userId, { resource: 'library', action: 'updated', id: library_id });
      // libraryTotal lets the model compare progress against the requested
      // count and decide whether another batch is still owed.
      const libraryTotal = (library.itemCount ?? 0) + libraryItems.length;
      const libraryUrl = appUrls.library(library_id);
      return {
        text: JSON.stringify({
          library_id,
          libraryUrl,
          name: library.name,
          created: libraryItems.map((item) => ({ id: item.id, title: item.title })),
          count: libraryItems.length,
          libraryTotal,
          message: `${libraryItems.length} prompts created successfully. Library now holds ${libraryTotal} prompts — if the user asked for more than that, continue with another batch.`,
        }),
        structuredContent: {
          libraryId: library_id,
          libraryUrl,
          libraryName: library.name,
          libraryType: 'text',
          items: libraryItems.map((item) => ({
            id: item.id,
            title: item.title ?? null,
            text: item.content,
            tags: item.tags ?? [],
          })),
          total: libraryTotal,
          page: 1,
          pages: 1,
        },
      };
    },
  });

  // ─── update_prompt ───
  tools.push({
    name: 'update_prompt',
    title: 'Update Prompt',
    description: 'Update a text prompt in a text library. Only the fields you provide will be changed. Use get_library_items or search_library_items first to find the prompt item id.',
    inputSchema: {
      library_id: z.string().describe('The text library ID that contains the prompt'),
      item_id: z.string().describe('The prompt item ID to update'),
      content: z.string().min(1).optional().describe('New prompt text content'),
      title: z.string().optional().describe('New prompt title (pass empty string to clear)'),
      tags: z.array(z.string()).optional().describe('Replacement tag list (pass [] to clear all tags)'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    category: 'mutate',
    handler: async (userId, input) => {
      const { library_id, item_id, content, title, tags } = input as {
        library_id: string;
        item_id: string;
        content?: string;
        title?: string;
        tags?: string[];
      };

      const library = await repository.getLibrarySummary(userId, library_id);
      if (!library) {
        return { text: JSON.stringify({ error: `Library "${library_id}" not found.` }), isError: true };
      }
      if (library.type !== 'text') {
        return { text: JSON.stringify({ error: `Library "${library.name}" is type "${library.type}", not a text prompt library.` }), isError: true };
      }

      const [existingItem] = await repository.getLibraryItemsByIds(userId, library_id, [item_id]);
      if (!existingItem) {
        return { text: JSON.stringify({ error: `Prompt "${item_id}" not found in library "${library.name}".` }), isError: true };
      }

      const updates: { content?: string; title?: string; tags?: string[] } = {};
      if (content !== undefined) updates.content = content;
      if (title !== undefined) updates.title = title;
      if (tags !== undefined) updates.tags = tags;

      if (Object.keys(updates).length === 0) {
        return { text: JSON.stringify({ error: 'No fields to update. Provide at least one of: content, title, tags.' }), isError: true };
      }

      try {
        await repository.updateLibraryItem(userId, library_id, item_id, updates);
        publishChange(userId, { resource: 'library', action: 'updated', id: library_id });
        return {
          text: JSON.stringify({
            item_id,
            library_id,
            libraryUrl: appUrls.library(library_id),
            libraryName: library.name,
            title: title ?? existingItem.title ?? null,
            updatedFields: Object.keys(updates),
            message: 'Prompt updated successfully.',
          }),
        };
      } catch (err: any) {
        return { text: JSON.stringify({ error: err.message ?? 'Update failed.' }), isError: true };
      }
    },
  });

  // ─── delete_library_items ───
  tools.push({
    name: 'delete_library_items',
    title: 'Delete Library Items',
    description: 'Delete one or more items from a library of any type (text, image, video or audio), up to 100 per call, by moving them to the Recycle Bin. The user can restore them from there; their files are only removed, and storage only freed, when the bin is emptied. Use get_library_items or search_library_items first to find the item ids. Nothing is deleted unless every id exists in the library.',
    inputSchema: {
      library_id: z.string().describe('The library ID that contains the items'),
      item_ids: z.array(z.string()).min(1).max(100).describe('IDs of the items to delete (1–100)'),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    category: 'destructive',
    handler: async (userId, input) => {
      const { library_id, item_ids } = input as {
        library_id: string;
        item_ids: string[];
      };

      const library = await repository.getLibrarySummary(userId, library_id);
      if (!library) {
        return { text: JSON.stringify({ error: `Library "${library_id}" not found.` }), isError: true };
      }

      const ids = [...new Set(item_ids)];
      const existingItems = await repository.getLibraryItemsByIds(userId, library_id, ids);
      const existingIds = new Set(existingItems.map((item) => item.id));
      const missing = ids.filter((id) => !existingIds.has(id));
      if (missing.length > 0) {
        return {
          text: JSON.stringify({
            error: `${missing.length} item${missing.length === 1 ? '' : 's'} not found in library "${library.name}". Nothing was deleted.`,
            missingItemIds: missing,
          }),
          isError: true,
        };
      }

      try {
        const deletedCount = await repository.moveLibraryItemsToTrash(userId, library_id, ids);
        publishChange(userId, { resource: 'library', action: 'updated', id: library_id });
        return {
          text: JSON.stringify({
            library_id,
            libraryUrl: appUrls.library(library_id),
            libraryName: library.name,
            libraryType: library.type,
            deletedCount,
            deleted: existingItems.map((item) => ({ item_id: item.id, title: item.title ?? null })),
            message: `Moved ${deletedCount} item${deletedCount === 1 ? '' : 's'} to the Recycle Bin.`,
          }),
        };
      } catch (err: any) {
        return { text: JSON.stringify({ error: err.message ?? 'Delete failed.' }), isError: true };
      }
    },
  });

  // ─── Assistant skills: preset prompts the user inserts from the chat composer ───
  const SKILL_TITLE_SCHEMA = z.string().trim().min(1).max(200);
  const SKILL_CONTENT_SCHEMA = z.string().trim().min(1).max(100_000);

  tools.push({
    name: 'list_skills',
    title: 'List Assistant Skills',
    description: 'List the user\'s assistant skills, newest first: preset prompts they insert into the chat composer by typing a backtick (`). Skills are kept apart from libraries. Use q to search titles and content. Returns each skill\'s id, title and full content.',
    inputSchema: {
      q: z.string().optional().describe('Optional text to match in skill titles or content (case-insensitive)'),
      page: z.number().int().min(1).optional().describe('Page number (default 1)'),
      limit: z.number().int().min(1).max(100).optional().describe('Skills per page (default 25, max 100)'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    category: 'read',
    handler: async (userId, input) => {
      const { q, page, limit } = input as { q?: string; page?: number; limit?: number };
      const result = await assistantRepository.listSkills(userId, page ?? 1, limit ?? 25, q);
      return {
        text: JSON.stringify({
          skills: result.items.map(({ id, title, content }) => ({ skill_id: id, title, content })),
          total: result.total,
          page: result.page,
          pages: result.pages,
          url: appUrls.assistantSkills(),
        }),
      };
    },
  });

  tools.push({
    name: 'create_skill',
    title: 'Create Assistant Skill',
    description: 'Create an assistant skill: a titled preset prompt the user can insert into the chat composer by typing a backtick (`). Write the content as the instruction the user wants to reuse. This does not touch any library; use create_prompt for library prompts.',
    inputSchema: {
      title: SKILL_TITLE_SCHEMA.describe('Short name shown in the composer picker (max 200 characters)'),
      content: SKILL_CONTENT_SCHEMA.describe('The prompt text inserted into the chat draft'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    category: 'mutate',
    handler: async (userId, input) => {
      const { title, content } = input as { title: string; content: string };
      const skill = await assistantRepository.createSkill(userId, { title: title.trim(), content: content.trim() });
      return {
        text: JSON.stringify({ skill_id: skill.id, title: skill.title, url: appUrls.assistantSkills(), message: 'Skill created successfully.' }),
      };
    },
  });

  tools.push({
    name: 'update_skill',
    title: 'Update Assistant Skill',
    description: 'Change the title and/or content of one assistant skill. Find its skill_id with list_skills. Fields left out keep their value.',
    inputSchema: {
      skill_id: z.string().describe('The skill ID, from list_skills'),
      title: SKILL_TITLE_SCHEMA.optional().describe('New title'),
      content: SKILL_CONTENT_SCHEMA.optional().describe('New prompt text; replaces the old text entirely'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    category: 'mutate',
    handler: async (userId, input) => {
      const { skill_id, title, content } = input as { skill_id: string; title?: string; content?: string };
      if (title === undefined && content === undefined) {
        return { text: JSON.stringify({ error: 'Give a title or content to change.' }), isError: true };
      }
      const skill = await assistantRepository.updateSkill(userId, skill_id, {
        ...(title !== undefined ? { title: title.trim() } : {}),
        ...(content !== undefined ? { content: content.trim() } : {}),
      });
      if (!skill) {
        return { text: JSON.stringify({ error: `Skill "${skill_id}" not found.` }), isError: true };
      }
      return {
        text: JSON.stringify({ skill_id: skill.id, title: skill.title, url: appUrls.assistantSkills(), message: 'Skill updated successfully.' }),
      };
    },
  });

  tools.push({
    name: 'delete_skill',
    title: 'Delete Assistant Skill',
    description: 'Permanently delete one assistant skill. It does not go to the Recycle Bin and cannot be restored. Only use this when the user clearly asks for that skill to be removed; find its skill_id with list_skills.',
    inputSchema: {
      skill_id: z.string().describe('The skill ID, from list_skills'),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    category: 'destructive',
    handler: async (userId, input) => {
      const { skill_id } = input as { skill_id: string };
      const deleted = await assistantRepository.deleteSkill(userId, skill_id);
      if (!deleted) {
        return { text: JSON.stringify({ error: `Skill "${skill_id}" not found.` }), isError: true };
      }
      return { text: JSON.stringify({ skill_id, message: 'Skill deleted.' }) };
    },
  });

  // ─── search_library_items ───
  tools.push({
    name: 'search_library_items',
    title: 'Search Library Items',
    description: 'Search library items by keyword (matches content and title) and/or tags. Returns matching items with their library context, including the owning library\'s "libraryUrl" so results can be linked back to the app. Long content is truncated in the preview. Libraries the user has hidden from AI agents are left out.',
    inputSchema: {
      query: z.string().optional().describe('Optional search keyword to match against item content and title'),
      library_id: z.string().optional().describe('Optional: limit search to a specific library'),
      tags: z.array(z.string()).optional().describe('Optional: filter by tags (items must contain ALL specified tags)'),
      page: z.number().int().min(1).default(1).describe('Page number (default 1)'),
      limit: z.number().int().min(1).max(100).default(20).describe('Items per page (default 20)'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    category: 'read',
    handler: async (userId, input) => {
      const { query, library_id, tags, page, limit } = input as {
        query?: string;
        library_id?: string;
        tags?: string[];
        page: number;
        limit: number;
      };
      const result = await repository.searchLibraryItems(userId, query?.trim(), {
        libraryId: library_id,
        tags,
        page,
        limit,
        excludeAgentBlocked: true,
      });
      const items = result.items.map((item) => {
        const preview = truncateContent(item.content ?? '');
        return {
          id: item.id,
          libraryId: item.libraryId,
          libraryUrl: appUrls.library(item.libraryId),
          libraryName: item.libraryName,
          libraryDescription: item.libraryDescription ?? null,
          content: preview.text,
          contentTruncated: preview.truncated,
          contentLength: preview.originalLength,
          title: item.title,
          tags: item.tags,
        };
      });
      const response = {
        items,
        total: result.total,
        page: result.page,
        pages: result.pages,
        ...paginationHints(result.page, result.pages),
      };
      return {
        text: JSON.stringify(response, null, 2),
        structuredContent: response,
      };
    },
  });

  // ─── get_storage_usage ───
  tools.push({
    name: 'get_storage_usage',
    title: 'Get Storage Usage',
    description: 'Get storage usage summary for the authenticated user. Returns total usage, storage limit, and breakdown by category (projects, campaigns, libraries, archives, trash, staging — files uploaded with create_upload that are not yet expired). Computed via SQL aggregates — cheap to call.',
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    category: 'read',
    handler: async (userId) => {
      const [breakdown, userRecord] = await Promise.all([
        repository.getStorageUsageAggregate(userId),
        userRepository.findById(userId),
      ]);

      const storageLimit = userRecord?.storageLimit || DEFAULT_STORAGE_LIMIT_BYTES;
      const totalSize = breakdown.projects + breakdown.campaigns + breakdown.libraries + breakdown.archives + breakdown.trash + breakdown.staging;

      return {
        text: JSON.stringify({
          totalSize,
          totalSizeFormatted: formatSize(totalSize),
          limit: storageLimit,
          limitFormatted: formatSize(storageLimit),
          usagePercent: Number(((totalSize / storageLimit) * 100).toFixed(1)),
          categories: {
            projects: { size: breakdown.projects, formatted: formatSize(breakdown.projects) },
            campaigns: { size: breakdown.campaigns, formatted: formatSize(breakdown.campaigns) },
            libraries: { size: breakdown.libraries, formatted: formatSize(breakdown.libraries) },
            archives: { size: breakdown.archives, formatted: formatSize(breakdown.archives) },
            trash: { size: breakdown.trash, formatted: formatSize(breakdown.trash) },
            staging: { size: breakdown.staging, formatted: formatSize(breakdown.staging) },
          },
        }, null, 2),
      };
    },
  });

  // ─── list_albums ───
  tools.push({
    name: 'list_albums',
    title: 'List Albums',
    description: 'List project albums for the authenticated user, with project descriptions, album item count, total album size, and the "projectUrl" that opens each project in Remix Studio. Defaults to active projects only — pass status="archived" or "all" to include archived. "albumBlocked": true marks an album the user has hidden from AI agents: its project can still be used, but tools that reach the album refuse.',
    inputSchema: {
      status: z.enum(['active', 'archived', 'all']).default('active').describe('Project status filter (default "active")'),
      groupId: z.string().optional().describe('Optional project group ID filter, or "none" for ungrouped projects'),
      page: z.number().int().min(1).default(1).describe('Page number (default 1)'),
      limit: z.number().int().min(1).max(100).default(20).describe('Items per page (default 20)'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    category: 'read',
    handler: async (userId, input) => {
      const { status, groupId, page, limit } = input as {
        status: 'active' | 'archived' | 'all';
        groupId?: string;
        page: number;
        limit: number;
      };
      let projectsResult;
      try {
        projectsResult = await repository.getUserProjects(userId, page, limit, undefined, status, false, false, groupId, true);
      } catch (e: any) {
        if (e?.code === 'group_not_found') {
          return { text: JSON.stringify({ error: `Project group "${groupId}" not found.` }), isError: true };
        }
        throw e;
      }
      const projectIds = projectsResult.items.map((p) => p.id);
      const statsByProject = await repository.getAlbumStatsByProject(userId, projectIds);

      const albums = projectsResult.items.map((project) => {
        const stats = statsByProject[project.id] ?? { itemCount: 0, totalSize: 0 };
        return {
          projectId: project.id,
          projectUrl: appUrls.project(project.id),
          projectName: project.name,
          projectDescription: project.description ?? null,
          groupId: project.groupId ?? null,
          groupName: project.group?.name ?? null,
          projectStatus: project.status,
          ...(project.albumAgentBlocked
            ? { albumBlocked: true }
            : {
                itemCount: stats.itemCount,
                totalSize: stats.totalSize,
                totalSizeFormatted: formatSize(stats.totalSize),
              }),
        };
      });

      return {
        text: JSON.stringify({
          albums,
          total: projectsResult.total,
          page: projectsResult.page,
          pages: projectsResult.pages,
          ...paginationHints(projectsResult.page, projectsResult.pages),
        }, null, 2),
      };
    },
  });

  // ─── get_album_items ───
  tools.push({
    name: 'get_album_items',
    title: 'Get Album Items',
    description: `Browse the generated items saved in one project's album. Returns each item's id, prompt, tags, format, size, aspect ratio, and its storage keys (storageKey for the full-size file, plus thumbnail/optimized variants when present). The response also carries "tagCounts": every tag used anywhere in the album with how many items carry it, which is how to discover what a project is tagged with before filtering.

Storage keys are internal references, not fetchable URLs — pass them to get_file_urls to obtain a temporary download URL.`,
    inputSchema: {
      project_id: z.string().min(1).describe('The project ID whose album to browse (from list_albums)'),
      sort: z.enum(['newest', 'oldest']).default('newest').describe('Sort order by creation time (default "newest")'),
      aspect_ratios: z.array(z.string()).optional().describe('Optional: only return items matching these aspect ratios (e.g. ["1:1", "16:9"])'),
      tags: z.array(z.string()).optional().describe('Optional: only return items carrying these tags'),
      tag_match: z.enum(['all', 'any']).default('all').describe('How multiple tags combine: "all" (default) requires every tag, "any" requires at least one'),
      page: z.number().int().min(1).default(1).describe('Page number (default 1)'),
      limit: z.number().int().min(1).max(100).default(25).describe('Items per page (default 25)'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    category: 'read',
    handler: async (userId, input) => {
      const { project_id, sort, aspect_ratios, tags, tag_match, page, limit } = input as {
        project_id: string;
        sort: 'newest' | 'oldest';
        aspect_ratios?: string[];
        tags?: string[];
        tag_match: 'all' | 'any';
        page: number;
        limit: number;
      };

      const project = await repository.getProject(userId, project_id);
      if (!project) {
        return {
          text: JSON.stringify({ error: `Project "${project_id}" not found.` }),
          isError: true,
        };
      }

      const album = await repository.getProjectAlbum(userId, project_id, {
        page,
        limit,
        sort,
        aspectRatios: aspect_ratios,
        tags,
        tagMatch: tag_match,
      });

      const items = album.items.map((item) => {
        const preview = truncateContent(item.prompt ?? '');
        return toToolAlbumItem(item, { prompt: preview.text, promptTruncated: preview.truncated });
      });

      const response = {
        projectId: project.id,
        projectUrl: appUrls.project(project.id),
        projectName: project.name,
        projectType: project.type,
        items,
        total: album.total,
        page: album.page,
        pages: album.pages,
        totalSize: album.totalSize,
        totalSizeFormatted: formatSize(album.totalSize),
        aspectRatioCounts: album.aspectRatioCounts,
        tagCounts: album.tagCounts,
        ...paginationHints(album.page, album.pages),
        hint: 'Pass storageKey / thumbnailKey / optimizedKey to get_file_urls to download or view a file.',
      };

      return {
        text: JSON.stringify(response, null, 2),
        structuredContent: response,
      };
    },
  });

  // ─── get_album_item ───
  tools.push({
    name: 'get_album_item',
    title: 'Get Album Item',
    description: `Read one album item by id, with its full prompt and, for text projects, the full generated text — nothing is truncated. Returns the same fields as an item from get_album_items (id, jobId, filename, tags, storage keys, format, aspect ratio, size, Civitai parameters, createdAt), plus the project's id, name and "projectUrl".

Use this when you already have the item id, such as from a pasted \`project:<projectId>/album-item:<itemId>\` reference, instead of paging through get_album_items. Storage keys are internal references, not fetchable URLs — pass them to get_file_urls to obtain a temporary download URL.`,
    inputSchema: {
      project_id: z.string().min(1).describe('The project whose album holds the item'),
      item_id: z.string().min(1).describe('The album item to read'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    category: 'read',
    handler: async (userId, input) => {
      const { project_id, item_id } = input as { project_id: string; item_id: string };

      const project = await repository.getProject(userId, project_id);
      if (!project) return errorResult(`Project "${project_id}" not found.`);

      const item = await repository.getAlbumItem(userId, project_id, item_id);
      if (!item) return errorResult(`Album item "${item_id}" not found in project "${project_id}".`);

      const response = {
        projectId: project.id,
        projectUrl: appUrls.project(project.id),
        projectName: project.name,
        projectType: project.type,
        item: toToolAlbumItem(item, {
          prompt: item.prompt ?? '',
          ...(item.textContent != null ? { textContent: item.textContent } : {}),
        }),
        hint: 'Pass storageKey / thumbnailKey / optimizedKey to get_file_urls to download or view a file.',
      };

      return {
        text: JSON.stringify(response, null, 2),
        structuredContent: response,
      };
    },
  });

  // ─── tag_album_items ───
  tools.push({
    name: 'tag_album_items',
    title: 'Tag Album Items',
    description: `Add, remove or replace tags on a project's album items. Tags are how an album is organised after generation: they drive the album view's filter, they travel with an item into the trash and back, and they are copied onto library items when the album is copied to a library.

Scope the call one of two ways. Pass "item_ids" (from get_album_items) to change a specific set of items. Pass "all_items": true instead to change every item in the album, optionally narrowed by "filter_tags" and/or "aspect_ratios" — that is how to retag a whole slice, such as adding "approved" to everything already tagged "final".

Exactly one operation per call: "add" leaves existing tags alone, "remove" takes only the named tags away, and "replace" makes the tag list exactly what is given (pass [] to clear all tags).`,
    inputSchema: {
      project_id: z.string().min(1).describe('The project whose album items to tag (from list_albums)'),
      item_ids: z.array(z.string().min(1)).max(1000).optional().describe('The album items to change (from get_album_items). Omit only when all_items is true.'),
      all_items: z.boolean().optional().describe('Apply to every album item instead of a fixed id list, narrowed by filter_tags / aspect_ratios when given'),
      add: z.array(z.string()).max(30).optional().describe('Tags to add, leaving existing tags in place'),
      remove: z.array(z.string()).max(30).optional().describe('Tags to remove, leaving other tags in place'),
      replace: z.array(z.string()).max(30).optional().describe('Replacement tag list — the items end up with exactly these tags (pass [] to clear all tags)'),
      filter_tags: z.array(z.string()).optional().describe('With all_items: only touch items already carrying these tags'),
      tag_match: z.enum(['all', 'any']).default('all').describe('How filter_tags combine: "all" (default) requires every tag, "any" requires at least one'),
      aspect_ratios: z.array(z.string()).optional().describe('With all_items: only touch items with these aspect ratios'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    category: 'mutate',
    requiresConfirmation: true,
    handler: async (userId, input) => {
      const { project_id, item_ids, all_items, add, remove, replace, filter_tags, tag_match, aspect_ratios } = input as {
        project_id: string;
        item_ids?: string[];
        all_items?: boolean;
        add?: string[];
        remove?: string[];
        replace?: string[];
        filter_tags?: string[];
        tag_match: 'all' | 'any';
        aspect_ratios?: string[];
      };

      const project = await repository.getProject(userId, project_id);
      if (!project) {
        return { text: JSON.stringify({ error: `Project "${project_id}" not found.` }), isError: true };
      }

      const operations = [add, remove, replace].filter((value) => value !== undefined);
      if (operations.length === 0) {
        return { text: JSON.stringify({ error: 'Provide exactly one of: add, remove, replace.' }), isError: true };
      }
      if (operations.length > 1) {
        return { text: JSON.stringify({ error: 'Provide only one of add, remove or replace per call.' }), isError: true };
      }
      if (!all_items && (!item_ids || item_ids.length === 0)) {
        return { text: JSON.stringify({ error: 'Provide item_ids, or set all_items to true.' }), isError: true };
      }

      const { updated } = await repository.updateAlbumItemsTags(userId, project_id, {
        itemIds: all_items ? undefined : item_ids,
        all: all_items === true,
        add,
        remove,
        replace,
        tags: filter_tags,
        tagMatch: tag_match,
        aspectRatios: aspect_ratios,
      });
      const tagCounts = await repository.getAlbumTagCounts(userId, project_id);
      if (updated > 0) projectEvents?.notifyProjectChanged({ userId, projectId: project_id, reason: 'album.tagged' });

      const response = {
        projectId: project.id,
        projectUrl: appUrls.project(project.id),
        projectName: project.name,
        operation: add !== undefined ? 'add' : remove !== undefined ? 'remove' : 'replace',
        updated,
        tagCounts,
        message: `Tags updated on ${updated} album item${updated === 1 ? '' : 's'}.`,
      };
      return { text: JSON.stringify(response, null, 2), structuredContent: response };
    },
  });

  // ─── rename_album_items ───
  tools.push({
    name: 'rename_album_items',
    title: 'Rename Album Items',
    description: `Rename files in a project's album while preserving all metadata, tags, prompts, workflow snapshots, and originating job links.

Choose one of two modes:
1. **Explicit per-item rename ("updates")**: pass an array of { item_id, filename } to set exact filenames for specific items (file extensions are preserved automatically). Filenames cannot contain /, \\, %, ? or #.
2. **Batch prefix rename ("new_prefix" / "old_prefix")**: rename prefixes across "item_ids" or "all_items": true (optionally narrowed by "filter_tags" and "aspect_ratios").
   - When both "old_prefix" and "new_prefix" are provided (e.g. old_prefix="Reika", new_prefix="Shandy"), replaces leading "<old_prefix>_" with "<new_prefix>_" while keeping the rest of each filename intact.
   - Pass only "old_prefix" (or new_prefix="" with it) to strip "<old_prefix>_" from the start of matching filenames.
   - When only "new_prefix" is provided, prepends "<new_prefix>_" to filenames that do not already start with it.
   - Set "update_project_prefix": true to also set the project's own prefix for future draft jobs to new_prefix (stripping clears it).

A rename may not take a name another album item still uses, so swapping two names takes two calls via a temporary name. If a rename fails part way, the response lists what was renamed, the item that failed, and how many were not attempted.`,
    inputSchema: {
      project_id: z.string().min(1).describe('The project whose album items to rename (from list_albums)'),
      updates: z
        .array(
          z.object({
            item_id: z.string().min(1).describe('Album item ID (from get_album_items)'),
            filename: z.string().min(1).max(255).describe('New filename (original file extension is preserved automatically)'),
          }),
        )
        .min(1)
        .max(500)
        .optional()
        .describe('Explicit per-item filename renames. Mutually exclusive with new_prefix / old_prefix.'),
      new_prefix: z
        .string()
        .max(120)
        .optional()
        .describe('Prefix mode: new filename prefix to apply (e.g. "Shandy"). Omit or pass "" with old_prefix to strip old_prefix.'),
      old_prefix: z
        .string()
        .max(120)
        .optional()
        .describe('Prefix mode: existing filename prefix to replace or strip (e.g. "Reika"). Trailing underscore is optional.'),
      item_ids: z
        .array(z.string().min(1))
        .max(1000)
        .optional()
        .describe('With prefix mode: specific album item IDs to rename (from get_album_items). Omit when all_items is true.'),
      all_items: z
        .boolean()
        .optional()
        .describe('With prefix mode: apply to every album item in the project, narrowed by filter_tags / aspect_ratios when given'),
      filter_tags: z.array(z.string()).optional().describe('With all_items: only touch items carrying these tags'),
      tag_match: z.enum(['all', 'any']).default('all').describe('How filter_tags combine: "all" (default) requires every tag, "any" requires at least one'),
      aspect_ratios: z.array(z.string()).optional().describe('With all_items: only touch items with these aspect ratios'),
      update_project_prefix: z
        .boolean()
        .optional()
        .describe('With prefix mode: also set the project prefix used by future draft jobs to new_prefix, or clear it when stripping'),
    },
    // Renaming moves the stored files and deletes the old objects, and a
    // strip removes one more leading prefix each time it runs.
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    category: 'mutate',
    requiresConfirmation: true,
    handler: async (userId, input) => {
      const {
        project_id,
        updates,
        new_prefix,
        old_prefix,
        item_ids,
        all_items,
        filter_tags,
        tag_match,
        aspect_ratios,
        update_project_prefix,
      } = input as {
        project_id: string;
        updates?: Array<{ item_id: string; filename: string }>;
        new_prefix?: string;
        old_prefix?: string;
        item_ids?: string[];
        all_items?: boolean;
        filter_tags?: string[];
        tag_match: 'all' | 'any';
        aspect_ratios?: string[];
        update_project_prefix?: boolean;
      };

      const hasUpdates = Array.isArray(updates) && updates.length > 0;
      const hasPrefix = new_prefix !== undefined || old_prefix !== undefined;
      if (hasUpdates && hasPrefix) {
        return {
          text: JSON.stringify({ error: 'Provide either "updates" or prefix parameters ("new_prefix" / "old_prefix"), not both.' }),
          isError: true,
        };
      }
      if (!hasUpdates && !hasPrefix) {
        return {
          text: JSON.stringify({ error: 'Provide either "updates" for explicit filenames, or "new_prefix" / "old_prefix" for prefix renaming.' }),
          isError: true,
        };
      }

      try {
        const result = await renameAlbumItems(
          { repository, storage },
          userId,
          project_id,
          hasUpdates
            ? {
                updates: updates!.map((u) => ({ itemId: u.item_id, filename: u.filename })),
              }
            : {
                newPrefix: new_prefix ?? '',
                oldPrefix: old_prefix,
                itemIds: all_items ? undefined : item_ids,
                all: all_items === true,
                tags: filter_tags,
                tagMatch: tag_match,
                aspectRatios: aspect_ratios,
              },
        );

        if (result.renamed > 0) {
          projectEvents?.notifyProjectChanged({ userId, projectId: project_id, reason: 'album.renamed' });
        }

        const failed = result.failed.length > 0;
        let projectPrefix = result.project.prefix ?? null;
        let projectPrefixUpdated = false;
        if (update_project_prefix && hasPrefix && !failed) {
          projectPrefix = trimPrefix(new_prefix) || null;
          await repository.updateProject(userId, project_id, { prefix: projectPrefix });
          projectPrefixUpdated = true;
          projectEvents?.notifyProjectChanged({ userId, projectId: project_id, reason: 'project.updated' });
        }

        const outcome = `Renamed ${result.renamed} album item${result.renamed === 1 ? '' : 's'}${result.unchanged ? ` (${result.unchanged} already matched)` : ''}${result.skipped ? ` (${result.skipped} skipped)` : ''}.`;
        const response = {
          projectId: project_id,
          projectUrl: appUrls.project(project_id),
          projectName: result.project.name,
          projectPrefix,
          projectPrefixUpdated,
          renamed: result.renamed,
          unchanged: result.unchanged,
          skipped: result.skipped,
          ...(failed ? { failed: result.failed, notAttempted: result.notAttempted } : {}),
          items: result.items.slice(0, 100),
          itemsTruncated: result.items.length > 100,
          message: failed
            ? `${outcome} Stopped after ${result.failed.length} failed; ${result.notAttempted} not attempted.${update_project_prefix ? ' The project prefix was left unchanged.' : ''}`
            : outcome,
        };
        return { text: JSON.stringify(response, null, 2), structuredContent: response, ...(failed ? { isError: true } : {}) };
      } catch (e) {
        if (e instanceof AlbumRenameError) {
          return { text: JSON.stringify({ error: e.message }), isError: true };
        }
        throw e;
      }
    },
  });

  // ─── export_project ───
  tools.push({
    name: 'export_project',
    title: 'Export Project',
    description: `Package one whole project into a portable .zip bundle: its settings, workflow, album metadata, and every media file those reference. The bundle can be imported into another Remix Studio installation, so this is the tool for backing up or moving a project — not for handing the user plain image files (use export_project_album for that).

The archive is built in the background. The call waits up to wait_seconds for it to finish and returns a temporary download URL when it does; if it is still building, re-call with the returned task_id to keep waiting instead of starting a second export. Finished archives also appear in the user's exports list and count against their storage quota.`,
    inputSchema: {
      project_id: z.string().min(1).optional().describe('The project ID to export (from list_albums). Required unless task_id is given.'),
      package_name: z.string().min(1).max(200).optional().describe('Optional archive filename (default "<project name>_Project.zip")'),
      task_id: z.string().min(1).optional().describe('Resume waiting on an export already started by this tool. When set, no new export is started and project_id is ignored.'),
      wait_seconds: z
        .number()
        .int()
        .min(0)
        .max(MAX_EXPORT_WAIT_SECONDS)
        .default(DEFAULT_EXPORT_WAIT_SECONDS)
        .describe(`How long to wait for the archive before returning progress (default ${DEFAULT_EXPORT_WAIT_SECONDS}s, max ${MAX_EXPORT_WAIT_SECONDS}s)`),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    category: 'mutate',
    handler: async (userId, input) => {
      const { project_id, package_name, task_id, wait_seconds } = input as {
        project_id?: string;
        package_name?: string;
        task_id?: string;
        wait_seconds: number;
      };

      let taskId = task_id?.trim();
      if (!taskId) {
        if (!project_id?.trim()) {
          return { text: JSON.stringify({ error: 'project_id is required unless task_id is provided.' }), isError: true };
        }
        try {
          const started: StartedProjectExport = await startProjectBundleExport(exportDeps, userId, {
            projectId: project_id.trim(),
            packageName: package_name,
          });
          taskId = started.taskId;
        } catch (e) {
          if (e instanceof ProjectExportError) {
            return { text: JSON.stringify({ error: e.message }), isError: true };
          }
          throw e;
        }
      }

      const task = await waitForExportTask(exportManager, userId, taskId, wait_seconds);
      if (!task) {
        return { text: JSON.stringify({ error: `Export task "${taskId}" not found.` }), isError: true };
      }

      const response = describeExportTask(task, 'export_project', appUrls);
      return { text: JSON.stringify(response, null, 2), structuredContent: response };
    },
  });

  // ─── export_project_album ───
  tools.push({
    name: 'export_project_album',
    title: 'Export Project Album',
    description: `Package the media files saved in one project's album into a .zip the user can download. Exports the entire album by default — pass item_ids only when the user asked for a specific subset (ids come from get_album_items).

The archive is built in the background. The call waits up to wait_seconds for it to finish and returns a temporary download URL when it does; if it is still building, re-call with the returned task_id to keep waiting instead of starting a second export. Finished archives also appear in the user's exports list and count against their storage quota.

For a single file, get_file_urls is cheaper — it needs no archive. To move a project between installations, use export_project instead.`,
    inputSchema: {
      project_id: z.string().min(1).optional().describe('The project ID whose album to export (from list_albums). Required unless task_id is given.'),
      item_ids: z
        .array(z.string().min(1))
        .optional()
        .describe('Optional album item IDs to export. Omit to export the whole album (the default).'),
      export_version: z
        .enum(['raw', 'optimized'])
        .default('raw')
        .describe('Which asset variant to archive: "raw" originals (default) or "optimized" smaller variants where available. Items whose original was purged (rawPurgedAt set) have only their optimized copy, which both variants give.'),
      package_name: z.string().min(1).max(200).optional().describe('Optional archive filename (default "<project name>_Album.zip")'),
      include_ultra_hdr: z
        .boolean()
        .optional()
        .describe('Package still images as Ultra HDR JPEGs (*_HDR.jpg) using their saved settings or project defaults (generating missing gain maps on the fly). Omit to match the web UI default: enabled automatically when any image in the export has a ready gain map, otherwise off. Pass true to force Ultra HDR for all still images, or false for plain SDR files.'),
      ...watermarkInputShape('none', 'Image projects only; try it first with preview_watermark.', 'watermark_settings'),
      max_dimension: exportMaxDimensionSchema
        .optional()
        .describe('Optional longest-edge size limit in px (256-8192) when exporting with a watermark. Never enlarges smaller images.'),
      task_id: z.string().min(1).optional().describe('Resume waiting on an export already started by this tool. When set, no new export is started and the other inputs are ignored.'),
      wait_seconds: z
        .number()
        .int()
        .min(0)
        .max(MAX_EXPORT_WAIT_SECONDS)
        .default(DEFAULT_EXPORT_WAIT_SECONDS)
        .describe(`How long to wait for the archive before returning progress (default ${DEFAULT_EXPORT_WAIT_SECONDS}s, max ${MAX_EXPORT_WAIT_SECONDS}s)`),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    category: 'mutate',
    handler: async (userId, input) => {
      const { project_id, item_ids, export_version, package_name, include_ultra_hdr, max_dimension, task_id, wait_seconds } = input as {
        project_id?: string;
        item_ids?: string[];
        export_version: 'raw' | 'optimized';
        package_name?: string;
        include_ultra_hdr?: boolean;
        max_dimension?: number;
        task_id?: string;
        wait_seconds: number;
      };

      let taskId = task_id?.trim();
      if (!taskId) {
        if (!project_id?.trim()) {
          return { text: JSON.stringify({ error: 'project_id is required unless task_id is provided.' }), isError: true };
        }
        let watermarkSettings: PostWatermarkConfig | null;
        try {
          watermarkSettings = await campaignMedia.resolveWatermarkOption(userId, watermarkOptionFromInput(input), 'none');
        } catch (e: any) {
          return { text: JSON.stringify({ error: e?.message || 'Invalid watermark settings' }), isError: true };
        }
        try {
          const started: StartedProjectExport = await startProjectAlbumExport(exportDeps, userId, {
            projectId: project_id.trim(),
            itemIds: item_ids?.length ? item_ids : undefined,
            packageName: package_name,
            exportVersion: export_version,
            includeUltraHdr: include_ultra_hdr ?? 'auto',
            ...(watermarkSettings ? { watermarkSettings } : {}),
            ...(max_dimension !== undefined ? { maxDimension: max_dimension } : {}),
          });
          taskId = started.taskId;
        } catch (e) {
          if (e instanceof ProjectExportError) {
            return { text: JSON.stringify({ error: e.message }), isError: true };
          }
          throw e;
        }
      }

      const task = await waitForExportTask(exportManager, userId, taskId, wait_seconds);
      if (!task) {
        return { text: JSON.stringify({ error: `Export task "${taskId}" not found.` }), isError: true };
      }

      const response = describeExportTask(task, 'export_project_album', appUrls);
      return { text: JSON.stringify(response, null, 2), structuredContent: response };
    },
  });

  // ─── get_file_urls ───
  tools.push({
    name: 'get_file_urls',
    title: 'Get File URLs',
    description: `Mint temporary, presigned HTTPS URLs for stored files so they can be fetched, viewed, or downloaded. Input is one or more internal storage keys — the values returned as storageKey/thumbnailKey/optimizedKey by get_album_items and get_library_items, or sourceUrl/processedUrl/thumbnailUrl on campaign post media from get_post.

Only keys still referenced by the authenticated user's own library items, album items, job outputs, project workflow items, or campaign post media can be signed; anything else comes back under "denied" instead of "urls". Full public URLs (http://, https://, data:) are rejected — they need no signing.

Set download=true to get a URL that saves as a file (Content-Disposition: attachment) instead of rendering inline. URLs expire after expires_in seconds (default 1 hour, max 24 hours); mint fresh ones rather than storing them. When the deployment serves media from a public custom domain, the returned URL is a direct public URL rather than a signed one.`,
    inputSchema: {
      keys: z
        .array(z.string().min(1))
        .min(1)
        .max(MAX_SIGNED_KEYS_PER_CALL)
        .describe(`Internal storage keys to sign (max ${MAX_SIGNED_KEYS_PER_CALL} per call)`),
      expires_in: z
        .number()
        .int()
        .min(60)
        .max(MAX_SIGNED_URL_TTL_SECONDS)
        .default(DEFAULT_SIGNED_URL_TTL_SECONDS)
        .describe(`URL lifetime in seconds (default ${DEFAULT_SIGNED_URL_TTL_SECONDS}, max ${MAX_SIGNED_URL_TTL_SECONDS})`),
      download: z
        .boolean()
        .default(false)
        .describe('When true, the URL forces a file download (attachment) instead of inline display'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    category: 'read',
    handler: async (userId, input) => {
      const { keys, expires_in, download } = input as {
        keys: string[];
        expires_in: number;
        download: boolean;
      };

      const requested = [...new Set(keys.map((key) => key.trim()).filter(Boolean))];
      const external = requested.filter((key) => !isInternalStorageValue(key));
      const internal = requested.filter((key) => isInternalStorageValue(key));
      const owned = await resolveOwnedStorageKeys(prisma, repository, userId, internal);

      const denied = [
        ...external.map((key) => ({
          key,
          reason: 'Not an internal storage key — already a fetchable URL, no signing needed.',
        })),
        ...internal
          .filter((key) => !owned.has(key))
          .map((key) => ({
            key,
            reason: 'Not found among media owned by the authenticated user (library items, album items, job outputs, or campaign post media), or hidden by the user from AI agents.',
          })),
      ];

      const signable = internal.filter((key) => owned.has(key));
      const expiresAt = new Date(Date.now() + expires_in * 1000).toISOString();
      const urls = await Promise.all(
        signable.map(async (key) => ({
          key,
          url: await storage.getPresignedUrl(
            key,
            expires_in,
            download ? { responseContentDisposition: `attachment; filename="${basenameForKey(key)}"` } : undefined,
          ),
          filename: basenameForKey(key),
        })),
      );

      const response = {
        urls,
        denied,
        expiresIn: expires_in,
        expiresAt,
        download,
        hint: 'These URLs are temporary. Fetch or hand them to the user promptly, and re-call get_file_urls instead of reusing an expired URL.',
      };

      return {
        text: JSON.stringify(response, null, 2),
        structuredContent: response,
      };
    },
  });

  // ─── create_upload ───
  tools.push({
    name: 'create_upload',
    title: 'Create File Upload',
    description: `Get one-time upload URLs for image, video or audio files, so they can be added to a library, a project workflow or a campaign. Use this when the file is on disk where you can run commands (a shell, a script, a code sandbox). The bytes go straight to the server over HTTP, never through a tool call.

Steps:
1. Call create_upload with each file's name, MIME type and exact size in bytes.
2. For each returned upload, PUT the raw file bytes to its uploadUrl. The "curl" field is a ready command: run it from the folder holding the file, or replace the file name with its path. Do not use multipart/form-data. Each URL works once and expires after 15 minutes.
3. Attach the uploadId: add_files_to_library (library items), update_project or create_project_with_workflow (an "image", "video" or "audio" workflow item with uploadId), create_posts_from_files (new campaign draft posts), or add_media_to_post (an existing post). One upload can be attached more than once.

Staged files are kept for 24 hours and count toward the storage quota until then. The server checks that each file's contents match its declared type. Supported: images (PNG, JPEG, WebP, GIF; up to 50 MB), videos (MP4, MOV, WebM, MKV; up to 200 MB), audio (MP3, AAC, M4A, WAV, OGG, WebM; up to 50 MB).`,
    inputSchema: {
      files: z.array(z.object({
        filename: z.string().min(1).max(255).describe('File name, e.g. "hero.png". Used as the default title when attached to a library.'),
        mimeType: z.string().min(1).max(100).describe('MIME type, e.g. "image/png", "video/mp4", "audio/mpeg"'),
        size: z.number().int().positive().describe('Exact file size in bytes, e.g. from `wc -c < file`'),
      })).min(1).max(MAX_UPLOADS_PER_CALL).describe(`Files to upload (1-${MAX_UPLOADS_PER_CALL})`),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    category: 'mutate',
    // Staging is invisible to the user and expires on its own; the attach
    // tools that change libraries, projects and campaigns ask for approval.
    requiresConfirmation: false,
    mcpOnly: true,
    handler: async (userId, input) => {
      const { files } = input as { files: { filename: string; mimeType: string; size: number }[] };
      const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
      const uploads: Record<string, unknown>[] = [];
      const rejected: { index: number; filename: string; error: string }[] = [];

      for (const [index, file] of files.entries()) {
        try {
          const { upload, token } = await createStagedUpload(stagedUploadDeps, userId, file);
          const uploadUrl = appUrls.stagedUpload(upload.id, token);
          uploads.push({
            ...describeStagedUpload(upload),
            uploadUrl,
            method: 'PUT',
            curl: `curl -sS -T ${shellQuote(upload.filename)} ${shellQuote(uploadUrl)}`,
          });
        } catch (error) {
          if (!(error instanceof StagedUploadError)) throw error;
          rejected.push({ index, filename: file.filename, error: error.message });
        }
      }

      const payload = {
        uploads,
        rejected,
        message: uploads.length > 0
          ? `PUT each file to its uploadUrl (the curl command does this). A successful upload answers with status "ready". Then pass the uploadId to an attach tool.`
          : 'No upload URLs were created. Read "rejected" for the reasons.',
      };
      return { text: JSON.stringify(payload), structuredContent: payload, ...(uploads.length === 0 ? { isError: true } : {}) };
    },
  });

  // ─── get_upload ───
  tools.push({
    name: 'get_upload',
    title: 'Get Upload Status',
    description: 'Check staged uploads made with create_upload. Status is "awaiting_upload" (the file has not been PUT yet), "processing", "ready" (can be attached) or "failed" (read "error", then call create_upload again). Uploads disappear after 24 hours.',
    inputSchema: {
      uploadIds: z.array(z.string().min(1)).min(1).max(MAX_UPLOADS_PER_CALL).describe('uploadId values returned by create_upload'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    category: 'read',
    mcpOnly: true,
    handler: async (userId, input) => {
      const { uploadIds } = input as { uploadIds: string[] };
      const unique = [...new Set(uploadIds)];
      const rows = await prisma.stagedUpload.findMany({ where: { userId, id: { in: unique } } });
      const found = new Set(rows.map((row) => row.id));
      const payload = {
        uploads: rows.map(describeStagedUpload),
        notFound: unique.filter((id) => !found.has(id)),
      };
      return { text: JSON.stringify(payload), structuredContent: payload };
    },
  });

  // ─── add_files_to_library ───
  tools.push({
    name: 'add_files_to_library',
    title: 'Add Files to Library',
    description: 'Add uploaded files to an image, video or audio library as new items. Each file needs an uploadId from create_upload whose status is "ready", and its type must match the library type. The title defaults to the uploaded file name. The result carries the library "url".',
    inputSchema: {
      library_id: z.string().min(1).describe('The image, video or audio library to add the files to'),
      files: z.array(z.object({
        uploadId: z.string().min(1).describe('uploadId from create_upload'),
        title: z.string().max(500).optional().describe('Item title; defaults to the uploaded file name'),
        tags: z.array(z.string()).optional().describe('Optional tags for the item'),
      })).min(1).max(MAX_UPLOADS_PER_CALL).describe(`Files to add (1-${MAX_UPLOADS_PER_CALL})`),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    category: 'mutate',
    mcpOnly: true,
    handler: async (userId, input) => {
      const { library_id, files } = input as {
        library_id: string;
        files: { uploadId: string; title?: string; tags?: string[] }[];
      };
      const library = await repository.getLibrarySummary(userId, library_id, true);
      if (!library) return errorResult(`Library "${library_id}" not found.`);
      if (library.type !== 'image' && library.type !== 'video' && library.type !== 'audio') {
        return errorResult(`Library "${library.name}" is a ${library.type} library. Files go into image, video or audio libraries; add text with create_prompt.`);
      }

      let uploads: ReadyStagedUpload[];
      try {
        uploads = await resolveReadyStagedUploads(prisma, userId, files.map((file) => file.uploadId));
      } catch (error) {
        return stagedUploadErrorResult(error);
      }
      const mismatched = uploads.filter((upload) => upload.kind !== library.type);
      if (mismatched.length > 0) {
        return errorResult(`Library "${library.name}" holds ${library.type} files, but these uploads are not: ${mismatched.map((upload) => `${upload.id} (${upload.kind})`).join(', ')}.`);
      }

      const headroom = await assertBytesHeadroom(userId, uploads.reduce((sum, upload) => sum + Number(upload.storedSize), 0));
      if (headroom) return headroom;

      const items = [];
      for (let i = 0; i < files.length; i++) {
        const upload = uploads[i];
        const copied = await copyStagedFiles(storage, upload, newMediaBaseKey(userId, library_id));
        items.push({
          id: crypto.randomUUID(),
          content: copied.key,
          title: files[i].title?.trim() || upload.filename,
          tags: files[i].tags,
          thumbnailUrl: copied.thumbnailKey,
          optimizedUrl: copied.optimizedKey,
          size: Number(upload.size),
        });
      }
      await repository.createLibraryItemsBatch(userId, library_id, items);
      publishChange(userId, { resource: 'library', action: 'updated', id: library_id });

      const libraryTotal = (library.itemCount ?? 0) + items.length;
      const payload = {
        library_id,
        libraryUrl: appUrls.library(library_id),
        name: library.name,
        created: items.map((item, i) => ({
          id: item.id,
          title: item.title,
          uploadId: files[i].uploadId,
          storageKey: item.content,
        })),
        count: items.length,
        libraryTotal,
        message: `${items.length} file${items.length === 1 ? '' : 's'} added to "${library.name}".`,
      };
      return { text: JSON.stringify(payload), structuredContent: payload };
    },
  });

  // ─── create_posts_from_files ───
  tools.push({
    name: 'create_posts_from_files',
    title: 'Create Posts from Files',
    description: 'Create one draft post per uploaded image or video in a campaign, the same way uploading media on the campaign page does: each post gets its own copy of the file with the user\'s post watermark applied. Each file needs an uploadId from create_upload whose status is "ready". Optionally give each post its text. Posts are created as drafts; schedule them with schedule_post.',
    inputSchema: {
      campaignId: z.string().min(1).describe('The campaign to add the posts to'),
      files: z.array(z.object({
        uploadId: z.string().min(1).describe('uploadId from create_upload'),
        text: z.string().max(10000).optional().describe('Optional post text'),
      })).min(1).max(MAX_UPLOAD_POSTS_PER_CALL).describe(`One entry per post to create (1-${MAX_UPLOAD_POSTS_PER_CALL})`),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    category: 'mutate',
    mcpOnly: true,
    handler: async (userId, input) => {
      const { campaignId, files } = input as { campaignId: string; files: { uploadId: string; text?: string }[] };
      const campaign = await prisma.campaign.findFirst({ where: { id: campaignId, userId }, select: { id: true, name: true } });
      if (!campaign) return errorResult(`Campaign "${campaignId}" not found.`);

      let uploads: ReadyStagedUpload[];
      try {
        uploads = await resolveReadyStagedUploads(prisma, userId, files.map((file) => file.uploadId));
      } catch (error) {
        return stagedUploadErrorResult(error);
      }
      const audio = uploads.filter((upload) => upload.kind === 'audio');
      if (audio.length > 0) {
        return errorResult(`Campaign posts take images and videos. These uploads are audio: ${audio.map((upload) => upload.id).join(', ')}.`);
      }

      const watermark = await campaignMedia.findPostWatermarkSetting(userId);
      const safeCampaignId = campaignId.replace(/[^a-zA-Z0-9-_]/g, '_');
      const created: { postId: string; mediaId: string; uploadId: string; postUrl: string }[] = [];
      const failed: { uploadId: string; error: string }[] = [];

      for (let i = 0; i < files.length; i++) {
        const upload = uploads[i];
        try {
          const post = await campaignMedia.createImportMediaPost(
            userId,
            campaignId,
            safeCampaignId,
            {
              mediaType: upload.kind as 'image' | 'video',
              rawValue: upload.storageKey,
              thumbnailValue: upload.thumbnailKey,
              optimizedValue: upload.optimizedKey,
              rawSize: Number(upload.size),
            },
            watermark,
            files[i].text,
          );
          created.push({ ...post, uploadId: upload.id, postUrl: appUrls.campaignPost(campaignId, post.postId) });
        } catch (error: any) {
          failed.push({ uploadId: upload.id, error: error?.message || 'Failed to create the post' });
          // Later files would hit the same limit, so stop rather than fail each one.
          if (error instanceof StorageLimitError) break;
        }
      }

      if (created.length > 0) publishChange(userId, { resource: 'post', action: 'created', campaignId });

      const payload = {
        campaignId,
        campaignUrl: appUrls.campaign(campaignId),
        campaignName: campaign.name,
        created,
        failed,
        message: `${created.length} draft post${created.length === 1 ? '' : 's'} created${failed.length ? `, ${failed.length} failed` : ''}.`,
      };
      return { text: JSON.stringify(payload), structuredContent: payload, ...(created.length === 0 ? { isError: true } : {}) };
    },
  });

  // Shared helper for list_available_models and search_available_models so both
  // respect per-provider enabled/disabled models, custom variants, and Azure Foundry deployment IDs.
  async function queryAvailableModels(
    userId: string,
    params: {
      query?: string;
      providerType?: (typeof PROVIDER_TYPE_VALUES)[number];
      providerId?: string;
      category?: (typeof MODEL_CATEGORY_VALUES)[number];
      modelConfigId?: string;
      includeUnusable: boolean;
      page: number;
      limit: number;
    },
  ) {
    const {
      query,
      providerType: providerTypeFilter,
      providerId: providerIdFilter,
      category: categoryFilter,
      modelConfigId: modelConfigIdFilter,
      includeUnusable,
      page,
      limit,
    } = params;
    const normalizedQuery = query?.trim().toLowerCase();
    const savedProviders = await providerRepository.listProviders(userId);

    const providersByType = new Map<string, typeof savedProviders>();
    for (const p of savedProviders) {
      const arr = providersByType.get(p.type) ?? [];
      arr.push(p);
      providersByType.set(p.type, arr);
    }

    const usable: Array<{
      providerId: string;
      providerName: string;
      providerType: string;
      modelConfigId: string;
      modelName: string;
      modelId: string;
      category: string;
      docsUrl?: string;
      modelPageUrl?: string;
      promptLimit?: unknown;
      options?: unknown;
      loras?: ModelConfig['loras'];
      task?: ModelConfig['task'];
    }> = [];
    const unusable: Array<{
      providerType: string;
      modelConfigId: string;
      modelName: string;
      category: string;
      docsUrl?: string;
      modelPageUrl?: string;
      reason: string;
    }> = [];

    for (const instance of savedProviders) {
      for (const m of instance.models || []) {
        usable.push({
          providerId: instance.id,
          providerName: instance.name,
          providerType: instance.type,
          modelConfigId: m.id,
          modelName: m.name,
          modelId: m.modelId,
          category: m.category,
          ...(m.docsUrl ? { docsUrl: m.docsUrl } : {}),
          ...(m.modelPageUrl ? { modelPageUrl: m.modelPageUrl } : {}),
          promptLimit: m.promptLimit,
          options: m.options,
          ...(m.loras ? { loras: m.loras } : {}),
          ...(m.task ? { task: m.task } : {}),
        });
      }
    }

    if (includeUnusable) {
      for (const [providerType, models] of Object.entries(PROVIDER_MODELS_MAP)) {
        const instances = providersByType.get(providerType) ?? [];
        if (instances.length === 0) {
          for (const m of models) {
            unusable.push({
              providerType,
              modelConfigId: m.id,
              modelName: m.name,
              category: m.category,
              ...(m.docsUrl ? { docsUrl: m.docsUrl } : {}),
              ...(m.modelPageUrl ? { modelPageUrl: m.modelPageUrl } : {}),
              reason: `No saved ${providerType} provider. Add one under Settings before using this model.`,
            });
          }
          continue;
        }
        const enabledIds = new Set(instances.flatMap((inst) => (inst.models || []).map((m) => m.id)));
        for (const m of models) {
          if (!enabledIds.has(m.id)) {
            unusable.push({
              providerType,
              modelConfigId: m.id,
              modelName: m.name,
              category: m.category,
              ...(m.docsUrl ? { docsUrl: m.docsUrl } : {}),
              ...(m.modelPageUrl ? { modelPageUrl: m.modelPageUrl } : {}),
              reason: `Disabled on configured ${providerType} provider(s). Enable it in Provider settings before using.`,
            });
          }
        }
      }
    }

    let filteredUsable = usable.filter((model) =>
      (!providerTypeFilter || model.providerType === providerTypeFilter) &&
      (!providerIdFilter || model.providerId === providerIdFilter) &&
      (!categoryFilter || model.category === categoryFilter) &&
      (!modelConfigIdFilter || model.modelConfigId === modelConfigIdFilter) &&
      matchesSearchQuery(
        [
          model.providerId,
          model.providerName,
          model.providerType,
          model.modelConfigId,
          model.modelName,
          model.modelId,
          model.category,
        ],
        normalizedQuery,
      )
    );

    if (normalizedQuery) {
      filteredUsable = [...filteredUsable].sort(
        (a, b) => scoreModelMatch(b, normalizedQuery) - scoreModelMatch(a, normalizedQuery),
      );
    }

    const filteredUnusable = includeUnusable
      ? unusable.filter((model) =>
          (!providerTypeFilter || model.providerType === providerTypeFilter) &&
          (!providerIdFilter) &&
          (!categoryFilter || model.category === categoryFilter) &&
          (!modelConfigIdFilter || model.modelConfigId === modelConfigIdFilter) &&
          matchesSearchQuery(
            [
              model.providerType,
              model.modelConfigId,
              model.modelName,
              model.category,
              model.reason,
            ],
            normalizedQuery,
          )
        )
      : [];

    const usablePage = paginateItems(filteredUsable, page, limit);
    const unusablePage = paginateItems(filteredUnusable, page, limit);

    const providersSummary = savedProviders.map((provider) => {
      const counts: Record<string, number> = {};
      for (const m of provider.models || []) {
        counts[m.category] = (counts[m.category] || 0) + 1;
      }
      return {
        providerId: provider.id,
        name: provider.name,
        type: provider.type,
        enabledModelCount: (provider.models || []).length,
        countsByCategory: counts,
      };
    });

    const truncationWarning = usablePage.hasMore
      ? `Showing page ${page} of ${usablePage.pages} (${usablePage.items.length} of ${usablePage.total} enabled models). Do NOT assume a model is missing — call search_available_models(query=...) or filter by category/providerType/providerId, or request page=${usablePage.nextPage}.`
      : null;

    return {
      usableModels: usablePage.items,
      unusableModels: unusablePage.items,
      providersSummary,
      page,
      limit,
      usableTotal: usablePage.total,
      unusableTotal: unusablePage.total,
      usablePages: usablePage.pages,
      unusablePages: unusablePage.pages,
      usableHasMore: usablePage.hasMore,
      unusableHasMore: includeUnusable ? unusablePage.hasMore : false,
      nextUsablePage: usablePage.nextPage,
      nextUnusablePage: includeUnusable ? unusablePage.nextPage : null,
      truncationWarning,
      appliedFilters: {
        query: query?.trim() || null,
        providerType: providerTypeFilter ?? null,
        providerId: providerIdFilter ?? null,
        category: categoryFilter ?? null,
        modelConfigId: modelConfigIdFilter ?? null,
        includeUnusable,
      },
      civitaiAccounts: savedProviders
        .filter((provider) => provider.type === 'Civitai')
        .map((provider) => ({ providerId: provider.id, name: provider.name })),
      note: 'Pass providerId and modelConfigId from a usableModels entry directly to create_project_with_workflow. For a specific model or family (e.g. "sora", "flux", "claude", "mai-image"), prefer search_available_models(query=...) so large catalogs are never missed due to pagination. For a Civitai project (type "civitai") pass a civitaiAccounts providerId and no modelConfigId; its checkpoint and LoRAs are workflow items. A model with "task": "upscale" enlarges one image or video per job and takes no prompt: give the project one image (or video) item, and pick the scale, such as 4x or 4K, with quality (or resolution).',
    };
  }

  // ─── search_available_models ───
  tools.push({
    name: 'search_available_models',
    title: 'Search Available Models',
    description: 'Search across ALL enabled AI models on the user’s configured providers by name, model ID, deployment ID, provider name/type, or category (multi-word, punctuation-tolerant, ranked), returning each model’s docsUrl (and modelPageUrl when available). ALWAYS use this when looking for a specific model or family instead of paging through list_available_models.',
    inputSchema: {
      query: z.string().min(1).describe('Search keywords (e.g. "sora", "mai image", "azure claude", "flux 2 pro", "seedream", "tts"). Multi-word queries match across provider and model fields.'),
      category: z.enum(MODEL_CATEGORY_VALUES).optional().describe('Optional exact model category filter (text, image, video, audio)'),
      providerType: z.enum(PROVIDER_TYPE_VALUES).optional().describe('Optional exact provider type filter'),
      providerId: z.string().optional().describe('Optional exact saved provider ID filter'),
      includeUnusable: z.boolean().default(false).describe('Also search disabled or unconfigured catalog models so you can tell the user which model needs to be enabled or which provider to add.'),
      limit: z.number().int().min(1).max(100).default(25).describe('Maximum results to return (default 25, max 100)'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    category: 'read',
    handler: async (userId, input) => {
      const { query, category, providerType, providerId, includeUnusable, limit } = input as {
        query: string;
        category?: (typeof MODEL_CATEGORY_VALUES)[number];
        providerType?: (typeof PROVIDER_TYPE_VALUES)[number];
        providerId?: string;
        includeUnusable: boolean;
        limit: number;
      };
      const payload = await queryAvailableModels(userId, {
        query,
        category,
        providerType,
        providerId,
        includeUnusable,
        page: 1,
        limit,
      });
      return { text: JSON.stringify(payload, null, 2) };
    },
  });

  // ─── list_available_models ───
  tools.push({
    name: 'list_available_models',
    title: 'List Available Models',
    description: 'List AI models the user can actually invoke, as pre-joined (providerId, modelConfigId) tuples with each model’s docsUrl (and modelPageUrl when available), plus a summary of all configured providers. Supports search, filtering, and pagination to keep responses bounded. When looking for a specific model, pass query (or call search_available_models) — do NOT assume a model is missing if usableHasMore is true.',
    inputSchema: {
      query: z.string().min(1).optional().describe('Optional multi-word text search across provider name/type, model name/id, category, and config id'),
      providerType: z.enum(PROVIDER_TYPE_VALUES).optional().describe('Optional exact provider type filter'),
      providerId: z.string().optional().describe('Optional exact saved provider ID filter'),
      category: z.enum(MODEL_CATEGORY_VALUES).optional().describe('Optional exact model category filter'),
      modelConfigId: z.string().optional().describe('Optional exact model config ID filter'),
      includeUnusable: z.boolean().default(false).describe('Include disabled or unconfigured catalog models. Disabled by default to keep responses smaller.'),
      page: z.number().int().min(1).default(1).describe('Page number for paginated results (default 1)'),
      limit: z.number().int().min(1).max(100).default(25).describe('Maximum results per page for each result bucket (default 25)'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    category: 'read',
    handler: async (userId, input) => {
      const payload = await queryAvailableModels(userId, input as {
        query?: string;
        providerType?: (typeof PROVIDER_TYPE_VALUES)[number];
        providerId?: string;
        category?: (typeof MODEL_CATEGORY_VALUES)[number];
        modelConfigId?: string;
        includeUnusable: boolean;
        page: number;
        limit: number;
      });
      return { text: JSON.stringify(payload, null, 2) };
    },
  });

  // ─── list_providers ───
  tools.push({
    name: 'list_providers',
    title: 'List Providers',
    description: 'List the user’s configured AI providers (non-secret metadata only: ID, name, type, apiUrl, concurrency, hasKey, hasSecret, enabledModelCount, modelSettings, customModels, and UI links). Never returns API keys or secrets.',
    inputSchema: {
      providerType: z.enum(PROVIDER_TYPE_VALUES).optional().describe('Optional exact provider type filter'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    category: 'read',
    handler: async (userId, input) => {
      const { providerType } = input as { providerType?: (typeof PROVIDER_TYPE_VALUES)[number] };
      const providers = await providerRepository.listProviders(userId);
      const filtered = providerType ? providers.filter((p) => p.type === providerType) : providers;
      return {
        text: JSON.stringify(
          {
            providers: filtered.map((p) => ({
              providerId: p.id,
              name: p.name,
              type: p.type,
              apiUrl: p.apiUrl ?? null,
              concurrency: p.concurrency,
              hasKey: p.hasKey,
              hasSecret: Boolean(p.hasSecret),
              enabledModelCount: p.models.length,
              catalogModelCount: p.type === 'RemixRunner' ? p.models.length : (PROVIDER_MODELS_MAP[p.type] || []).length,
              manualModelActivation: isManualModelActivationProvider(p.type),
              modelSettings: p.modelSettings ?? {},
              customModels: p.customModels ?? [],
              profileUrl: `/provider/${p.id}`,
              editUrl: `/provider/${p.id}/edit`,
            })),
            total: filtered.length,
          },
          null,
          2,
        ),
      };
    },
  });

  const providerCustomModelSchema = z.object({
    customName: z.string().min(1).describe('Display name shown in the model picker'),
    customModelId: z.string().min(1).describe('API model ID sent to the provider'),
    baseModelId: z.string().min(1).describe('Base catalog ModelConfig.id to inherit options from'),
  });

  const providerModelOverrideSchema = z.object({
    enabled: z.boolean().describe('Whether this model is enabled on the provider'),
    deploymentId: z.string().min(1).optional().describe('Deployment ID / name (required when enabling a model on AzureFoundry)'),
  });

  function validateAgentCustomModels(
    raw: CustomModelAlias[] | undefined,
    providerType: ProviderType,
  ): { customModels?: CustomModelAlias[]; error?: string } {
    if (raw === undefined) return {};
    const baseModelIds = new Set((PROVIDER_MODELS_MAP[providerType] || []).map((m) => m.id));
    const cleaned: CustomModelAlias[] = [];
    for (const item of raw) {
      const customName = item.customName.trim();
      const customModelId = item.customModelId.trim();
      if (!customName || !customModelId) {
        return { error: 'Each custom model requires a non-empty customName and customModelId.' };
      }
      if (!baseModelIds.has(item.baseModelId)) {
        return { error: `Unknown baseModelId "${item.baseModelId}" for provider type "${providerType}".` };
      }
      cleaned.push({ customName, customModelId, baseModelId: item.baseModelId });
    }
    return { customModels: cleaned };
  }

  function validateAgentModelSettings(
    raw: ProviderModelSettings | undefined,
    providerType: ProviderType,
    customModels: CustomModelAlias[],
  ): { modelSettings?: ProviderModelSettings; error?: string } {
    if (raw === undefined) return {};
    const parsed = parseProviderModelSettings(raw);
    const validIds = new Set<string>([
      ...(PROVIDER_MODELS_MAP[providerType] || []).map((m) => m.id),
      ...resolveCustomModels(providerType, customModels).map((m) => m.id),
    ]);
    const requiresDeploymentId = isDeploymentIdRequiredProvider(providerType);
    const sanitized: ProviderModelSettings = {};
    for (const [modelConfigId, override] of Object.entries(parsed)) {
      if (!validIds.has(modelConfigId)) {
        return {
          error: `Unknown modelConfigId "${modelConfigId}" for provider type "${providerType}". Call search_available_models(query=..., providerType="${providerType}", includeUnusable=true) to see valid catalog IDs.`,
        };
      }
      if (requiresDeploymentId && override.enabled && !override.deploymentId?.trim()) {
        return {
          error: `deploymentId is required when enabling model "${modelConfigId}" on ${providerType}.`,
        };
      }
      sanitized[modelConfigId] = override;
    }
    return { modelSettings: sanitized };
  }

  // ─── create_provider ───
  tools.push({
    name: 'create_provider',
    title: 'Create Provider (Keyless)',
    description: 'Create a new AI provider configuration WITHOUT secrets (name, type, optional apiUrl/endpoint, concurrency, modelSettings, customModels). API keys and secrets are never accepted by agent tools; after creation, direct the user to the returned editUrl (/provider/<id>/edit) to verify settings and enter their API key.',
    inputSchema: {
      name: z.string().min(1).max(120).describe('Display name for this provider (e.g. "Azure Foundry Prod")'),
      type: z.enum(PROVIDER_TYPE_VALUES).describe('Provider service type (e.g. "AzureFoundry", "OpenAI", "GoogleAI")'),
      apiUrl: z.string().url().optional().describe('Resource endpoint / custom base URL. Required for AzureFoundry (e.g. "https://<resource>.services.ai.azure.com").'),
      concurrency: z.number().int().min(1).max(1000).default(1).describe('Max parallel generation jobs (default 1)'),
      modelSettings: z.record(z.string(), providerModelOverrideSchema).optional().describe('Optional per-model enable/disable map keyed by catalog modelConfigId. For AzureFoundry, every enabled model must include its deploymentId.'),
      customModels: z.array(providerCustomModelSchema).optional().describe('Optional custom model variants inheriting options from a base catalog model'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    category: 'mutate',
    requiresConfirmation: true,
    handler: async (userId, input) => {
      const {
        name,
        type,
        apiUrl,
        concurrency,
        modelSettings: rawModelSettings,
        customModels: rawCustomModels,
      } = input as {
        name: string;
        type: ProviderType;
        apiUrl?: string;
        concurrency: number;
        modelSettings?: ProviderModelSettings;
        customModels?: CustomModelAlias[];
      };

      const trimmedName = name.trim();
      if (!trimmedName) {
        return { text: JSON.stringify({ error: 'name is required.' }), isError: true };
      }

      if (type === 'RemixRunner') {
        return { text: JSON.stringify({ error: 'Remix Runner needs no provider setup. The user adds a runner in Connected apps, on the Runners tab (/connected-apps?tab=runners), which creates the provider.' }), isError: true };
      }

      const trimmedUrl = apiUrl?.trim() || undefined;
      if (type === 'AzureFoundry' && !trimmedUrl) {
        return { text: JSON.stringify({ error: 'apiUrl (Azure Foundry resource endpoint) is required for AzureFoundry.' }), isError: true };
      }

      let safeApiUrl: string | undefined;
      try {
        safeApiUrl = assertSafeProviderApiUrl(type, trimmedUrl);
      } catch (e: any) {
        return { text: JSON.stringify({ error: e?.message || 'Invalid apiUrl' }), isError: true };
      }

      const { customModels, error: customErr } = validateAgentCustomModels(rawCustomModels, type);
      if (customErr) return { text: JSON.stringify({ error: customErr }), isError: true };

      const { modelSettings, error: settingsErr } = validateAgentModelSettings(rawModelSettings, type, customModels || []);
      if (settingsErr) return { text: JSON.stringify({ error: settingsErr }), isError: true };

      const id = crypto.randomUUID();
      await providerRepository.createProvider(userId, {
        id,
        name: trimmedName,
        type,
        apiUrl: safeApiUrl,
        concurrency: Math.max(1, Math.floor(concurrency || 1)),
        customModels,
        modelSettings,
      });

      const created = await providerRepository.getPublicProvider(userId, id);
      return {
        text: JSON.stringify(
          {
            providerId: id,
            name: created?.name ?? trimmedName,
            type,
            apiUrl: created?.apiUrl ?? safeApiUrl ?? null,
            concurrency: created?.concurrency ?? concurrency,
            hasKey: false,
            enabledModelCount: created?.models.length ?? 0,
            modelSettings: created?.modelSettings ?? {},
            profileUrl: `/provider/${id}`,
            editUrl: `/provider/${id}/edit`,
            nextStep: `Provider created without credentials. Open /provider/${id}/edit in Remix Studio to verify the configuration and enter your API key.`,
          },
          null,
          2,
        ),
      };
    },
  });

  // ─── update_provider ───
  tools.push({
    name: 'update_provider',
    title: 'Update Provider (Non-Secret Settings)',
    description: 'Update non-secret provider settings: name, concurrency, modelSettings (enable/disable models and Azure Foundry deployment IDs — merged with existing settings by default), and customModels. Credentials are never accepted or modified. For security, apiUrl can ONLY be changed while the provider has no stored credentials (hasKey=false).',
    inputSchema: {
      providerId: z.string().min(1).describe('Saved provider ID (from list_providers)'),
      name: z.string().min(1).max(120).optional().describe('New display name'),
      apiUrl: z.string().url().nullable().optional().describe('New resource endpoint / base URL (null to clear). Rejected if the provider already has stored credentials.'),
      concurrency: z.number().int().min(1).max(1000).optional().describe('New max parallel generation jobs'),
      modelSettings: z.record(z.string(), providerModelOverrideSchema).optional().describe('Per-model enable/disable and deploymentId overrides keyed by catalog modelConfigId. Merged into existing settings unless replaceModelSettings is true.'),
      replaceModelSettings: z.boolean().default(false).describe('When true, replaces the entire modelSettings map instead of merging (default false).'),
      customModels: z.array(providerCustomModelSchema).optional().describe('Replace custom model variants for this provider'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    category: 'mutate',
    requiresConfirmation: true,
    handler: async (userId, input) => {
      const {
        providerId,
        name,
        apiUrl,
        concurrency,
        modelSettings: rawModelSettings,
        replaceModelSettings,
        customModels: rawCustomModels,
      } = input as {
        providerId: string;
        name?: string;
        apiUrl?: string | null;
        concurrency?: number;
        modelSettings?: ProviderModelSettings;
        replaceModelSettings: boolean;
        customModels?: CustomModelAlias[];
      };

      const existing = await providerRepository.getProvider(userId, providerId);
      if (!existing) {
        return { text: JSON.stringify({ error: `Provider "${providerId}" not found.` }), isError: true };
      }

      const providerType = existing.type as ProviderType;
      if (providerType === 'RemixRunner' && [apiUrl, concurrency, rawModelSettings, rawCustomModels].some((value) => value !== undefined)) {
        return { text: JSON.stringify({ error: 'Only the name of a Remix Runner provider can be changed. Its models come from the user\'s runners.' }), isError: true };
      }
      const hasStoredCredentials = Boolean(existing.apiKeyEncrypted) || Boolean(existing.apiSecretEncrypted);

      // Security guardrail: never allow an agent to redirect apiUrl on an already-keyed provider.
      if (apiUrl !== undefined && hasStoredCredentials) {
        return {
          text: JSON.stringify({
            error: `Cannot change apiUrl on provider "${existing.name}" because it already has stored credentials. Edit the endpoint manually in the UI at /provider/${providerId}/edit.`,
          }),
          isError: true,
        };
      }

      const updates: {
        name?: string;
        apiUrl?: string | null;
        concurrency?: number;
        customModels?: CustomModelAlias[];
        modelSettings?: ProviderModelSettings;
      } = {};

      if (name !== undefined) {
        const trimmedName = name.trim();
        if (!trimmedName) return { text: JSON.stringify({ error: 'name cannot be empty.' }), isError: true };
        updates.name = trimmedName;
      }

      if (apiUrl !== undefined) {
        if (apiUrl === null) {
          if (providerType === 'AzureFoundry') {
            return { text: JSON.stringify({ error: 'apiUrl cannot be cleared on an AzureFoundry provider.' }), isError: true };
          }
          updates.apiUrl = null;
        } else {
          try {
            updates.apiUrl = assertSafeProviderApiUrl(providerType, apiUrl.trim()) ?? null;
          } catch (e: any) {
            return { text: JSON.stringify({ error: e?.message || 'Invalid apiUrl' }), isError: true };
          }
        }
      }

      if (concurrency !== undefined) {
        updates.concurrency = Math.max(1, Math.floor(concurrency));
      }

      const existingCustomModels: CustomModelAlias[] = Array.isArray(existing.models) ? existing.models : [];
      if (rawCustomModels !== undefined) {
        const { customModels, error: customErr } = validateAgentCustomModels(rawCustomModels, providerType);
        if (customErr) return { text: JSON.stringify({ error: customErr }), isError: true };
        updates.customModels = customModels;
      }

      if (rawModelSettings !== undefined) {
        const effectiveCustomModels = updates.customModels ?? existingCustomModels;
        const { modelSettings: validatedPatch, error: settingsErr } = validateAgentModelSettings(
          rawModelSettings,
          providerType,
          effectiveCustomModels,
        );
        if (settingsErr) return { text: JSON.stringify({ error: settingsErr }), isError: true };
        const existingSettings = parseProviderModelSettings(existing.modelSettings);
        updates.modelSettings = replaceModelSettings
          ? (validatedPatch ?? {})
          : { ...existingSettings, ...(validatedPatch ?? {}) };
      }

      await providerRepository.updateProvider(userId, providerId, updates);
      const updated = await providerRepository.getPublicProvider(userId, providerId);
      return {
        text: JSON.stringify(
          {
            providerId,
            name: updated?.name ?? existing.name,
            type: providerType,
            apiUrl: updated?.apiUrl ?? null,
            concurrency: updated?.concurrency ?? existing.concurrency,
            hasKey: Boolean(updated?.hasKey),
            hasSecret: Boolean(updated?.hasSecret),
            enabledModelCount: updated?.models.length ?? 0,
            modelSettings: updated?.modelSettings ?? {},
            customModels: updated?.customModels ?? [],
            profileUrl: `/provider/${providerId}`,
            editUrl: `/provider/${providerId}/edit`,
          },
          null,
          2,
        ),
      };
    },
  });

  // ─── list_libraries ───
  tools.push({
    name: 'list_libraries',
    title: 'List Libraries',
    description: 'List libraries (text, image, audio, video) for the authenticated user. Returns library id, name, description, type, item count, and a "url" that opens the library in Remix Studio — show that url when presenting a library to the user. Use the library id as libraryId when composing workflow items of type *_from_library or *_library. Libraries the user has hidden from AI agents are not listed.',
    inputSchema: {
      query: z.string().optional().describe('Optional: search libraries by name (case-insensitive)'),
      type: z.enum(['text', 'image', 'audio', 'video']).optional().describe('Optional: filter by library type'),
      page: z.number().int().min(1).default(1).describe('Page number (default 1)'),
      limit: z.number().int().min(1).max(100).default(50).describe('Items per page (default 50)'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    category: 'read',
    handler: async (userId, input) => {
      const { query, type, page, limit } = input as {
        query?: string;
        type?: 'text' | 'image' | 'audio' | 'video';
        page: number;
        limit: number;
      };
      const result = await repository.getUserLibraries(userId, page, limit, query, false, type as any, false, true);
      const libraries = result.items.map((lib) => ({
        id: lib.id,
        url: appUrls.library(lib.id),
        name: lib.name,
        description: lib.description ?? null,
        type: lib.type,
        itemCount: lib.itemCount ?? 0,
      }));
      return {
        text: JSON.stringify({
          libraries,
          total: result.total,
          page: result.page,
          pages: result.pages,
          ...paginationHints(result.page, result.pages),
        }, null, 2),
      };
    },
  });

  // ─── get_library_items ───
  tools.push({
    name: 'get_library_items',
    title: 'Get Library Items',
    description: `Browse items inside a specific library (any type: text, image, audio, video). Returns each item's id, title, tags, and either "text" (for text libraries) or "storageKey" (for image/audio/video libraries). Long text is truncated; full length is reported.

Field semantics:
- Text libraries: use item.text as the "value" of a "text" workflow item.
- Image/audio/video libraries: use item.storageKey as the "value" of the matching workflow item type to pin a specific file.

Use this tool to find an item by name/title before composing a workflow. Combine with list_libraries to first discover the libraryId. The response also carries "libraryUrl", the link that opens this library in Remix Studio — surface it when telling the user about the library.`,
    inputSchema: {
      library_id: z.string().describe('The library ID to browse (from list_libraries)'),
      query: z.string().optional().describe('Optional: filter items by title/name (case-insensitive substring match)'),
      tags: z.array(z.string()).optional().describe('Optional: filter by tags (items must contain ALL specified tags)'),
      page: z.number().int().min(1).default(1).describe('Page number (default 1)'),
      limit: z.number().int().min(1).max(100).default(25).describe('Items per page (default 25)'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    category: 'read',
    handler: async (userId, input) => {
      const { library_id, query, tags, page, limit } = input as {
        library_id: string;
        query?: string;
        tags?: string[];
        page: number;
        limit: number;
      };
      const library = await repository.getLibrarySummary(userId, library_id);
      if (!library) {
        return {
          text: JSON.stringify({ error: 'Library not found' }),
          isError: true,
        };
      }

      const result = await repository.getLibraryItemsPaginated(userId, library_id, page, limit, query, tags);
      const isText = library.type === 'text';
      const items = result.items.map((item) => {
        const rawContent = item.content ?? '';
        if (isText) {
          const preview = truncateContent(rawContent);
          return {
            id: item.id,
            title: item.title ?? null,
            text: preview.text,
            textTruncated: preview.truncated,
            textLength: preview.originalLength,
            tags: item.tags ?? [],
            thumbnailUrl: item.thumbnailUrl ?? null,
          };
        }
        return {
          id: item.id,
          title: item.title ?? null,
          storageKey: rawContent,
          tags: item.tags ?? [],
          thumbnailUrl: item.thumbnailUrl ?? null,
        };
      });

      const response = {
        libraryId: library_id,
        libraryUrl: appUrls.library(library_id),
        libraryName: library.name,
        libraryDescription: library.description ?? null,
        libraryType: library.type,
        items,
        total: result.total,
        page: result.page,
        pages: result.pages,
        ...paginationHints(result.page, result.pages),
        hint: isText
          ? 'Use item.text as the "value" of a "text" workflow item.'
          : `Use item.storageKey as the "value" of an "${library.type}" workflow item to pin this specific file.`,
      };
      return {
        text: JSON.stringify(response, null, 2),
        structuredContent: response,
      };
    },
  });

  // ─── get_library_item ───
  tools.push({
    name: 'get_library_item',
    title: 'Get Library Item',
    description: `Read one library item by id. Returns the same fields as an item from get_library_items — id, title, tags, and either the full "text" (text libraries, never truncated) or "storageKey" (image/audio/video libraries) — plus the library's id, name, type and "libraryUrl".

Use this when you already have the item id, such as from a pasted \`library:<libraryId>/item:<itemId>\` reference, instead of paging through get_library_items or searching.`,
    inputSchema: {
      library_id: z.string().min(1).describe('The library that holds the item'),
      item_id: z.string().min(1).describe('The library item to read'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    category: 'read',
    handler: async (userId, input) => {
      const { library_id, item_id } = input as { library_id: string; item_id: string };

      const library = await repository.getLibrarySummary(userId, library_id);
      if (!library) return errorResult(`Library "${library_id}" not found.`);

      const [item] = await repository.getLibraryItemsByIds(userId, library_id, [item_id]);
      if (!item) return errorResult(`Library item "${item_id}" not found in library "${library_id}".`);

      const isText = library.type === 'text';
      const rawContent = item.content ?? '';
      const response = {
        libraryId: library_id,
        libraryUrl: appUrls.library(library_id),
        libraryName: library.name,
        libraryDescription: library.description ?? null,
        libraryType: library.type,
        item: isText
          ? {
            id: item.id,
            title: item.title ?? null,
            text: rawContent,
            textLength: rawContent.length,
            tags: item.tags ?? [],
            thumbnailUrl: item.thumbnailUrl ?? null,
          }
          : {
            id: item.id,
            title: item.title ?? null,
            storageKey: rawContent,
            tags: item.tags ?? [],
            thumbnailUrl: item.thumbnailUrl ?? null,
          },
        hint: isText
          ? 'Use item.text as the "value" of a "text" workflow item.'
          : `Use item.storageKey as the "value" of an "${library.type}" workflow item to pin this specific file.`,
      };
      return {
        text: JSON.stringify(response, null, 2),
        structuredContent: response,
      };
    },
  });

  // ─── get_project ───
  tools.push({
    name: 'get_project',
    title: 'Get Project',
    description: 'Read one project, including its current workflow, the "url" that opens it in Remix Studio (show that url when presenting the project), and its active model’s modelDocsUrl / modelPageUrl when available. Always call this to fetch the latest workflow immediately before update_project when changing workflowItems — even if you read the project earlier in the conversation — so unchanged workflow items can be carried forward from the current state and not from a stale copy.',
    inputSchema: {
      projectId: z.string().describe('The project ID to inspect'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    category: 'read',
    handler: async (userId, input) => {
      const { projectId } = input as { projectId: string };
      const project = await repository.getProject(userId, projectId);
      if (!project) {
        return {
          text: JSON.stringify({ error: `Project "${projectId}" not found.` }),
          isError: true,
        };
      }

      const [{ steps: workflowItems, workflowHash }, counts] = await Promise.all([
        readProjectWorkflowSteps(userId, projectId),
        readProjectCounts(userId, projectId),
      ]);
      const projectModel = project.modelConfigId ? findCatalogModel(project.modelConfigId) : undefined;
      const response: ProjectViewResult & Record<string, unknown> = {
        action: 'read',
        ...projectViewFields(project),
        providerId: project.providerId ?? null,
        modelDocsUrl: projectModel?.docsUrl ?? null,
        modelPageUrl: projectModel?.modelPageUrl ?? null,
        shuffle: project.shuffle ?? null,
        prefix: project.prefix ?? null,
        systemPrompt: project.systemPrompt ?? null,
        temperature: project.temperature ?? null,
        maxTokens: project.maxTokens ?? null,
        sound: project.sound ?? null,
        singleFrame: project.singleFrame ?? null,
        ...(project.type === 'civitai' ? { civitaiSettings: civitaiConfigToSettings(project.civitaiConfig) } : {}),
        workflowItemCount: workflowItems.length,
        workflowItems,
        workflowHash,
        workflowUpdateWarning:
          'update_project replaces the whole workflow when workflowItems is provided. Build the replacement list from THESE freshly fetched workflowItems (not an earlier copy), include every existing item you want to keep, in order, and omit only items the user explicitly asked to remove. Pass this workflowHash with it: the update is refused if the workflow changed since.',
        counts,
        noteCount: project.noteCount ?? 0,
        notesUrl: appUrls.projectNotes(project.id),
      };

      return {
        text: JSON.stringify(response, null, 2),
        structuredContent: response,
      };
    },
  });

  // ─── create_project_with_workflow ───

  tools.push({
    name: 'create_project_with_workflow',
    title: 'Create Project with Workflow',
    description: `Create a new project with a preset workflow. The result carries the project "url" — show it to the user so they can open the new project.

Workflow item types:
- "text": static prompt text. Requires "value" with the text content. To use a specific item from a text library, first call get_library_items and pass the returned item.text as "value".
- "library": generic library reference (runtime uses the referenced library's type). Requires "libraryId".
- "text_from_library" / "text_library": reference a text library (runtime picks random items). Requires "libraryId".
- "image": image context slot. Leave "value" empty for a blank placeholder, set "value" to item.storageKey from get_library_items to pin a specific image file, or set "uploadId" to pin a file uploaded with create_upload.
- "image_from_library" / "image_library": reference an image library (runtime picks randomly). Requires "libraryId".
- "audio": audio context slot. Leave "value" empty, set "value" to item.storageKey from get_library_items to pin a specific audio file, or set "uploadId" to pin an uploaded file.
- "audio_from_library" / "audio_library": reference an audio library. Requires "libraryId".
- "video": video context slot. Leave "value" empty, set "value" to item.storageKey from get_library_items to pin a specific video file, or set "uploadId" to pin an uploaded file.
- "video_from_library" / "video_library": reference a video library. Requires "libraryId".
- "runner_lora": a LoRA for a style, character or object, for a Remix Runner model whose list_available_models entry has "loras". "loras" lists one or more of those by key (with "strength"), one per job; every enabled runner_lora item applies, up to the model's "max". Put the LoRA's "trigger" words in the prompt text.

Civitai projects (type "civitai") generate on Civitai with any checkpoint and LoRA from its catalog. Set providerId to a Civitai provider (list_available_models → civitaiAccounts), leave modelConfigId out, and put settings in civitaiSettings. They make images, or videos with civitaiSettings.mediaType "video" (fixed once the project has jobs or results). Their workflow also takes:
- "checkpoint": images only; exactly one; "models" lists one or more checkpoints (Civitai link or AIR), one per job. A video's engine (civitaiSettings.video.engine) brings its own model.
- "lora": any number; each lists one or more LoRAs (or, for images, embeddings) in "models" (with "strength"), one per job; every enabled LoRA item applies. Video engines take LoRAs made for them, up to their limit.
- "negative_text" / "negative_text_library": text or a text library that goes to the negative prompt instead of the prompt.
- "image" / "image_library": images: the source for image-to-image (the first image is used). Videos: the start frame (first image) and, with Wan 2.7 and 3.0, the end frame (second image).

Recommended workflow:
1. Call list_available_models → pick one usableModels entry (copy providerId + modelConfigId verbatim).
2. Call list_libraries → discover libraries.
3. Call get_library_items(libraryId) → find items by name.
4. Present the full plan to the user before creating the project.`,
    inputSchema: {
      name: z.string().min(1).max(256).describe('Project display name'),
      description: z.string().max(2000).optional().describe('Optional project description explaining what it does, generates, or how it should be used'),
      groupId: z.string().optional().describe('Optional project group ID to assign the new project to'),
      type: z.enum(['image', 'text', 'video', 'audio', 'civitai']).describe('Project generation type'),
      providerId: z.string().optional().describe('Saved provider ID (from list_available_models usableModels[].providerId)'),
      modelConfigId: z.string().optional().describe('Model config ID (from list_available_models usableModels[].modelConfigId)'),
      aspectRatio: z.string().optional().describe('Aspect ratio (e.g. "16:9", "1:1") — available options depend on the selected model'),
      quality: z.string().optional().describe('Quality level — available options depend on the selected model'),
      format: z.enum(['png', 'jpeg', 'webp']).optional().describe('Output image format (png, jpeg, webp)'),
      shuffle: z.boolean().optional().describe('Shuffle workflow text items on each generation run'),
      prefix: z.string().optional().describe('Text prefix prepended to every generated prompt'),
      systemPrompt: z.string().optional().describe("For text projects, the system prompt. For audio projects, the audio settings as JSON: speech {\"kind\":\"remix-audio-tts\",\"mode\":\"single\"|\"multi\",\"speakers\":[{\"name\",\"voice\"}],\"delivery\":\"read\"|\"respond\"}; music {\"kind\":\"remix-audio-music\",\"mode\":\"with-lyrics\"|\"instrumental\"}; Models with voiceCatalog \"gemini-prebuilt\" take any Gemini prebuilt voice name as its lowercase catalog ID (for example kore or puck)."),
      temperature: z.number().min(0).max(2).optional().describe('Generation temperature (0–2; Claude max is 1.0)'),
      maxTokens: z.number().int().optional().describe('Max output tokens for text projects'),
      duration: z.number().int().optional().describe('Video duration in seconds'),
      resolution: z.string().optional().describe('Video resolution (e.g. "720p", "1080p")'),
      sound: z.enum(['on', 'off']).optional().describe('Sound for video generation'),
      singleFrame: z.enum(['start', 'end']).optional().describe('For a start and end frame model: which frame a single image is'),
      civitaiSettings: CIVITAI_SETTINGS_SCHEMA,
      workflowItems: z.array(z.object({
        itemType: z.enum(WORKFLOW_ITEM_TYPES).describe('Workflow item type'),
        value: z.string().optional().describe('For "text": the prompt text. For "image"/"audio"/"video": leave empty for a blank slot, or set to item.storageKey from get_library_items to pin a specific file.'),
        models: CIVITAI_MODELS_SCHEMA,
        loras: RUNNER_LORAS_SCHEMA,
        uploadId: z.string().min(1).optional().describe('For "image"/"audio"/"video": a ready upload from create_upload to pin. The server copies it into the project; leave value empty.'),
        libraryId: z.string().optional().describe('Library ID (required for "library", *_from_library, and *_library types)'),
        selectedTags: z.array(z.string()).optional().describe('Optional tag filter applied when picking items from the library'),
      })).min(1).max(200).describe('Ordered list of workflow items (1–200)'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    category: 'mutate',
    handler: async (userId, input) => {
      const {
        name, description, groupId, type, providerId, modelConfigId, aspectRatio, quality, format, shuffle, prefix,
        systemPrompt, temperature, maxTokens, duration, resolution, sound, singleFrame, workflowItems, civitaiSettings,
      } = input as {
        name: string;
        description?: string;
        groupId?: string;
        type: 'image' | 'text' | 'video' | 'audio' | 'civitai';
        civitaiSettings?: CivitaiSettingsInput;
        providerId?: string;
        modelConfigId?: string;
        aspectRatio?: string;
        quality?: string;
        format?: 'png' | 'jpeg' | 'webp';
        shuffle?: boolean;
        prefix?: string;
        systemPrompt?: string;
        temperature?: number;
        maxTokens?: number;
        duration?: number;
        resolution?: string;
        sound?: 'on' | 'off';
        singleFrame?: 'start' | 'end';
        workflowItems: {
          itemType: (typeof WORKFLOW_ITEM_TYPES)[number];
          value?: string;
          uploadId?: string;
          libraryId?: string;
          selectedTags?: string[];
          models?: { ref: string; strength?: number }[];
          loras?: { key: string; strength?: number }[];
        }[];
      };

      if (type === 'civitai' && modelConfigId) {
        return { text: JSON.stringify({ error: 'Civitai projects take no modelConfigId: their checkpoint and LoRAs are "checkpoint" and "lora" workflow items.' }), isError: true };
      }

      // ─── Validate provider/model pairing ───
      let providerRecord: Awaited<ReturnType<ProviderRepository['getPublicProvider']>> | null = null;
      if (providerId) {
        providerRecord = await providerRepository.getPublicProvider(userId, providerId);
        if (!providerRecord) {
          return {
            text: JSON.stringify({ error: `providerId "${providerId}" not found for this user.` }),
            isError: true,
          };
        }
      }

      let modelMeta: { id: string; name: string; category: string; providerType: string } | null = null;
      if (modelConfigId) {
        if (providerRecord) {
          const enabledMatch = getProviderRecordModels(providerRecord).find((m) => m.id === modelConfigId);
          if (enabledMatch) {
            modelMeta = { id: enabledMatch.id, name: enabledMatch.name, category: enabledMatch.category, providerType: providerRecord.type };
          }
        }
        if (!modelMeta) {
          for (const [providerType, models] of Object.entries(PROVIDER_MODELS_MAP)) {
            const match = models.find((m) => m.id === modelConfigId);
            if (match) {
              if (providerRecord && providerRecord.type === providerType) {
                return {
                  text: JSON.stringify({
                    error: `Model "${match.name}" (${modelConfigId}) is disabled on provider "${providerRecord.name}". Enable it in Provider settings first.`,
                  }),
                  isError: true,
                };
              }
              modelMeta = { id: match.id, name: match.name, category: match.category, providerType };
              break;
            }
          }
        }
        if (!modelMeta) {
          return {
            text: JSON.stringify({ error: `modelConfigId "${modelConfigId}" not found in the catalog. Call search_available_models or list_available_models to see valid IDs.` }),
            isError: true,
          };
        }
      }

      if (providerRecord && modelMeta && providerRecord.type !== modelMeta.providerType) {
        return {
          text: JSON.stringify({
            error: `Provider/model mismatch: provider "${providerRecord.name}" is type "${providerRecord.type}" but model "${modelMeta.name}" requires a "${modelMeta.providerType}" provider. Call list_available_models for valid pairings.`,
          }),
          isError: true,
        };
      }

      if (providerRecord && (type === 'civitai') !== (providerRecord.type === 'Civitai')) {
        return {
          text: JSON.stringify({
            error: type === 'civitai'
              ? `Civitai projects need a Civitai provider; "${providerRecord.name}" is "${providerRecord.type}".`
              : `A Civitai provider only serves Civitai projects (type "civitai").`,
          }),
          isError: true,
        };
      }

      if (modelMeta && modelMeta.category !== type) {
        return {
          text: JSON.stringify({
            error: `Project type "${type}" does not match model category "${modelMeta.category}". Pick a model whose category equals the project type.`,
          }),
          isError: true,
        };
      }

      const optionError = unsupportedOptionError(
        modelConfigId ? findProviderModel(providerRecord, modelConfigId) : undefined,
        { aspectRatio, quality, resolution },
      );
      if (optionError) {
        return { text: JSON.stringify({ error: optionError }), isError: true };
      }

      // ─── Validate *_library items supply a libraryId ───
      for (let i = 0; i < workflowItems.length; i++) {
        const item = workflowItems[i];
        const needsLibrary = item.itemType === 'library' || item.itemType.endsWith('_from_library') || item.itemType.endsWith('_library');
        if (needsLibrary && !item.libraryId) {
          return {
            text: JSON.stringify({ error: `workflowItems[${i}] has itemType "${item.itemType}" but no libraryId.` }),
            isError: true,
          };
        }
      }

      const trimmedGroupId = groupId?.trim();
      if (trimmedGroupId && !(await projectGroupExists(userId, trimmedGroupId))) {
        return { text: JSON.stringify({ error: `Project group "${groupId}" not found.` }), isError: true };
      }

      // ─── Check pinned files and copy uploads in ───
      const projectId = crypto.randomUUID();
      const media = await resolveWorkflowMedia(userId, projectId, workflowItems);
      if ('error' in media) return media.error;
      const civitai = await resolveCivitaiItems(userId, type, providerId, workflowItems, []);
      if ('error' in civitai) return civitai.error;
      const loras = resolveRunnerLoras(workflowItems, modelConfigId ? findProviderModel(providerRecord, modelConfigId) : undefined, []);
      if ('error' in loras) return loras.error;

      // ─── Normalize workflow ───
      const workflow = workflowItems.map((item, idx) => {
        const civitaiItem = civitaiWorkflowItem(item.itemType, item.libraryId, item.value, civitai.options.get(idx));
        if (civitaiItem) {
          return { id: crypto.randomUUID(), ...civitaiItem, order: idx, selectedTags: item.selectedTags };
        }
        const runnerLoras = loras.options.get(idx);
        if (runnerLoras) return { id: crypto.randomUUID(), ...runnerLoraItem(runnerLoras), order: idx };
        let internalType: 'text' | 'library' | 'image' | 'video' | 'audio';
        let internalValue: string;

        switch (item.itemType) {
          case 'text':
            internalType = 'text';
            internalValue = item.value || '';
            break;
          case 'library':
          case 'text_from_library':
          case 'text_library':
            internalType = 'library';
            internalValue = item.libraryId || '';
            break;
          case 'image':
            internalType = 'image';
            internalValue = item.value || '';
            break;
          case 'image_from_library':
          case 'image_library':
            internalType = 'library';
            internalValue = item.libraryId || '';
            break;
          case 'audio':
            internalType = 'audio';
            internalValue = item.value || '';
            break;
          case 'audio_from_library':
          case 'audio_library':
            internalType = 'library';
            internalValue = item.libraryId || '';
            break;
          case 'video':
            internalType = 'video';
            internalValue = item.value || '';
            break;
          case 'video_from_library':
          case 'video_library':
            internalType = 'library';
            internalValue = item.libraryId || '';
            break;
          case 'negative_text':
          case 'negative_text_library':
          case 'checkpoint':
          case 'lora':
            throw new Error(`${item.itemType} is stored by civitaiWorkflowItem`);
          case 'runner_lora':
            throw new Error('runner_lora is stored by runnerLoraItem');
          default: {
            const exhaustive: never = item.itemType;
            throw new Error(`Unknown workflow itemType: ${exhaustive as string}`);
          }
        }

        const files = media.files.get(idx);
        return {
          id: crypto.randomUUID(),
          type: internalType,
          value: files?.value ?? internalValue,
          order: idx,
          selectedTags: item.selectedTags,
          thumbnailUrl: files?.thumbnailUrl,
          optimizedUrl: files?.optimizedUrl,
        };
      });

      // ─── Create ───
      const project = {
        id: projectId,
        name,
        description: description?.trim() || undefined,
        groupId: groupId?.trim() || null,
        type,
        status: 'active' as const,
        createdAt: Date.now(),
        workflow,
        jobs: [],
        album: [],
        providerId: providerId || undefined,
        modelConfigId: modelConfigId || undefined,
        aspectRatio: aspectRatio || undefined,
        quality: quality || undefined,
        // A Civitai video project's results are mp4s.
        format: (type === 'civitai' && civitaiSettings?.mediaType === 'video' ? 'mp4' : format || undefined) as Project['format'],
        shuffle: shuffle ?? undefined,
        prefix: prefix?.trim() || undefined,
        systemPrompt: systemPrompt || undefined,
        temperature: temperature ?? undefined,
        maxTokens: maxTokens ?? undefined,
        duration: duration ?? undefined,
        resolution: resolution || undefined,
        sound: sound || undefined,
        singleFrame: singleFrame || undefined,
        civitaiConfig: type === 'civitai' && civitaiSettings ? sanitizeCivitaiConfig(civitaiSettingsToConfig(civitaiSettings)) : undefined,
      };

      try {
        await repository.createProject(userId, project);
      } catch (e: any) {
        if (e?.code === 'group_not_found') {
          return { text: JSON.stringify({ error: `Project group "${groupId}" not found.` }), isError: true };
        }
        throw e;
      }
      projectEvents?.notifyProjectChanged({ userId, projectId, reason: 'project.created' });
      if (project.groupId) publishChange(userId, { resource: 'project_group', action: 'updated', id: project.groupId });

      const message = 'Project created successfully. Share the url so the user can open it in Remix Studio to review the workflow and run generation.';
      // The view shows the workflow as saved; the model reads only the summary.
      const { steps } = await readProjectWorkflowSteps(userId, projectId);
      const view: ProjectViewResult = { action: 'created', ...projectViewFields(project), workflowItems: steps, message };
      return {
        text: JSON.stringify({
          projectId,
          url: appUrls.project(projectId),
          name,
          description: description?.trim() || null,
          type,
          workflowItemCount: workflow.length,
          message,
        }),
        structuredContent: view,
      };
    },
  });

  // ─── update_project ───
  tools.push({
    name: 'update_project',
    title: 'Update Project',
    description: `Update an existing project's metadata, settings, or workflow. Only provided non-workflow fields will be updated. The result carries the project "url" so the change can be linked back to the user.

Important workflow behavior:
- If workflowItems is omitted, the existing workflow is unchanged.
- If workflowItems is provided, it completely replaces the existing workflow.
- ALWAYS call get_project to fetch the latest workflow immediately before this update, even if you already read the project earlier in the conversation — the project may have changed since, and a stale copy will silently drop or revert workflow items. Start from the freshly returned workflowItems and carry forward every existing item the user did not explicitly ask to remove.
- Pass get_project's workflowHash along with workflowItems. If the workflow changed since, the update is refused and nothing is saved: call get_project again and redo the change on the new list.
- An empty workflowItems list never empties a workflow that has items unless clearWorkflow is true or workflowHash matches.`,
    inputSchema: {
      projectId: z.string().describe('The ID of the project to update'),
      name: z.string().min(1).max(256).optional().describe('New project display name'),
      description: z.string().max(2000).optional().describe('New project description. Pass an empty string to clear it.'),
      groupId: z.string().optional().describe('Assign to a project group ID, or pass an empty string to ungroup.'),
      status: z.enum(['active', 'archived']).optional().describe('Update project status'),
      type: z.enum(['image', 'text', 'video', 'audio', 'civitai']).optional().describe('Update project generation type'),
      providerId: z.string().optional().describe('Update saved provider ID'),
      modelConfigId: z.string().optional().describe('Update model config ID'),
      aspectRatio: z.string().optional().describe('Update aspect ratio'),
      quality: z.string().optional().describe('Update quality level'),
      format: z.enum(['png', 'jpeg', 'webp']).optional().describe('Update output image format'),
      shuffle: z.boolean().optional().describe('Update shuffle setting'),
      prefix: z.string().optional().describe('Update text prefix'),
      systemPrompt: z.string().optional().describe("Update the system prompt. For text projects, the system prompt. For audio projects, the audio settings as JSON: speech {\"kind\":\"remix-audio-tts\",\"mode\":\"single\"|\"multi\",\"speakers\":[{\"name\",\"voice\"}],\"delivery\":\"read\"|\"respond\"}; music {\"kind\":\"remix-audio-music\",\"mode\":\"with-lyrics\"|\"instrumental\"}; Models with voiceCatalog \"gemini-prebuilt\" take any Gemini prebuilt voice name as its lowercase catalog ID (for example kore or puck)."),
      temperature: z.number().min(0).max(2).optional().describe('Update generation temperature'),
      maxTokens: z.number().int().optional().describe('Update max output tokens'),
      duration: z.number().int().optional().describe('Update video duration'),
      resolution: z.string().optional().describe('Update video resolution'),
      sound: z.enum(['on', 'off']).optional().describe('Update video sound setting'),
      singleFrame: z.enum(['start', 'end']).optional().describe('Update which frame a single image is'),
      civitaiSettings: CIVITAI_SETTINGS_SCHEMA.describe('Civitai projects: sampling settings to change; omitted fields keep their value.'),
      workflowItems: z.array(z.object({
        itemType: z.enum(WORKFLOW_ITEM_TYPES).describe('Workflow item type (Civitai projects also take "checkpoint", "lora", "negative_text" and "negative_text_library")'),
        value: z.string().optional().describe('For "text": the prompt text. For "image"/"audio"/"video": file storage key to pin a file.'),
        models: CIVITAI_MODELS_SCHEMA,
        loras: RUNNER_LORAS_SCHEMA,
        uploadId: z.string().min(1).optional().describe('For "image"/"audio"/"video": a ready upload from create_upload to pin. The server copies it into the project and fills value, thumbnailUrl and optimizedUrl; leave those empty.'),
        libraryId: z.string().optional().describe('Library ID (required for "library" and *_from_library types)'),
        selectedTags: z.array(z.string()).optional().describe('Optional tag filter for library items'),
        id: z.string().optional().describe('Existing workflow item ID. Preserve this when carrying forward an item from get_project.'),
        disabled: z.boolean().optional().describe('Whether this workflow item is disabled. Preserve this when carrying forward an item from get_project.'),
        thumbnailUrl: z.string().optional().describe('Existing media thumbnail key/URL. Preserve this when carrying forward an item from get_project; when left out, the server looks it up for a stored file.'),
        optimizedUrl: z.string().optional().describe('Existing optimized media key/URL. Preserve this when carrying forward an item from get_project; when left out, the server looks it up for a stored file.'),
      })).optional().describe('Replacement ordered workflow list. If provided, include every existing workflow item to keep; omitted existing items are removed. Always call get_project first to fetch the latest workflow, even if you read the project earlier — never build this list from a stale copy.'),
      workflowHash: z.string().optional().describe('The workflowHash get_project returned with the workflow this list was built from. The update is refused when the workflow changed since.'),
      clearWorkflow: z.boolean().optional().describe('Set true only to empty the workflow on purpose (workflowItems: []).'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    category: 'mutate',
    handler: async (userId, input) => {
      const {
        projectId, name, description, groupId, status, type, providerId, modelConfigId, aspectRatio, quality, format,
        shuffle, prefix, systemPrompt, temperature, maxTokens, duration, resolution, sound, singleFrame, workflowItems, civitaiSettings,
        workflowHash, clearWorkflow,
      } = input as {
        workflowHash?: string;
        clearWorkflow?: boolean;
        projectId: string;
        name?: string;
        description?: string;
        groupId?: string;
        status?: 'active' | 'archived';
        type?: 'image' | 'text' | 'video' | 'audio' | 'civitai';
        civitaiSettings?: CivitaiSettingsInput;
        providerId?: string;
        modelConfigId?: string;
        aspectRatio?: string;
        quality?: string;
        format?: 'png' | 'jpeg' | 'webp';
        shuffle?: boolean;
        prefix?: string;
        systemPrompt?: string;
        temperature?: number;
        maxTokens?: number;
        duration?: number;
        resolution?: string;
        sound?: 'on' | 'off';
        singleFrame?: 'start' | 'end';
        workflowItems?: {
          id?: string;
          itemType: (typeof WORKFLOW_ITEM_TYPES)[number];
          value?: string;
          uploadId?: string;
          libraryId?: string;
          selectedTags?: string[];
          disabled?: boolean;
          thumbnailUrl?: string;
          optimizedUrl?: string;
          models?: { ref: string; strength?: number }[];
          loras?: { key: string; strength?: number }[];
        }[];
      };

      const existingProject = await repository.getProject(userId, projectId);
      if (!existingProject) {
        return {
          text: JSON.stringify({ error: `Project "${projectId}" not found.` }),
          isError: true,
        };
      }

      const updates: any = {};
      if (name !== undefined) updates.name = name;
      if (description !== undefined) updates.description = description.trim() || null;
      if (groupId !== undefined) updates.groupId = groupId && groupId.trim() ? groupId.trim() : null;
      if (updates.groupId && !(await projectGroupExists(userId, updates.groupId))) {
        return {
          text: JSON.stringify({ error: `Project group "${groupId}" not found.`, code: 'group_not_found' }),
          isError: true,
        };
      }
      if (status !== undefined) updates.status = status;
      if (type !== undefined) updates.type = type;
      if (providerId !== undefined) updates.providerId = providerId;
      if (modelConfigId !== undefined) updates.modelConfigId = modelConfigId;
      if (aspectRatio !== undefined) updates.aspectRatio = aspectRatio;
      if (quality !== undefined) updates.quality = quality;
      if (format !== undefined) updates.format = format;
      if (shuffle !== undefined) updates.shuffle = shuffle;
      if (prefix !== undefined) updates.prefix = prefix.trim() || null;
      if (systemPrompt !== undefined) updates.systemPrompt = systemPrompt;
      if (temperature !== undefined) updates.temperature = temperature;
      if (maxTokens !== undefined) updates.maxTokens = maxTokens;
      if (duration !== undefined) updates.duration = duration;
      if (resolution !== undefined) updates.resolution = resolution;
      if (sound !== undefined) updates.sound = sound;
      if (singleFrame !== undefined) updates.singleFrame = singleFrame;

      // Validate provider/model if changed
      const effectiveProviderId = providerId ?? existingProject.providerId;
      const effectiveModelConfigId = modelConfigId ?? existingProject.modelConfigId;
      const effectiveType = type ?? existingProject.type;

      if (effectiveType === 'civitai') {
        // A Civitai project's models are workflow items; only the account is checked.
        if (modelConfigId) {
          return { text: JSON.stringify({ error: 'Civitai projects take no modelConfigId: their checkpoint and LoRAs are "checkpoint" and "lora" workflow items.' }), isError: true };
        }
        if (providerId) {
          const providerRecord = await providerRepository.getPublicProvider(userId, providerId);
          if (!providerRecord || providerRecord.type !== 'Civitai') {
            return { text: JSON.stringify({ error: `providerId "${providerId}" is not a Civitai provider.` }), isError: true };
          }
        }
        if (civitaiSettings !== undefined) {
          const existing = existingProject.civitaiConfig || {};
          const patch = civitaiSettingsToConfig(civitaiSettings) as CivitaiGenerationConfig;
          const next = sanitizeCivitaiConfig({ ...existing, ...patch, ...(patch.video ? { video: { ...existing.video, ...patch.video } } : {}) }) ?? null;
          if ((next?.mediaType ?? 'image') !== (existing.mediaType ?? 'image')) {
            const [jobs, album] = await Promise.all([
              repository.getProjectJobs(userId, projectId),
              repository.getProjectAlbum(userId, projectId, { limit: 1 }),
            ]);
            if (jobs.length > 0 || album.total > 0) {
              return { text: JSON.stringify({ error: 'This Civitai project already has jobs or results, so it can no longer switch between images and videos. Create a new Civitai project instead.' }), isError: true };
            }
            updates.format = next?.mediaType === 'video' ? 'mp4' : 'png';
          }
          updates.civitaiConfig = next;
        }
      } else if (civitaiSettings !== undefined) {
        return { text: JSON.stringify({ error: 'civitaiSettings only applies to Civitai projects.' }), isError: true };
      }

      let providerRecord: Awaited<ReturnType<ProviderRepository['getPublicProvider']>> | null = null;
      if (effectiveType !== 'civitai' && (providerId || modelConfigId || type)) {
        if (effectiveProviderId) {
          providerRecord = await providerRepository.getPublicProvider(userId, effectiveProviderId);
          if (!providerRecord) {
            return {
              text: JSON.stringify({ error: `providerId "${effectiveProviderId}" not found.` }),
              isError: true,
            };
          }
        }

        let modelMeta: { id: string; name: string; category: string; providerType: string } | null = null;
        if (effectiveModelConfigId) {
          if (providerRecord) {
            const enabledMatch = getProviderRecordModels(providerRecord).find((m) => m.id === effectiveModelConfigId);
            if (enabledMatch) {
              modelMeta = { id: enabledMatch.id, name: enabledMatch.name, category: enabledMatch.category, providerType: providerRecord.type };
            }
          }
          if (!modelMeta) {
            for (const [providerType, models] of Object.entries(PROVIDER_MODELS_MAP)) {
              const match = models.find((m) => m.id === effectiveModelConfigId);
              if (match) {
                if (providerRecord && providerRecord.type === providerType) {
                  return {
                    text: JSON.stringify({
                      error: `Model "${match.name}" (${effectiveModelConfigId}) is disabled on provider "${providerRecord.name}". Enable it in Provider settings first.`,
                    }),
                    isError: true,
                  };
                }
                modelMeta = { id: match.id, name: match.name, category: match.category, providerType };
                break;
              }
            }
          }
          if (!modelMeta) {
            return {
              text: JSON.stringify({ error: `modelConfigId "${effectiveModelConfigId}" not found. Call search_available_models or list_available_models to see valid IDs.` }),
              isError: true,
            };
          }
        }

        if (providerRecord && modelMeta && providerRecord.type !== modelMeta.providerType) {
          return {
            text: JSON.stringify({
              error: `Provider/model mismatch: provider "${providerRecord.name}" (${providerRecord.type}) vs model "${modelMeta.name}" (${modelMeta.providerType}).`,
            }),
            isError: true,
          };
        }

        if (modelMeta && effectiveType && modelMeta.category !== effectiveType) {
          return {
            text: JSON.stringify({
              error: `Project type "${effectiveType}" does not match model category "${modelMeta.category}".`,
            }),
            isError: true,
          };
        }
      }

      // A model switch leaves the project's stored settings behind: the option
      // enums differ per model, so a ratio or quality tier the new model does
      // not offer would reach its API unchanged. Reject what the caller passed
      // and carry the rest over only where the new model offers it — the same
      // reconciliation the project viewer does on a model change.
      const effectiveModel = effectiveModelConfigId ? findProviderModel(providerRecord, effectiveModelConfigId) : undefined;
      const optionError = unsupportedOptionError(effectiveModel, { aspectRatio, quality, resolution });
      if (optionError) {
        return { text: JSON.stringify({ error: optionError }), isError: true };
      }

      if (effectiveModel && modelConfigId && modelConfigId !== existingProject.modelConfigId) {
        const carried = {
          aspectRatio: resolveSupportedAspectRatio(
            updates.aspectRatio ?? existingProject.aspectRatio,
            effectiveModel.options.aspectRatios,
          ),
          quality: resolveSupportedOption(
            updates.quality ?? existingProject.quality,
            effectiveModel.options.qualities,
          ),
          resolution: resolveSupportedOption(
            updates.resolution ?? existingProject.resolution,
            effectiveModel.options.resolutions,
          ),
        };
        for (const [field, value] of Object.entries(carried)) {
          if (value !== undefined && value !== (existingProject as any)[field]) updates[field] = value;
        }
      }

      if (workflowItems) {
        for (let i = 0; i < workflowItems.length; i++) {
          const item = workflowItems[i];
          const needsLibrary = item.itemType === 'library' || item.itemType.endsWith('_from_library') || item.itemType.endsWith('_library');
          if (needsLibrary && !item.libraryId) {
            return {
              text: JSON.stringify({ error: `workflowItems[${i}] has itemType "${item.itemType}" but no libraryId.` }),
              isError: true,
            };
          }
        }

        const media = await resolveWorkflowMedia(userId, projectId, workflowItems);
        if ('error' in media) return media.error;
        const existingWorkflow = await repository.getProjectWorkflow(userId, projectId);
        const civitai = await resolveCivitaiItems(userId, effectiveType, effectiveProviderId, workflowItems, existingWorkflow);
        if ('error' in civitai) return civitai.error;
        const loraProvider = effectiveProviderId && workflowItems.some((item) => item.itemType === 'runner_lora')
          ? providerRecord ?? await providerRepository.getPublicProvider(userId, effectiveProviderId)
          : null;
        const loras = resolveRunnerLoras(workflowItems, effectiveModelConfigId ? findProviderModel(loraProvider, effectiveModelConfigId) : undefined, existingWorkflow);
        if ('error' in loras) return loras.error;

        updates.workflow = workflowItems.map((item, idx) => {
          const civitaiItem = civitaiWorkflowItem(item.itemType, item.libraryId, item.value, civitai.options.get(idx));
          if (civitaiItem) {
            return { id: item.id || crypto.randomUUID(), ...civitaiItem, order: idx, selectedTags: item.selectedTags, disabled: item.disabled };
          }
          const runnerLoras = loras.options.get(idx);
          if (runnerLoras) return { id: item.id || crypto.randomUUID(), ...runnerLoraItem(runnerLoras), order: idx, disabled: item.disabled };
          let internalType: 'text' | 'library' | 'image' | 'video' | 'audio';
          let internalValue: string;

          switch (item.itemType) {
            case 'text':
              internalType = 'text';
              internalValue = item.value || '';
              break;
            case 'library':
            case 'text_from_library':
            case 'text_library':
              internalType = 'library';
              internalValue = item.libraryId || '';
              break;
            case 'image':
              internalType = 'image';
              internalValue = item.value || '';
              break;
            case 'image_from_library':
            case 'image_library':
              internalType = 'library';
              internalValue = item.libraryId || '';
              break;
            case 'audio':
              internalType = 'audio';
              internalValue = item.value || '';
              break;
            case 'audio_from_library':
            case 'audio_library':
              internalType = 'library';
              internalValue = item.libraryId || '';
              break;
            case 'video':
              internalType = 'video';
              internalValue = item.value || '';
              break;
            case 'video_from_library':
            case 'video_library':
              internalType = 'library';
              internalValue = item.libraryId || '';
              break;
            default:
              throw new Error(`Unknown workflow itemType: ${item.itemType}`);
          }

          const files = media.files.get(idx);
          return {
            id: item.id || crypto.randomUUID(),
            type: internalType,
            value: files?.value ?? internalValue,
            order: idx,
            selectedTags: item.selectedTags,
            disabled: item.disabled,
            thumbnailUrl: files ? files.thumbnailUrl : item.thumbnailUrl,
            optimizedUrl: files ? files.optimizedUrl : item.optimizedUrl,
          };
        });
      }

      let saved: { workflowHash?: string };
      try {
        saved = await repository.updateProject(userId, projectId, updates, { ifWorkflowHash: workflowHash, allowEmpty: clearWorkflow === true });
      } catch (e) {
        if (e instanceof WorkflowConflictError || e instanceof WorkflowWipeError) {
          return {
            text: JSON.stringify({ error: e.message, code: e instanceof WorkflowConflictError ? 'workflow_conflict' : 'workflow_wipe' }),
            isError: true,
          };
        }
        if ((e as any)?.code === 'group_not_found') {
          return {
            text: JSON.stringify({ error: `Project group "${groupId}" not found.`, code: 'group_not_found' }),
            isError: true,
          };
        }
        throw e;
      }
      projectEvents?.notifyProjectChanged({
        userId,
        projectId,
        reason: updates.workflow ? 'workflow.updated' : 'project.updated',
      });
      if (updates.groupId !== undefined) {
        publishChange(userId, { resource: 'project_group', action: 'updated' });
      }
      const updatedName = name ?? existingProject.name;
      const updatedFields = Object.keys(updates);
      const message = 'Project updated successfully.';

      // The view shows the project as saved; the model reads only the summary.
      const [updatedProject, { steps }] = await Promise.all([
        repository.getProject(userId, projectId),
        readProjectWorkflowSteps(userId, projectId),
      ]);
      const view: ProjectViewResult = {
        action: 'updated',
        ...projectViewFields(updatedProject ?? existingProject),
        workflowItems: steps,
        updatedFields,
        message,
      };
      return {
        text: JSON.stringify({
          projectId,
          url: appUrls.project(projectId),
          name: updatedName,
          description: description !== undefined ? (description.trim() || null) : (existingProject.description ?? null),
          updatedFields,
          ...(saved.workflowHash ? { workflowHash: saved.workflowHash } : {}),
          message,
        }),
        structuredContent: view,
      };
    },
  });

  // ─── get_project_job_counts ───
  tools.push({
    name: 'get_project_job_counts',
    title: 'Get Project Job Counts',
    description: `Count a project's jobs by stage, plus how many results have landed in its album.

Returned fields:
- "drafts": jobs staged but not started — what draft_jobs creates and start_jobs consumes.
- "pending" / "processing" / "queued": waiting to run, running now, and the sum of the two ("the queue").
- "completed" / "failed": finished runs, successful and not.
- "albumItems": results saved to the project album (a completed job leaves one behind, and album items also survive job cleanup, so this is usually the higher number). Left out when the user has hidden the album from AI agents.

Also returns the project's "url" — show it when reporting progress so the user can open the queue.`,
    inputSchema: {
      projectId: z.string().describe('The project ID to count jobs for'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    category: 'read',
    handler: async (userId, input) => {
      const { projectId } = input as { projectId: string };

      const project = await repository.getProject(userId, projectId);
      if (!project) {
        return {
          text: JSON.stringify({ error: `Project "${projectId}" not found.` }),
          isError: true,
        };
      }

      const counts = await readProjectCounts(userId, projectId);
      const response = {
        projectId,
        name: project.name,
        url: appUrls.project(projectId),
        type: project.type ?? 'image',
        ...counts,
      };

      return {
        text: JSON.stringify(response, null, 2),
        structuredContent: { ...response, action: 'counted', counts } satisfies ProjectViewResult,
      };
    },
  });

  // ─── get_queue_status ───
  tools.push({
    name: 'get_queue_status',
    title: 'Get Queue Status',
    description: `Counts for the queue monitor page (/projects/queues) across every project and provider — numbers only, never the job list.

"totals" mirrors the page header:
- "projects": projects with at least one job in the queue right now (not the total project count).
- "providers": configured providers.
- "running": jobs executing now, including the "detached" ones handed to the provider as a task and still being polled.
- "queued" / "pending": jobs waiting for a free slot. Same set counted two ways, so they normally match.
- "failed": failed jobs still sitting in the queue, waiting to be cleared.
- "activeSlots" / "concurrency" / "availableSlots": provider slots in use, the combined limit, and what is left.

Set "breakdown" for per-row counts (no job details in any mode):
- "providers" mirrors the page's provider tab — every configured provider with its slots in use, concurrency limit, queue depth, and failures, busiest first.
- "projects" mirrors the project tab — one row per project holding jobs, busiest first.
- "none" (default) returns just the totals.

Use get_project_job_counts instead when the question is about one project, since that one also covers drafts, completed runs, and album items.

Returns "url" — the queue monitor page — so the user can open it.`,
    inputSchema: {
      breakdown: z.enum(['none', 'projects', 'providers']).default('none')
        .describe('Per-row counts to include besides the totals (default "none")'),
      limit: z.number().int().min(1).max(200).default(25)
        .describe('Maximum breakdown rows to return, most active first (default 25). Ignored when breakdown="none".'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    category: 'read',
    handler: async (userId, input) => {
      const { breakdown, limit } = input as {
        breakdown: 'none' | 'projects' | 'providers';
        limit: number;
      };

      const status = await queueManager.getMonitorStatus(
        userId,
        breakdown === 'providers' ? 'providers' : 'projects',
        { includeJobs: false },
      );
      const { totals } = status;

      const response: Record<string, unknown> = {
        url: appUrls.queue(breakdown === 'providers' ? 'providers' : undefined),
        updatedAt: new Date(status.updatedAt).toISOString(),
        breakdown,
        totals: {
          projects: totals.projects,
          providers: totals.providers,
          running: totals.runningJobs + totals.detachedJobs,
          detached: totals.detachedJobs,
          queued: totals.queuedJobs + totals.waitingJobs,
          pending: totals.pendingJobs,
          failed: totals.failedJobs,
          activeSlots: totals.activeSlots,
          concurrency: totals.concurrency,
          availableSlots: Math.max(0, totals.concurrency - totals.activeSlots),
        },
      };

      if (breakdown === 'projects') {
        const hidden = await findBlockedProjectIds(prisma, userId, { projectIds: (status.projects || []).map((project) => project.id) });
        const rows = (status.projects || []).filter((project) => !hidden.has(project.id));
        response.projects = rows.slice(0, limit).map((project) => ({
          id: project.id,
          name: project.name,
          type: project.type,
          status: project.status,
          providerName: project.providerName,
          running: project.runningJobs + project.detachedJobs,
          detached: project.detachedJobs,
          queued: project.queuedJobs + project.waitingJobs,
          failed: project.failedJobs,
          latestJobAt: project.latestJobAt ? new Date(project.latestJobAt).toISOString() : undefined,
          projectUrl: appUrls.project(project.id),
        }));
        response.totalRows = rows.length;
        response.hasMore = rows.length > limit;
      }

      if (breakdown === 'providers') {
        const rows = status.providers || [];
        response.providers = rows.slice(0, limit).map((provider) => ({
          id: provider.id,
          name: provider.name,
          type: provider.type,
          activeSlots: provider.activeSlots,
          concurrency: provider.concurrency,
          availableSlots: provider.availableSlots,
          running: provider.runningJobs + provider.detachedJobs,
          detached: provider.detachedJobs,
          queued: provider.queuedJobs + provider.waitingJobs,
          failed: provider.failedJobs,
          providerUrl: appUrls.provider(provider.id),
        }));
        response.totalRows = rows.length;
        response.hasMore = rows.length > limit;
      }

      return {
        text: JSON.stringify(response, null, 2),
        structuredContent: response,
      };
    },
  });

  // ─── clear_failed_jobs ───
  tools.push({
    name: 'clear_failed_jobs',
    title: 'Clear Failed Jobs',
    description: `Delete failed jobs from the queue, exactly like the "clear failed" buttons on the queue monitor (/projects/queues) and in a project's queue panel.

Pick at most one scope — the two cannot be combined:
- "projectId": only that project's failures.
- "providerId": only failures on that provider's queue.
- neither: every failed job in the account, except in projects the user has hidden from AI agents.

Only jobs sitting in "failed" are removed. Drafts, queued, running, and completed jobs are untouched, and album items already saved by successful runs survive. A cleared failure is gone for good — it can no longer be retried — so read the counts with get_queue_status or get_project_job_counts and confirm the number with the user first.

Clearing also unblocks a stalled project: any job still pending in an affected project is re-enqueued so generation resumes on its own, and "resumedProjects" reports how many projects restarted.

Returns "url" — the project page when scoped to a project, otherwise the queue monitor.`,
    inputSchema: {
      projectId: z.string().optional().describe('Clear failures for this project only. Cannot be combined with providerId.'),
      providerId: z.string().optional().describe("Clear failures on this provider's queue only. Cannot be combined with projectId."),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    category: 'destructive',
    handler: async (userId, input) => {
      const { projectId: rawProjectId, providerId: rawProviderId } = input as {
        projectId?: string;
        providerId?: string;
      };
      const projectId = rawProjectId?.trim() || undefined;
      const providerId = rawProviderId?.trim() || undefined;

      if (projectId && providerId) {
        return {
          text: JSON.stringify({ error: 'Choose projectId or providerId, not both. Omit both to clear every failed job.' }),
          isError: true,
        };
      }

      let projectName: string | undefined;
      if (projectId) {
        const project = await repository.getProject(userId, projectId);
        if (!project) {
          return {
            text: JSON.stringify({ error: `Project "${projectId}" not found.` }),
            isError: true,
          };
        }
        projectName = project.name;
      }

      let providerName: string | undefined;
      if (providerId) {
        const provider = await providerRepository.getPublicProvider(userId, providerId);
        if (!provider) {
          return {
            text: JSON.stringify({ error: `providerId "${providerId}" not found for this user.` }),
            isError: true,
          };
        }
        providerName = provider.name;
      }

      const { cleared, resumedProjects } = await queueManager.clearFailedJobs(userId, { projectId, providerId }, { excludeAgentBlocked: true });

      const scope = projectId ? 'project' : providerId ? 'provider' : 'all';
      const scopeLabel = projectId
        ? ` from project "${projectName}"`
        : providerId
          ? ` from provider "${providerName}"`
          : '';
      const resumedNote = resumedProjects > 0
        ? ` Generation resumed in ${resumedProjects} project${resumedProjects === 1 ? '' : 's'} that still had pending jobs.`
        : '';

      const response: Record<string, unknown> = {
        scope,
        cleared,
        resumedProjects,
        url: projectId
          ? appUrls.project(projectId)
          : appUrls.queue(providerId ? 'providers' : undefined),
        message: cleared === 0
          ? `No failed jobs to clear${scopeLabel}.`
          : `Cleared ${cleared} failed job${cleared === 1 ? '' : 's'}${scopeLabel}.${resumedNote}`,
      };

      if (projectId) {
        response.projectId = projectId;
        response.name = projectName;
        response.counts = await readProjectCounts(userId, projectId);
      }

      if (providerId) {
        response.providerId = providerId;
        response.providerName = providerName;
      }

      return {
        text: JSON.stringify(response, null, 2),
        structuredContent: response,
      };
    },
  });

  // ─── draft_jobs ───
  tools.push({
    name: 'draft_jobs',
    title: 'Draft Jobs',
    description: `Stage draft jobs on a project by running its workflow, exactly like the "add to queue" button in the project viewer. Drafts do not run and cost nothing until start_jobs moves them into the queue.

Each draft gets one prompt combination built from the project's enabled workflow items: static text is used as-is and every library reference contributes one of its items. With shuffle on, each draft picks randomly; with shuffle off, drafts walk the combinations in order and wrap around once they are exhausted.

The project supplies the provider, model, and generation settings (aspect ratio, quality, format, duration, resolution, sound) — set them with update_project first if they are missing. A Civitai project instead takes each draft's checkpoint, LoRAs and negative prompt from its combination of "checkpoint", "lora" and negative items, and its sampling settings from civitaiSettings. Call get_project to review the workflow, and get_project_job_counts to see what is already staged.

Returns the project's "url" — share it so the user can review the drafts before starting them.`,
    inputSchema: {
      projectId: z.string().describe('The project to stage drafts on'),
      count: z.number().int().min(1).max(MAX_DRAFT_JOBS_PER_CALL)
        .describe(`How many drafts to create (1–${MAX_DRAFT_JOBS_PER_CALL}). Call again for larger batches.`),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    category: 'mutate',
    handler: async (userId, input) => {
      const { projectId, count } = input as { projectId: string; count: number };

      const project = await repository.getProject(userId, projectId);
      if (!project) {
        return {
          text: JSON.stringify({ error: `Project "${projectId}" not found.` }),
          isError: true,
        };
      }

      const isCivitai = project.type === 'civitai';
      if (isCivitai && !project.providerId) {
        return {
          text: JSON.stringify({
            error: `Civitai project "${project.name}" has no Civitai account. Set providerId to a Civitai provider (list_available_models → civitaiAccounts) with update_project before drafting jobs.`,
          }),
          isError: true,
        };
      }
      if (!isCivitai && (!project.providerId || !project.modelConfigId)) {
        return {
          text: JSON.stringify({
            error: `Project "${project.name}" has no provider/model configured. Pick a pair with list_available_models and set it with update_project before drafting jobs.`,
          }),
          isError: true,
        };
      }

      const workflow = await repository.getProjectWorkflow(userId, projectId);
      // A video engine brings its own model; an image needs a checkpoint.
      const civitaiVideo = isCivitai && isCivitaiVideo(project.civitaiConfig);
      if (isCivitai && !civitaiVideo && !civitaiModelItems(workflow, 'checkpoint').some((item) => !item.disabled && item.civitai?.options?.length)) {
        return {
          text: JSON.stringify({
            error: `Civitai project "${project.name}" has no enabled checkpoint. Add a "checkpoint" workflow item with update_project before drafting jobs.`,
          }),
          isError: true,
        };
      }
      const enabledItems = workflow.filter((item) => !item.disabled);
      if (enabledItems.length === 0) {
        return {
          text: JSON.stringify({
            error: `Project "${project.name}" has no enabled workflow items. Add some with update_project before drafting jobs.`,
          }),
          isError: true,
        };
      }

      const emptyItems = enabledItems.filter((item) => !item.value?.trim());
      if (emptyItems.length > 0) {
        return {
          text: JSON.stringify({
            error: `${emptyItems.length} enabled workflow item${emptyItems.length === 1 ? ' is' : 's are'} empty. Fill or disable them with update_project before drafting jobs.`,
          }),
          isError: true,
        };
      }

      const provider = await providerRepository.getPublicProvider(userId, project.providerId);
      const model = provider?.models.find((m) => m.id === project.modelConfigId);
      const { jobs: drafts, missingLibraryIds, problem } = await composeDraftJobs(repository, userId, project, workflow, model, count);
      if (missingLibraryIds.length > 0) {
        return {
          text: JSON.stringify({
            error: `Workflow references library "${missingLibraryIds[0]}", which no longer exists. Fix the workflow with update_project before drafting jobs.`,
          }),
          isError: true,
        };
      }
      if (problem?.code === 'civitai_prompt_required') {
        return {
          text: JSON.stringify({ error: `Civitai project "${project.name}" builds an empty prompt: every text item feeds the negative prompt. Add prompt text before drafting jobs.` }),
          isError: true,
        };
      }
      if (problem?.code === 'civitai_text_only') {
        return {
          text: JSON.stringify({ error: `${problem.engine} only makes videos from text. Disable the image items or pick another engine (civitaiSettings.video.engine) with update_project.` }),
          isError: true,
        };
      }

      if (problem?.code === 'upscale_one_input') {
        return errorResult(`${problem.model} enlarges one ${problem.input} per job and takes no prompt. Leave exactly one enabled ${problem.input} item, or one library of ${problem.input}s, with update_project.`);
      }
      if (problem?.code === 'lora_not_offered') {
        return errorResult(`No runner has the LoRA "${problem.lora}" for ${problem.model || 'this project\'s model'}. Remove or disable its "runner_lora" item, or pick another model, with update_project.`);
      }
      if (problem?.code === 'lora_limit') {
        return errorResult(`${problem.model} takes at most ${problem.max} LoRAs at once. Remove or disable some "runner_lora" items with update_project.`);
      }

      if (drafts.length === 0) {
        return {
          text: JSON.stringify({
            error: `Project "${project.name}" workflow produced no prompt combinations. Its libraries may be empty or filtered down to nothing by their selected tags.`,
          }),
          isError: true,
        };
      }

      const storageError = await assertStorageHeadroom(userId, drafts.length);
      if (storageError) return storageError;

      const created = await repository.createProjectJobs(userId, projectId, drafts);
      projectEvents?.notifyProjectChanged({ userId, projectId, reason: 'jobs.changed' });

      const counts = await readProjectCounts(userId, projectId);
      const response = {
        action: 'drafted',
        projectId,
        name: project.name,
        url: appUrls.project(projectId),
        drafted: created,
        promptPreviews: drafts.slice(0, 3).map((job) => job.prompt.slice(0, 200)),
        counts,
        message: `Staged ${created} draft${created === 1 ? '' : 's'}. They stay idle until start_jobs queues them.`,
      } satisfies ProjectViewResult;

      return {
        text: JSON.stringify(response, null, 2),
        structuredContent: response,
      };
    },
  });

  // ─── start_jobs ───
  tools.push({
    name: 'start_jobs',
    title: 'Start Jobs',
    description: `Move a project's draft jobs into the generation queue and start running them. Drafts are taken oldest first.

Omit "count" to start every draft, or pass a number to start only that many — useful for trying a handful before committing a large batch. This spends provider credits, so confirm the count with the user first.

Returns a "batchId" that tracks this wave of jobs. Pass "autoResume: true" (with an optional "resumeHint") when you want this conversation to be woken up automatically with the generated results as soon as the batch finishes — do NOT poll in a loop. Use get_generation_batch with "batchId" to inspect progress or results on demand.`,
    inputSchema: {
      projectId: z.string().describe('The project whose drafts should start'),
      count: z.number().int().min(1).optional()
        .describe('How many drafts to start, oldest first. Omit to start every draft.'),
      autoResume: z.boolean().optional()
        .describe('When true in an assistant conversation, automatically resume this chat once every job in this batch completes or fails.'),
      resumeHint: z.string().max(500).optional()
        .describe('Optional short note reminding yourself what to do once this batch finishes (used when autoResume is true).'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    category: 'mutate',
    handler: async (userId, input, context) => {
      const { projectId, count, autoResume, resumeHint } = input as {
        projectId: string;
        count?: number;
        autoResume?: boolean;
        resumeHint?: string;
      };

      const project = await repository.getProject(userId, projectId);
      if (!project) {
        return {
          text: JSON.stringify({ error: `Project "${projectId}" not found.` }),
          isError: true,
        };
      }

      const drafts = await repository.findProjectJobsForStart(userId, projectId, { mode: 'allDrafts' });
      const targets = count == null ? drafts : drafts.slice(0, count);

      if (targets.length === 0) {
        const counts = await readProjectCounts(userId, projectId);
        const response = {
          projectId,
          name: project.name,
          projectName: project.name,
          projectType: project.type ?? 'image',
          url: appUrls.project(projectId),
          projectUrl: appUrls.project(projectId),
          started: 0,
          counts,
          message: 'No draft jobs to start. Stage some with draft_jobs first.',
        };
        return {
          text: JSON.stringify(response, null, 2),
          structuredContent: response,
        };
      }

      // Quota covers everything that will be waiting to run, not just this
      // batch — jobs already pending have not written their output yet.
      const pendingCount = await repository.countPendingProjectJobs(userId, projectId);
      const storageError = await assertStorageHeadroom(userId, pendingCount + targets.length);
      if (storageError) return storageError;

      const jobIds = targets.map((job) => job.id);
      const batch = await createJobBatch(prisma, {
        userId,
        projectId,
        totalCount: jobIds.length,
        conversationId: context?.conversationId ?? null,
        autoResume: Boolean(autoResume),
        resumeHint: resumeHint ?? null,
      });

      const started = await repository.startProjectJobs(userId, projectId, jobIds, batch.id);
      projectEvents?.notifyProjectChanged({ userId, projectId, reason: 'jobs.changed' });
      liveEvents?.publishChange(userId, {
        resource: 'generation_batch',
        action: 'created',
        id: batch.id,
        ...(batch.conversationId ? { conversationId: batch.conversationId } : {}),
      });

      await queueManager.enqueueProjectJobs(userId, projectId, jobIds);

      const [counts, snapshot] = await Promise.all([
        readProjectCounts(userId, projectId),
        getJobBatchSnapshot(prisma, userId, batch.id, { projectUrl: (id) => appUrls.project(id) }),
      ]);

      const response = {
        ...(snapshot ?? {
          batchId: batch.id,
          projectId,
          projectName: project.name,
          projectType: project.type ?? 'image',
          projectUrl: appUrls.project(projectId),
          conversationId: batch.conversationId,
          status: 'running' as const,
          totalCount: started,
          pending: started,
          processing: 0,
          queued: started,
          completed: 0,
          failed: 0,
          autoResume: batch.autoResume,
          resumeHint: batch.resumeHint,
          notifiedAt: null,
          createdAt: batch.createdAt.toISOString(),
          updatedAt: batch.updatedAt.toISOString(),
          jobs: [],
          items: [],
        }),
        name: project.name,
        url: appUrls.project(projectId),
        started,
        remainingDrafts: counts.drafts,
        counts,
        message: batch.autoResume
          ? `Queued ${started} job${started === 1 ? '' : 's'} in batch ${batch.id}. This conversation will automatically resume when the batch finishes.`
          : `Queued ${started} job${started === 1 ? '' : 's'} in batch ${batch.id}. Generation runs in the background — call get_generation_batch to check progress or results.`,
      };

      return {
        text: JSON.stringify(response, null, 2),
        structuredContent: response,
      };
    },
  });

  // ─── get_generation_batch ───
  tools.push({
    name: 'get_generation_batch',
    title: 'Get Generation Batch',
    description: 'Inspect the live progress, per-job status, and generated album items for a generation batch returned by start_jobs.',
    inputSchema: {
      batchId: z.string().describe('The generation batch ID returned by start_jobs'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    category: 'read',
    handler: async (userId, input) => {
      const { batchId } = input as { batchId: string };
      const snapshot = await getJobBatchSnapshot(prisma, userId, batchId, {
        projectUrl: (id) => appUrls.project(id),
      });
      if (!snapshot) {
        return {
          text: JSON.stringify({ error: `Generation batch "${batchId}" not found.` }),
          isError: true,
        };
      }
      const response = {
        ...snapshot,
        name: snapshot.projectName,
        url: snapshot.projectUrl,
      };
      return {
        text: JSON.stringify(response, null, 2),
        structuredContent: response,
      };
    },
  });

  // ─── update_library_item ───
  tools.push({
    name: 'update_library_item',
    title: 'Update Library Item',
    description: 'Update the title, tags, and/or text content of a single library item. Only the fields you provide will be changed. Use get_library_items or search_library_items first to find the item id.',
    inputSchema: {
      library_id: z.string().describe('The library ID that contains the item'),
      item_id: z.string().describe('The ID of the library item to update'),
      title: z.string().optional().describe('New title for the item (pass empty string to clear)'),
      tags: z.array(z.string()).optional().describe('Replacement tag list (replaces existing tags; pass [] to clear all tags)'),
      content: z.string().optional().describe('New text content (text libraries only; leave unset to keep existing)'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    category: 'mutate',
    handler: async (userId, input) => {
      const { library_id, item_id, title, tags, content } = input as {
        library_id: string;
        item_id: string;
        title?: string;
        tags?: string[];
        content?: string;
      };

      const libraryType = await repository.getLibraryType(userId, library_id);
      if (!libraryType) {
        return { text: JSON.stringify({ error: `Library "${library_id}" not found.` }), isError: true };
      }

      const updates: { title?: string; tags?: string[]; content?: string } = {};
      if (title !== undefined) updates.title = title;
      if (tags !== undefined) updates.tags = tags;
      if (content !== undefined) updates.content = content;

      if (Object.keys(updates).length === 0) {
        return { text: JSON.stringify({ error: 'No fields to update. Provide at least one of: title, tags, content.' }), isError: true };
      }

      try {
        await repository.updateLibraryItem(userId, library_id, item_id, updates);
        publishChange(userId, { resource: 'library', action: 'updated', id: library_id });
        return {
          text: JSON.stringify({
            item_id,
            library_id,
            libraryUrl: appUrls.library(library_id),
            updatedFields: Object.keys(updates),
            message: 'Library item updated successfully.',
          }),
        };
      } catch (err: any) {
        return { text: JSON.stringify({ error: err.message ?? 'Update failed.' }), isError: true };
      }
    },
  });

  // ─── batch_update_library_items ───
  tools.push({
    name: 'batch_update_library_items',
    title: 'Batch Update Library Items',
    description: 'Update the title, tags, and/or text content of multiple items in a library in a single batch (up to 100 items). Each entry may change a different set of fields. Prefer this over repeated update_library_item calls whenever more than one item is being changed — including rewriting or expanding the content of many prompts at once.',
    inputSchema: {
      library_id: z.string().describe('The library ID that contains the items'),
      updates: z.array(z.object({
        item_id: z.string().describe('ID of the item to update'),
        title: z.string().optional().describe('New title (omit to keep existing; pass empty string to clear)'),
        tags: z.array(z.string()).optional().describe('Replacement tags (omit to keep existing; pass [] to clear all)'),
        content: z.string().optional().describe('New text content (text libraries only; omit to keep existing)'),
      })).min(1).max(100).describe('List of items to update (1–100)'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    category: 'mutate',
    handler: async (userId, input) => {
      const { library_id, updates } = input as {
        library_id: string;
        updates: { item_id: string; title?: string; tags?: string[]; content?: string }[];
      };

      const library = await repository.getLibrarySummary(userId, library_id);
      if (!library) {
        return { text: JSON.stringify({ error: `Library "${library_id}" not found.` }), isError: true };
      }

      const results: { item_id: string; status: 'updated' | 'error'; error?: string }[] = [];

      for (const upd of updates) {
        const itemUpdates: { title?: string; tags?: string[]; content?: string } = {};
        if (upd.title !== undefined) itemUpdates.title = upd.title;
        if (upd.tags !== undefined) itemUpdates.tags = upd.tags;
        if (upd.content !== undefined) itemUpdates.content = upd.content;

        if (Object.keys(itemUpdates).length === 0) {
          results.push({ item_id: upd.item_id, status: 'error', error: 'No fields to update.' });
          continue;
        }

        try {
          await repository.updateLibraryItem(userId, library_id, upd.item_id, itemUpdates);
          results.push({ item_id: upd.item_id, status: 'updated' });
        } catch (err: any) {
          results.push({ item_id: upd.item_id, status: 'error', error: err.message ?? 'Update failed.' });
        }
      }

      const successCount = results.filter((r) => r.status === 'updated').length;
      const errorCount = results.filter((r) => r.status === 'error').length;
      if (successCount > 0) publishChange(userId, { resource: 'library', action: 'updated', id: library_id });

      return {
        text: JSON.stringify({
          library_id,
          libraryUrl: appUrls.library(library_id),
          libraryName: library.name,
          results,
          successCount,
          errorCount,
          message: `${successCount} item(s) updated, ${errorCount} error(s).`,
        }),
      };
    },
  });

  // ============================================================================
  // SOCIAL MEDIA CAMPAIGN TOOLS
  // ============================================================================
  
  tools.push({
    name: 'list_social_accounts',
    title: 'List Social Accounts',
    description: 'Returns the social accounts connected by the user.',
    inputSchema: {
      status: z.enum(SOCIAL_ACCOUNT_STATUS_VALUES).optional().describe('Filter by status'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    category: 'read',
    handler: async (userId, { status }) => {
      const accounts = await prisma.socialAccount.findMany({
        where: { userId, ...(status ? { status } : {}) },
        select: SAFE_SOCIAL_ACCOUNT_SELECT,
      });
      return { text: JSON.stringify(accounts) };
    }
  });

  tools.push({
    name: 'create_campaign',
    title: 'Create Campaign',
    description: 'Creates a new social media campaign. Returns the campaign "url" — show it so the user can open the new campaign.',
    inputSchema: {
      name: z.string().min(1).max(200).describe('Name of the campaign'),
      description: z.string().max(5000).optional(),
      socialAccountIds: z.array(z.string().min(1)).max(100).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    category: 'mutate',
    requiresConfirmation: true,
    handler: async (userId, { name, description, socialAccountIds }) => {
      const ownedSocialAccountIds = await resolveOwnedSocialAccountIds(prisma, userId, socialAccountIds);
      const campaign = await prisma.campaign.create({
        data: {
          userId,
          name: name.trim(),
          description: description?.trim() || undefined,
          ...(ownedSocialAccountIds && ownedSocialAccountIds.length > 0 ? {
            socialAccounts: { connect: ownedSocialAccountIds.map((id: string) => ({ id })) }
          } : {})
        },
        include: { socialAccounts: { select: SAFE_SOCIAL_ACCOUNT_SELECT } }
      });
      publishChange(userId, { resource: 'campaign', action: 'created', id: campaign.id });
      const payload = { ...campaign, url: appUrls.campaign(campaign.id) };
      return { text: JSON.stringify(payload), structuredContent: payload };
    }
  });

  tools.push({
    name: 'list_campaigns',
    title: 'List Campaigns',
    description: 'Returns the users social media campaigns, each with a "url" that opens it in Remix Studio — show that url when presenting a campaign to the user. Campaigns the user has hidden from AI agents are not listed.',
    inputSchema: {
      status: z.enum(CAMPAIGN_STATUS_VALUES).optional().describe('Filter by status'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    category: 'read',
    handler: async (userId, { status }) => {
      const rows = await prisma.campaign.findMany({
        where: { userId, agentBlocked: false, ...(status ? { status } : {}) },
        include: { socialAccounts: { select: SAFE_SOCIAL_ACCOUNT_SELECT }, _count: { select: { posts: true } } }
      });
      const campaigns = rows.map((campaign) => ({ ...campaign, url: appUrls.campaign(campaign.id) }));
      return { text: JSON.stringify(campaigns), structuredContent: { campaigns } };
    }
  });

  tools.push({
    name: 'update_campaign',
    title: 'Update Campaign',
    description: 'Updates a social media campaign. Returns the campaign "url" so the change can be linked back to the user.',
    inputSchema: {
      campaignId: z.string().min(1),
      name: z.string().min(1).max(200).optional(),
      description: z.string().max(5000).optional(),
      status: z.enum(CAMPAIGN_STATUS_VALUES).optional(),
      socialAccountIds: z.array(z.string().min(1)).max(100).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    category: 'mutate',
    requiresConfirmation: true,
    handler: async (userId, { campaignId, name, description, status, socialAccountIds }) => {
      const campaign = await prisma.campaign.findUnique({ where: { id: campaignId }});
      if (!campaign || campaign.userId !== userId) throw new Error("Campaign not found");
      const ownedSocialAccountIds = await resolveOwnedSocialAccountIds(prisma, userId, socialAccountIds);
      const updated = await prisma.campaign.update({
        where: { id: campaignId },
        data: {
          ...(name !== undefined && { name: name.trim() }),
          ...(description !== undefined && { description: description.trim() || null }),
          ...(status && { status }),
          ...(ownedSocialAccountIds ? {
            socialAccounts: { set: ownedSocialAccountIds.map((id: string) => ({ id })) }
          } : {})
        },
        include: { socialAccounts: { select: SAFE_SOCIAL_ACCOUNT_SELECT } }
      });
      publishChange(userId, { resource: 'campaign', action: 'updated', id: updated.id });
      const payload = { ...updated, url: appUrls.campaign(updated.id) };
      return { text: JSON.stringify(payload), structuredContent: payload };
    }
  });

  tools.push({
    name: 'create_post',
    title: 'Create Post',
    description: 'Creates a new post in a campaign. Returns the post "url" (and its "campaignUrl") — show the post url so the user can open it.',
    inputSchema: {
      campaignId: z.string().min(1),
      textContent: z.string().max(28000).optional(),
      aiGenerated: z.boolean().optional().describe('Whether the post is disclosed as AI-generated to channels that label it (X made_with_ai, Threads is_made_with_ai, DeviantArt is_ai_generated). New posts default to true.'),
      tags: postTagsInput.optional().describe('The post\'s tags, without "#" (at most 30, each up to 50 characters). Sent as DeviantArt tags, after the hashtags in the text, and as the Threads topic (first tag only); X and Instagram have no tag field and do not get them. Replaces the post\'s tags; pass [] to clear them.'),
      scheduledAt: z.string().optional().describe('ISO date string (e.g. 2026-05-01T12:00:00Z)'),
      status: z.enum(MCP_POST_STATUS_VALUES).optional().describe('draft or scheduled'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    category: 'mutate',
    requiresConfirmation: true,
    handler: async (userId, { campaignId, textContent, aiGenerated, tags, scheduledAt, status }) => {
      const campaign = await prisma.campaign.findUnique({ where: { id: campaignId }});
      if (!campaign || campaign.userId !== userId) throw new Error("Campaign not found");
      const parsedScheduledAt = parseScheduledAt(scheduledAt);
      const nextStatus = status || (parsedScheduledAt ? 'scheduled' : 'draft');
      if (nextStatus === 'scheduled') {
        if (!parsedScheduledAt) throw new Error('scheduledAt is required when creating a scheduled post');
        await assertCampaignHasActiveSocialAccount(prisma, campaignId);
      }
      const post = await prisma.post.create({
        data: {
          userId,
          campaignId,
          textContent: textContent?.trim() || undefined,
          ...(aiGenerated !== undefined && { aiGenerated }),
          ...(tags !== undefined && { tags: normalizePostTags(tags) }),
          scheduledAt: parsedScheduledAt,
          status: nextStatus,
        }
      });
      publishChange(userId, { resource: 'post', action: 'created', id: post.id, campaignId: post.campaignId });
      const payload = {
        ...post,
        url: appUrls.campaignPost(post.campaignId, post.id),
        campaignUrl: appUrls.campaign(post.campaignId),
      };
      return { text: JSON.stringify(payload), structuredContent: payload };
    }
  });

  tools.push({
    name: 'list_posts',
    title: 'List Posts',
    description: `List the posts inside one campaign, newest first. This is how you get a postId — list_campaigns only reports how many posts a campaign has, and every other post tool requires an id.

Each entry carries the post's "url", its status and schedule, a short "textPreview" (with "textLength" for the true size), and "mediaCount". When you need a post's full copy, call get_post_text with its postId; for its media and publishing history, call get_post.`,
    inputSchema: {
      campaignId: z.string().min(1).describe('The campaign to list posts for (from list_campaigns)'),
      status: z.enum(POST_STATUS_FILTER_VALUES).optional().describe('Optional: only return posts in this status'),
      page: z.number().int().min(1).default(1).describe('Page number (default 1)'),
      limit: z.number().int().min(1).max(100).default(25).describe('Posts per page (default 25)'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    category: 'read',
    handler: async (userId, input) => {
      const { campaignId, status, page, limit } = input as {
        campaignId: string;
        status?: string;
        page: number;
        limit: number;
      };
      const campaign = await prisma.campaign.findFirst({
        where: { id: campaignId, userId },
        select: { id: true, name: true },
      });
      if (!campaign) throw new Error("Campaign not found");

      const where = { campaignId, userId, ...(status ? { status } : {}) };
      const total = await prisma.post.count({ where });
      const pages = Math.max(1, Math.ceil(total / limit));
      const rows = await prisma.post.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        select: {
          id: true,
          textContent: true,
          status: true,
          scheduledAt: true,
          createdAt: true,
          updatedAt: true,
          _count: { select: { media: true } },
        },
      });

      const posts = rows.map((post) => {
        const preview = truncateContent(post.textContent ?? '', MAX_POST_PREVIEW_CHARS);
        return {
          postId: post.id,
          url: appUrls.campaignPost(campaignId, post.id),
          textPreview: preview.text,
          textTruncated: preview.truncated,
          textLength: preview.originalLength,
          status: post.status,
          scheduledAt: post.scheduledAt,
          mediaCount: post._count.media,
          createdAt: post.createdAt,
          updatedAt: post.updatedAt,
        };
      });

      const response = {
        campaignId,
        campaignUrl: appUrls.campaign(campaignId),
        campaignName: campaign.name,
        posts,
        total,
        page,
        pages,
        ...paginationHints(page, pages),
      };
      return { text: JSON.stringify(response, null, 2), structuredContent: response };
    }
  });

  tools.push({
    name: 'get_post',
    title: 'Get Post',
    description: 'Get details of a specific post, including the post "url" and its "campaignUrl" for linking back to Remix Studio.',
    inputSchema: {
      postId: z.string().min(1),
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    category: 'read',
    handler: async (userId, { postId }) => {
      const post = await prisma.post.findFirst({
        where: { id: postId, userId },
        include: { media: { orderBy: { position: 'asc' } }, executions: true }
      });
      if (!post) throw new Error("Post not found");
      const payload = {
        ...post,
        // A processed file's size is a BigInt, which JSON.stringify refuses.
        media: post.media.map((media) => ({ ...media, size: media.size != null ? Number(media.size) : null })),
        url: appUrls.campaignPost(post.campaignId, post.id),
        campaignUrl: appUrls.campaign(post.campaignId),
      } satisfies PostViewResult;
      return { text: JSON.stringify(payload), structuredContent: payload };
    }
  });

  tools.push({
    name: 'get_post_text',
    title: 'Get Post Text',
    description: 'Read only the text content and basic status metadata for a specific campaign post. Use this before update_post_text when revising post copy.',
    inputSchema: {
      postId: z.string().min(1),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    category: 'read',
    handler: async (userId, { postId }) => {
      const post = await prisma.post.findFirst({
        where: { id: postId, userId },
        select: {
          id: true,
          campaignId: true,
          textContent: true,
          aiGenerated: true,
          tags: true,
          status: true,
          scheduledAt: true,
          createdAt: true,
          updatedAt: true,
          campaign: { select: { id: true, name: true } },
        },
      });
      if (!post) throw new Error("Post not found");
      const payload = {
        postId: post.id,
        url: appUrls.campaignPost(post.campaignId, post.id),
        campaignId: post.campaignId,
        campaignUrl: appUrls.campaign(post.campaignId),
        campaignName: post.campaign?.name ?? null,
        textContent: post.textContent ?? '',
        textLength: (post.textContent ?? '').length,
        aiGenerated: post.aiGenerated,
        tags: post.tags,
        status: post.status,
        scheduledAt: post.scheduledAt,
        createdAt: post.createdAt,
        updatedAt: post.updatedAt,
      };
      return { text: JSON.stringify(payload), structuredContent: payload };
    }
  });

  tools.push({
    name: 'update_post',
    title: 'Update Post',
    description: 'Update a post in a campaign.',
    inputSchema: {
      postId: z.string().min(1),
      textContent: z.string().max(28000).optional(),
      aiGenerated: z.boolean().optional().describe('Whether the post is disclosed as AI-generated to channels that label it (X made_with_ai, Threads is_made_with_ai, DeviantArt is_ai_generated). New posts default to true.'),
      tags: postTagsInput.optional().describe('The post\'s tags, without "#" (at most 30, each up to 50 characters). Sent as DeviantArt tags, after the hashtags in the text, and as the Threads topic (first tag only); X and Instagram have no tag field and do not get them. Replaces the post\'s tags; pass [] to clear them.'),
      scheduledAt: z.string().optional().describe('ISO date string; pass an empty string to unset'),
      status: z.enum(MCP_POST_STATUS_VALUES).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    category: 'mutate',
    requiresConfirmation: true,
    handler: async (userId, { postId, textContent, aiGenerated, tags, scheduledAt, status }) => {
      const post = await prisma.post.findUnique({ where: { id: postId }});
      if (!post || post.userId !== userId) throw new Error("Post not found");
      const hasScheduledAtUpdate = scheduledAt !== undefined;
      const parsedScheduledAt = parseScheduledAt(scheduledAt);
      const nextScheduledAt = hasScheduledAtUpdate ? (parsedScheduledAt ?? null) : post.scheduledAt;
      const nextStatus = status ?? post.status;
      if (nextStatus === 'scheduled') {
        if (!nextScheduledAt) throw new Error('scheduledAt is required when setting status to scheduled');
        await assertCampaignHasActiveSocialAccount(prisma, post.campaignId);
        await assertPostMediaReady(prisma, postId);
      }
      const updated = await prisma.post.update({
        where: { id: postId },
        data: {
          ...(textContent !== undefined && { textContent: textContent.trim() || null }),
          ...(aiGenerated !== undefined && { aiGenerated }),
          ...(tags !== undefined && { tags: normalizePostTags(tags) }),
          ...(hasScheduledAtUpdate && { scheduledAt: nextScheduledAt }),
          ...(status !== undefined && { status })
        }
      });
      publishChange(userId, { resource: 'post', action: 'updated', id: updated.id, campaignId: updated.campaignId });
      const payload = {
        ...updated,
        url: appUrls.campaignPost(updated.campaignId, updated.id),
        campaignUrl: appUrls.campaign(updated.campaignId),
      };
      return { text: JSON.stringify(payload), structuredContent: payload };
    }
  });

  tools.push({
    name: 'update_post_text',
    title: 'Update Post Text',
    description: 'Update only the text content for a campaign post. Use get_post_text first when editing existing copy so the assistant can preserve unchanged text intentionally.',
    inputSchema: {
      postId: z.string().min(1),
      textContent: z.string().max(28000).describe('Replacement post text. Pass an empty string to clear the post text.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    category: 'mutate',
    requiresConfirmation: true,
    handler: async (userId, { postId, textContent }) => {
      const post = await prisma.post.findUnique({ where: { id: postId }});
      if (!post || post.userId !== userId) throw new Error("Post not found");
      const nextTextContent = textContent.trim() || null;
      const updated = await prisma.post.update({
        where: { id: postId },
        data: { textContent: nextTextContent },
        select: {
          id: true,
          campaignId: true,
          textContent: true,
          status: true,
          scheduledAt: true,
          updatedAt: true,
          campaign: { select: { id: true, name: true } },
        },
      });
      publishChange(userId, { resource: 'post', action: 'updated', id: updated.id, campaignId: updated.campaignId });
      const payload = {
        postId: updated.id,
        url: appUrls.campaignPost(updated.campaignId, updated.id),
        campaignId: updated.campaignId,
        campaignUrl: appUrls.campaign(updated.campaignId),
        campaignName: updated.campaign?.name ?? null,
        textContent: updated.textContent ?? '',
        textLength: (updated.textContent ?? '').length,
        status: updated.status,
        scheduledAt: updated.scheduledAt,
        updatedAt: updated.updatedAt,
        previousTextLength: (post.textContent ?? '').length,
        message: 'Post text updated successfully.',
      };
      return { text: JSON.stringify(payload), structuredContent: payload };
    }
  });

  tools.push({
    name: 'add_media_to_post',
    title: 'Add Media to Post',
    description: `Add one image or video to the end of an existing post. Give exactly one of: source (an album or library item), uploadId (a file uploaded with create_upload), or sourceUrl (a stored image or video key from get_library_items, get_album_items or get_post). The post gets its own copy, with the watermark drawn on an image (default "saved"), and it is ready at once. For many posts at a time, use create_posts_from_album_items.`,
    inputSchema: {
      postId: z.string().min(1),
      source: mediaSourceSchema.optional().describe('An album item { itemId, projectId } or a library item { itemId, libraryId }.'),
      uploadId: z.string().min(1).optional().describe('A ready image or video upload from create_upload.'),
      sourceUrl: z.string().min(1).optional().describe('Internal storage key for media owned by the authenticated user.'),
      type: z.enum(POST_MEDIA_TYPE_VALUES).optional().describe('image, video, or gif. Required with sourceUrl; otherwise taken from the file. A GIF is stored as a still image.'),
      ...watermarkInputShape('saved'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    category: 'mutate',
    requiresConfirmation: true,
    handler: async (userId, input) => {
      const { postId, source, sourceUrl, uploadId, type } = input;
      if ([source, sourceUrl, uploadId].filter(Boolean).length !== 1) return errorResult('Pass exactly one of source, uploadId or sourceUrl.');
      const post = await prisma.post.findUnique({ where: { id: postId }});
      if (!post || post.userId !== userId) throw new Error("Post not found");

      let item: ImportMediaInput;
      if (source) {
        try {
          [item] = await campaignMedia.resolveImportSources(userId, [toImportSource(source)]);
        } catch (error: any) {
          return errorResult(error?.message || 'Media item not found');
        }
        if (type && (type === 'video') !== (item.mediaType === 'video')) return errorResult(`type "${type}" does not match the item, which is ${item.mediaType}.`);
      } else if (uploadId) {
        let upload: ReadyStagedUpload;
        try {
          [upload] = await resolveReadyStagedUploads(prisma, userId, [uploadId]);
        } catch (error) {
          return stagedUploadErrorResult(error);
        }
        if (upload.kind === 'audio') return errorResult('Posts take images and videos; this upload is audio.');
        const uploadType = upload.kind === 'video' ? 'video' : upload.mimeType === 'image/gif' ? 'gif' : 'image';
        if (type && type !== uploadType) return errorResult(`type "${type}" does not match the upload, which is ${uploadType}.`);
        item = {
          mediaType: upload.kind === 'video' ? 'video' : 'image',
          rawValue: upload.storageKey,
          thumbnailValue: upload.thumbnailKey,
          optimizedValue: upload.optimizedKey,
          rawSize: Number(upload.size),
        };
      } else {
        if (!type) return errorResult('type is required with sourceUrl.');
        const key = await assertPostMediaSourceAllowed(prisma, userId, post.campaignId, sourceUrl);
        item = { mediaType: type === 'video' ? 'video' : 'image', rawValue: key };
      }

      let watermarkSetting: PostWatermarkConfig | null;
      try {
        watermarkSetting = await campaignMedia.resolveWatermarkOption(userId, watermarkOptionFromInput(input), 'saved');
      } catch (error: any) {
        return errorResult(error?.message || 'Invalid watermark settings');
      }

      let stored;
      try {
        [stored] = await campaignMedia.addMediaToPost(userId, post, [{ kind: 'stored', item }], watermarkSetting);
      } catch (error) {
        if (error instanceof StorageLimitError) return errorResult(error.message);
        throw error;
      }
      const media = await prisma.postMedia.findUnique({ where: { id: stored.id } });
      publishChange(userId, { resource: 'post', action: 'updated', id: post.id, campaignId: post.campaignId });
      const payload = {
        ...media,
        size: media?.size == null ? media?.size : Number(media.size),
        watermarked: stored.watermarked,
        campaignId: post.campaignId,
        postUrl: appUrls.campaignPost(post.campaignId, post.id),
        campaignUrl: appUrls.campaign(post.campaignId),
      };
      return { text: JSON.stringify(payload), structuredContent: payload };
    }
  });

  tools.push({
    name: 'schedule_post',
    title: 'Schedule Post',
    description: 'Update a post status to "scheduled" and set the scheduled time.',
    inputSchema: {
      postId: z.string().min(1),
      scheduledAt: z.string().describe('ISO date string (e.g. 2026-05-01T12:00:00Z)'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    category: 'mutate',
    requiresConfirmation: true,
    handler: async (userId, { postId, scheduledAt }) => {
      const post = await prisma.post.findUnique({ where: { id: postId }});
      if (!post || post.userId !== userId) throw new Error("Post not found");
      const parsedScheduledAt = parseScheduledAt(scheduledAt);
      if (!parsedScheduledAt) throw new Error('scheduledAt is required');
      await assertCampaignHasActiveSocialAccount(prisma, post.campaignId);
      await assertPostMediaReady(prisma, postId);

      const updated = await prisma.post.update({
        where: { id: postId },
        data: {
          scheduledAt: parsedScheduledAt,
          status: 'scheduled'
        }
      });
      publishChange(userId, { resource: 'post', action: 'updated', id: updated.id, campaignId: updated.campaignId });
      const payload = {
        ...updated,
        url: appUrls.campaignPost(updated.campaignId, updated.id),
        campaignUrl: appUrls.campaign(updated.campaignId),
      };
      return { text: JSON.stringify(payload), structuredContent: payload };
    }
  });

  tools.push(...createUltraHdrTools(deps));
  tools.push(...createCampaignMediaTools(deps));
  tools.push(...createProjectGroupTools(deps));
  tools.push(...createProjectNoteTools(deps));

  return tools.map((tool) => withTrashedProjectsHidden(withAgentAccess(tool, deps), repository));
}

/** Every project id an input names, at any depth (`project_id`, `projectId`, and those of listed items). */
export function projectIdsInToolInput(input: unknown): string[] {
  return idsInToolInput(input, ['project_id', 'projectId']);
}

/**
 * A project in the recycle bin is not found by any tool, the same as one that
 * does not exist, whichever repository call the tool itself goes on to make.
 */
function withTrashedProjectsHidden(tool: AssistantToolDefinition, repository: IRepository): AssistantToolDefinition {
  const handler = tool.handler;
  return {
    ...tool,
    handler: async (userId, input, context) => {
      const ids = projectIdsInToolInput(input);
      if (ids.length > 0) {
        const [binned] = await repository.getTrashedProjectIds(userId, ids);
        if (binned) return { text: JSON.stringify({ error: `Project "${binned}" not found.` }), isError: true };
      }
      return handler(userId, input, context);
    },
  };
}
