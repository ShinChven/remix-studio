import { normalizeUltraHdrParams } from '../../src/lib/ultra-hdr-params';
import { Hono } from 'hono';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { PrismaClient } from '@prisma/client';
import { projectDefaultUltraHdrParams } from '../services/ultra-hdr/constants';
import { UltraHdrPresetService } from '../services/ultra-hdr/presets';
import { parseUltraHdrSettings, UltraHdrSettingsError } from '../services/ultra-hdr/settings-input';
import { readWorkflowInput, WorkflowConflictError, WorkflowInputError, WorkflowWipeError } from '../db/workflow-guard';
import { authMiddleware, adminOnly, JwtPayload } from '../auth/auth';
import { IRepository } from '../db/repository';
import { ProjectMergeBlockedError, ProjectMergeConflictError } from '../db/project-repository';
import { isMissingObjectError, S3Storage } from '../storage/s3-storage';
import { QueueManager } from '../queue/queue-manager';
import { ExportManager } from '../queue/export-manager';
import { DeliveryManager } from '../queue/delivery-manager';
import { ProjectImportManager } from '../queue/project-import-manager';
import type { ProjectDeletion } from '../services/project-deletion';
import {
  ProjectExportError,
  startProjectAlbumExport,
  startProjectBundleExport,
} from '../services/project-export';
import {
  AlbumRenameError,
  basenameFromKey,
  renameAlbumItems,
} from '../services/album-rename';
import { previewRawPurge, purgeRawImages, RawPurgeError, type RawPurgeScope } from '../services/album-raw-purge';
import { ProjectAssetsService } from '../services/project-assets';
import { ReferenceThumbnails } from '../services/media-variants';
import { mapWithConcurrency } from '../utils/concurrency';
import { isDriveItemId } from '../services/drive';
import { driveErrorAnswer, withDriveConnection } from '../services/drive/connections';
import { checkStorageLimit } from '../utils/storage-check';
import { imageDimensions } from '../utils/image-utils';
import { normalizeWorkflowForStorage, stripToKey } from '../utils/storage-keys';
import { ForeignFileError } from '../utils/storage-ownership';
import { copyFilesToLibrary } from '../services/library-copies';
import { UserRepository } from '../auth/user-repository';
import type { ProviderRepository } from '../db/provider-repository';
import { composeDraftJobs, seededRandom } from '../services/draft-jobs';
import { buildRemixJobs, readImageInfo } from '../services/remix-drafts';
import { REMIX_SOURCE, normalizeImageFormat } from '../../src/lib/remix-size';
import { estimatePromptLength, isPromptOverLimit, truncatePromptToLimit } from '../../src/types';
import type { WorkflowItem, Job, JobLora, Project, LibraryItem, QueueMonitorView, AlbumItem, AlbumItemSort, ComfyWorkflow, CivitaiGenerationConfig } from '../../src/types';
import { normalizeComfyAddress, parseComfyWorkflow } from '../../src/lib/comfyWorkflow';
import { civitaiWorkflowItemsFromParams, sanitizeCivitaiConfig } from '../../src/lib/civitai';
import { runnerLoraValue, sanitizeLoras } from '../../src/lib/runnerLoras';
import { projectMediaType } from '../../src/lib/project-media';
import type { ProjectEventPublisher, ProjectLiveEventReason } from '../live/project-live-hub';
import type { LiveEventPublisher } from '../live/user-live-hub';
import { exportMaxDimensionSchema, normalizePostWatermarkPayload, postWatermarkSettingSchema } from '../utils/watermark';
import {
  describeQuickWatermarkSource,
  findAlbumWatermarkSource,
  QuickWatermarkError,
  renderQuickWatermark,
} from '../services/quick-watermark';

type Variables = { user: JwtPayload };

/** Storage round trips kept in flight at once by the album move. */
const STORAGE_CONCURRENCY = 16;

/** Most drafts one generate request may add. */
const MAX_GENERATED_DRAFTS = 10000;
/** Album items one remix request may cover. */
const MAX_REMIX_ITEMS = 500;
/** Image headers read at once when a remix inspects its sources. */
const REMIX_INSPECT_CONCURRENCY = 8;

/** Presign an S3 key if it looks like one (not already a URL), or re-sign an expired presigned URL */
async function presignIfKey(value: string, storage: S3Storage): Promise<string> {
  if (!value || value.startsWith('data:')) return value;
  if (!value.startsWith('http')) {
    return storage.getPresignedUrl(value);
  }
  // If it's a presigned URL that was accidentally stored, extract the key and re-sign
  const key = stripToKey(value, storage.getBucketName());
  if (key && key !== value) {
    return storage.getPresignedUrl(key);
  }
  return value;
}

/**
 * Strip presigned URLs back to bare S3 keys on everything a job carries: its
 * media contexts and the workflow snapshot kept for "reuse". The snapshot is
 * read back weeks later, so storing a signed URL would hand the reuse flow a
 * link that has long since expired.
 */
function normalizeJobsForStorage(jobs: Job[], bucket: string): Job[] {
  return jobs.map((job) => {
    const imageContexts = job.imageContexts
      ? job.imageContexts.map(ctx => stripToKey(ctx, bucket) || ctx)
      : job.imageContexts;
    const videoContexts = job.videoContexts
      ? job.videoContexts.map(ctx => stripToKey(ctx, bucket) || ctx)
      : job.videoContexts;
    const audioContexts = job.audioContexts
      ? job.audioContexts.map(ctx => stripToKey(ctx, bucket) || ctx)
      : job.audioContexts;
    const workflowSnapshot = job.workflowSnapshot
      ? normalizeWorkflowForStorage(job.workflowSnapshot, bucket)
      : job.workflowSnapshot;
    const comfyInputs = Array.isArray(job.comfyInputs)
      ? job.comfyInputs
        .filter((input) => input && typeof input.nodeId === 'string' && typeof input.input === 'string' && typeof input.value === 'string')
        .map((input) => ({
          nodeId: input.nodeId,
          input: input.input,
          kind: (['image', 'video', 'audio'].includes(input.kind) ? input.kind : 'text') as typeof input.kind,
          value: input.kind === 'text' ? input.value : (stripToKey(input.value, bucket) || input.value),
        }))
      : job.comfyInputs;
    const civitaiParams = job.civitaiParams !== undefined ? sanitizeCivitaiConfig(job.civitaiParams) : undefined;
    const loras = job.loras !== undefined ? sanitizeLoras(job.loras) : undefined;
    return { ...job, imageContexts, videoContexts, audioContexts, workflowSnapshot, comfyInputs, civitaiParams, loras };
  });
}

/** Largest API-format workflow a ComfyUI project stores. */
const MAX_COMFY_WORKFLOW_BYTES = 5 * 1024 * 1024;
const MAX_COMFY_PASSWORD_LENGTH = 1024;

type ComfyFields = { comfyUrl?: string | null; comfyWorkflow?: ComfyWorkflow | null; comfyPassword?: string | null };
type ComfyFieldsResult = ({ ok: true } & ComfyFields) | { ok: false; error: string };

/**
 * Validate the ComfyUI fields of a project body. An empty URL or password, or
 * a `null` workflow, clears the field; anything not sent is left untouched.
 */
function readComfyFields(body: any): ComfyFieldsResult {
  const result: { ok: true } & ComfyFields = { ok: true };

  if (typeof body?.comfyUrl === 'string') {
    if (!body.comfyUrl.trim()) {
      result.comfyUrl = null;
    } else {
      try {
        result.comfyUrl = normalizeComfyAddress(body.comfyUrl);
      } catch (e: any) {
        return { ok: false, error: e?.message || 'Invalid ComfyUI URL' };
      }
    }
  } else if (body?.comfyUrl === null) {
    result.comfyUrl = null;
  }

  if (body?.comfyWorkflow === null) {
    result.comfyWorkflow = null;
  } else if (body?.comfyWorkflow !== undefined) {
    if (JSON.stringify(body.comfyWorkflow).length > MAX_COMFY_WORKFLOW_BYTES) {
      return { ok: false, error: 'ComfyUI workflow is too large' };
    }
    const parsed = parseComfyWorkflow(body.comfyWorkflow);
    if (parsed.ok === false) {
      return { ok: false, error: parsed.error === 'ui-format'
        ? 'ComfyUI workflow must be exported in API format'
        : 'Invalid ComfyUI workflow' };
    }
    result.comfyWorkflow = parsed.workflow;
  }

  // Kept exactly as typed: a password may legitimately start or end with a space.
  if (typeof body?.comfyPassword === 'string') {
    if (body.comfyPassword.length > MAX_COMFY_PASSWORD_LENGTH) {
      return { ok: false, error: 'ComfyUI password is too long' };
    }
    result.comfyPassword = body.comfyPassword === '' ? null : body.comfyPassword;
  } else if (body?.comfyPassword === null) {
    result.comfyPassword = null;
  }

  return result;
}

/**
 * Rebuild a one-combination workflow from a finished result's own prompt and
 * media references. Used when the job behind a result predates workflow
 * snapshots (or lost its snapshot to an older bulk-save bug): reusing it
 * reproduces exactly that result rather than the recipe that varied it, so
 * callers are told the workflow was reconstructed.
 */
function reconstructWorkflowSnapshot(source: {
  prompt?: string;
  imageContexts?: string[];
  videoContexts?: string[];
  audioContexts?: string[];
  civitaiParams?: CivitaiGenerationConfig;
  loras?: JobLora[];
}): WorkflowItem[] {
  const items: WorkflowItem[] = [];
  // Fresh ids: these become real workflow items on the project the moment the
  // user confirms, and must not collide with anything already stored.
  const push = (type: WorkflowItem['type'], value: string, civitai?: WorkflowItem['civitai']) => {
    items.push({ id: randomUUID(), type, value, order: items.length, ...(civitai ? { civitai } : {}) });
  };

  // A Civitai result also brings back its checkpoint, LoRAs and negative prompt.
  const civitaiItems = civitaiWorkflowItemsFromParams(source.civitaiParams);
  civitaiItems.filter((item) => item.type === 'model').forEach((item) => push(item.type, item.value, item.civitai));
  const prompt = source.prompt?.trim();
  if (prompt) push('text', prompt);
  civitaiItems.filter((item) => item.type !== 'model').forEach((item) => push(item.type, item.value, item.civitai));
  source.imageContexts?.forEach((value) => value && push('image', value));
  source.videoContexts?.forEach((value) => value && push('video', value));
  source.audioContexts?.forEach((value) => value && push('audio', value));
  // Every LoRA applied to the result, so each gets a step of its own.
  for (const lora of source.loras ?? []) {
    items.push({ id: randomUUID(), type: 'lora', value: runnerLoraValue([lora]), order: items.length, runnerLora: { options: [lora] } });
  }

  return items;
}

/**
 * Sign the files jobs carry, and add a thumbnail for each image reference: until
 * a job finishes it has no picture of its own, and its references are originals.
 */
export async function signJobs(userId: string, jobs: Job[], storage: S3Storage, referenceThumbnails: Pick<ReferenceThumbnails, 'find'>): Promise<Job[]> {
  const bucket = storage.getBucketName();
  const referenceKey = (value: string) => stripToKey(value, bucket) ?? value;
  const thumbnails = await referenceThumbnails.find(userId, jobs.flatMap((job) => (job.imageContexts ?? []).map(referenceKey)));

  // Jobs of one batch share their references. Signing a file once per list is
  // less work, and gives the browser one address to load instead of several.
  const signed = new Map<string, Promise<string>>();
  const sign = (value: string) => {
    let url = signed.get(value);
    if (!url) signed.set(value, (url = presignIfKey(value, storage)));
    return url;
  };
  const signAll = (values?: string[]) => values ? Promise.all(values.map(sign)) : values;

  return Promise.all(
    jobs.map(async (job) => {
      let size = job.size;
      let optimizedSize = job.optimizedSize;
      let thumbnailSize = job.thumbnailSize;

      if (!size && job.imageUrl) {
        try {
          const s3Size = await storage.getSize(job.imageUrl);
          if (s3Size) size = s3Size;
        } catch (e) {
          console.warn(`Failed to recover size for job ${job.id}:`, e);
        }
      }
      if (!optimizedSize && job.optimizedUrl) {
        try {
          const s3Size = await storage.getSize(job.optimizedUrl);
          if (s3Size) optimizedSize = s3Size;
        } catch (e) {
          console.warn(`Failed to recover optimizedSize for job ${job.id}:`, e);
        }
      }
      if (!thumbnailSize && job.thumbnailUrl) {
        try {
          const s3Size = await storage.getSize(job.thumbnailUrl);
          if (s3Size) thumbnailSize = s3Size;
        } catch (e) {
          console.warn(`Failed to recover thumbnailSize for job ${job.id}:`, e);
        }
      }

      const imageUrl = job.imageUrl ? await sign(job.imageUrl) : job.imageUrl;
      const thumbnailUrl = job.thumbnailUrl ? await sign(job.thumbnailUrl) : job.thumbnailUrl;
      const optimizedUrl = job.optimizedUrl ? await sign(job.optimizedUrl) : job.optimizedUrl;
      const imageContexts = await signAll(job.imageContexts);
      const videoContexts = await signAll(job.videoContexts);
      const audioContexts = await signAll(job.audioContexts);
      const contextThumbnails = (job.imageContexts ?? []).map((ctx) => thumbnails.get(referenceKey(ctx)));
      const imageContextThumbnails = contextThumbnails.some(Boolean)
        ? await Promise.all(contextThumbnails.map((key) => key ? sign(key) : null))
        : undefined;
      return { ...job, imageUrl, thumbnailUrl, optimizedUrl, imageContexts, imageContextThumbnails, videoContexts, audioContexts, size, optimizedSize, thumbnailSize };
    })
  );
}

const ALBUM_ITEM_SORTS: AlbumItemSort[] = ['newest', 'oldest', 'name-asc', 'name-desc'];

/**
 * Read the album tag filter from a request — a comma-separated `tags` query
 * param on reads, or a `filterTags` array on the batch write body — plus how
 * multiple tags combine. Defaults to `all` (an item must carry every tag).
 */
function readAlbumTagFilter(
  c: { req: { query: (name: string) => string | undefined } },
  body?: any,
): { tags?: string[]; tagMatch: 'all' | 'any' } {
  const raw = body ? body.filterTags : c.req.query('tags');
  const parsed = typeof raw === 'string'
    ? raw.split(',')
    : Array.isArray(raw) ? raw : [];
  const tags = parsed
    .filter((tag: unknown): tag is string => typeof tag === 'string')
    .map((tag: string) => tag.trim())
    .filter(Boolean);
  const matchRaw = body ? body.tagMatch : c.req.query('tagMatch');
  return { tags: tags.length > 0 ? tags : undefined, tagMatch: matchRaw === 'any' ? 'any' : 'all' };
}

export async function signAlbumItems(album: AlbumItem[], storage: S3Storage): Promise<AlbumItem[]> {
  return Promise.all(
    album.map(async (item) => {
      let size = item.size;
      let optimizedSize = item.optimizedSize;
      let thumbnailSize = item.thumbnailSize;

      if (!size && item.imageUrl) {
        try {
          const s3Size = await storage.getSize(item.imageUrl);
          if (s3Size) size = s3Size;
        } catch (e) {
          console.warn(`Failed to recover size for album item ${item.id}:`, e);
        }
      }
      if (!optimizedSize && item.optimizedUrl) {
        try {
          const s3Size = await storage.getSize(item.optimizedUrl);
          if (s3Size) optimizedSize = s3Size;
        } catch (e) {
          console.warn(`Failed to recover optimizedSize for album item ${item.id}:`, e);
        }
      }
      if (!thumbnailSize && item.thumbnailUrl) {
        try {
          const s3Size = await storage.getSize(item.thumbnailUrl);
          if (s3Size) thumbnailSize = s3Size;
        } catch (e) {
          console.warn(`Failed to recover thumbnailSize for album item ${item.id}:`, e);
        }
      }

      const imageUrl = await presignIfKey(item.imageUrl, storage);
      const thumbnailUrl = item.thumbnailUrl ? await presignIfKey(item.thumbnailUrl, storage) : item.thumbnailUrl;
      const optimizedUrl = item.optimizedUrl ? await presignIfKey(item.optimizedUrl, storage) : item.optimizedUrl;
      const imageContexts = item.imageContexts ? await Promise.all(item.imageContexts.map(ctx => presignIfKey(ctx, storage))) : item.imageContexts;
      let hdr = item.hdr;
      if (hdr) {
        const [gainMapUrl, optGainMapUrl] = await Promise.all([
          hdr.gainMapUrl ? presignIfKey(hdr.gainMapUrl, storage) : Promise.resolve(undefined),
          hdr.optGainMapUrl ? presignIfKey(hdr.optGainMapUrl, storage) : Promise.resolve(undefined),
        ]);
        hdr = { ...hdr, gainMapUrl, optGainMapUrl };
      }
      return { ...item, imageUrl, thumbnailUrl, optimizedUrl, imageContexts, size, optimizedSize, thumbnailSize, ...(hdr ? { hdr } : {}) };
    })
  );
}

export async function signWorkflowItems(workflow: WorkflowItem[], storage: S3Storage): Promise<WorkflowItem[]> {
  return Promise.all(
    workflow.map(async (item) => {
      let size = item.size;
      if (!size && (item.type === 'image' || item.type === 'video' || item.type === 'audio') && item.value && !item.value.startsWith('data:')) {
        try {
          const s3Size = await storage.getSize(item.value);
          if (s3Size) size = s3Size;
        } catch (e) {
          console.warn(`Failed to recover size for workflow item ${item.id}:`, e);
        }
      }
      if (item.type === 'image' || item.type === 'video' || item.type === 'audio') {
        const value = await presignIfKey(item.value, storage);
        const thumbnailUrl = item.thumbnailUrl ? await presignIfKey(item.thumbnailUrl, storage) : item.thumbnailUrl;
        const optimizedUrl = item.optimizedUrl ? await presignIfKey(item.optimizedUrl, storage) : item.optimizedUrl;
        return { ...item, value, thumbnailUrl, optimizedUrl, size };
      }
      return item;
    })
  );
}

/**
 * Plan where each storage object behind a moved album item lands in the
 * destination project's folder.
 *
 * Keys are grouped by stem — `name.png`, `name.thumb.jpg` and `name.opt.jpg`
 * are one group — so a name already taken in the destination folder renames
 * the whole group together. The filename endpoint derives an item's thumbnail
 * and optimized keys from its main one, and would stop finding them if the
 * three drifted apart.
 */
async function planAlbumStorageMoves(
  keys: string[],
  sourcePrefix: string,
  destinationPrefix: string,
  storage: S3Storage,
  /**
   * Every key already in the destination folder, when the caller listed it.
   * A whole-project merge plans thousands of files, and one listing beats an
   * existence check per name.
   */
  takenKeys?: Set<string>,
): Promise<Record<string, string>> {
  type MoveGroup = { dir: string; stem: string; members: { key: string; suffix: string }[] };
  const groups = new Map<string, MoveGroup>();

  for (const key of keys) {
    if (!key.startsWith(sourcePrefix)) continue;
    const rest = key.slice(sourcePrefix.length);
    if (!rest) continue;
    const slash = rest.lastIndexOf('/');
    const dir = slash >= 0 ? rest.slice(0, slash + 1) : '';
    const base = slash >= 0 ? rest.slice(slash + 1) : rest;
    const dot = base.indexOf('.');
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const suffix = dot > 0 ? base.slice(dot) : '';
    const groupKey = `${dir}${stem}`;
    const group = groups.get(groupKey) ?? { dir, stem, members: [] };
    if (!group.members.some((member) => member.key === key)) group.members.push({ key, suffix });
    groups.set(groupKey, group);
  }

  const keyMap: Record<string, string> = {};
  const claimed = new Set<string>();

  for (const group of groups.values()) {
    let chosenStem: string | null = null;
    for (let attempt = 1; attempt <= 50; attempt++) {
      const candidate = attempt === 1 ? group.stem : `${group.stem}_${attempt}`;
      const paths = group.members.map((member) => `${destinationPrefix}${group.dir}${candidate}${member.suffix}`);
      if (paths.some((path) => claimed.has(path))) continue;
      const existing = takenKeys
        ? paths.map((path) => takenKeys.has(path))
        : await Promise.all(paths.map((path) => storage.exists(path)));
      if (existing.some(Boolean)) continue;
      chosenStem = candidate;
      break;
    }
    // Fifty taken names in one folder is not a case worth another round trip.
    if (!chosenStem) chosenStem = `${group.stem}_${randomUUID().slice(0, 8)}`;

    for (const member of group.members) {
      const destination = `${destinationPrefix}${group.dir}${chosenStem}${member.suffix}`;
      claimed.add(destination);
      keyMap[member.key] = destination;
    }
  }

  return keyMap;
}

/**
 * Every storage key inside `sourcePrefix` that album items, or the jobs behind
 * them, point at: results, thumbnails, context media, and the media inside a
 * job's workflow snapshot. A key outside the folder — a library file, a remote
 * URL — is a shared reference rather than something the items own, so it is
 * left out.
 */
function collectAlbumStorageKeys(items: AlbumItem[], jobs: Job[], sourcePrefix: string, bucket: string): string[] {
  const keys = new Set<string>();
  const collectKey = (value?: string) => {
    const key = stripToKey(value, bucket);
    if (key && key.startsWith(sourcePrefix)) keys.add(key);
  };
  const collectKeys = (values?: string[]) => (values || []).forEach(collectKey);

  for (const item of items) {
    collectKey(item.imageUrl);
    collectKey(item.thumbnailUrl);
    collectKey(item.optimizedUrl);
    collectKeys(item.imageContexts);
    collectKeys(item.videoContexts);
    collectKeys(item.audioContexts);
  }
  for (const job of jobs) {
    collectKey(job.imageUrl);
    collectKey(job.thumbnailUrl);
    collectKey(job.optimizedUrl);
    collectKeys(job.imageContexts);
    collectKeys(job.videoContexts);
    collectKeys(job.audioContexts);
    for (const step of job.workflowSnapshot || []) {
      if (step.type !== 'image' && step.type !== 'video' && step.type !== 'audio') continue;
      collectKey(step.value);
      collectKey(step.thumbnailUrl);
      collectKey(step.optimizedUrl);
    }
  }
  return Array.from(keys);
}

/**
 * Copy every object in a storage plan, and return how many sources were gone.
 *
 * A row can reference a file that is no longer in the bucket — a reference
 * image replaced in the workflow, a step deleted, a result cleaned up by the
 * orphan tool — and copying one of those throws. Only that specific error is
 * tolerated, and the key then drops out of the map so the row keeps the key it
 * had. Anything else (refused, throttled, a broken connection) still fails the
 * request, because silently skipping it would lose a live file.
 */
async function copyPlannedStorageObjects(keyMap: Record<string, string>, storage: S3Storage, logTag: string): Promise<number> {
  const missing = await mapWithConcurrency(
    Object.entries(keyMap),
    STORAGE_CONCURRENCY,
    async ([sourceKey, destinationKey]) => {
      try {
        await storage.copy(sourceKey, destinationKey);
        return null;
      } catch (e) {
        if (!isMissingObjectError(e)) throw e;
        return sourceKey;
      }
    },
  );
  let missingFiles = 0;
  for (const sourceKey of missing) {
    if (!sourceKey) continue;
    delete keyMap[sourceKey];
    missingFiles += 1;
  }
  if (missingFiles > 0) {
    console.warn(`[${logTag}] ${missingFiles} referenced file(s) are missing from storage and were left behind`);
  }
  return missingFiles;
}

/** The destination an album copy or move request names, read from its body. */
function readAlbumDestination(body: any) {
  return {
    destinationProjectId: typeof body?.destinationProjectId === 'string' ? body.destinationProjectId.trim() : '',
    newProjectName: typeof body?.newProjectName === 'string' ? body.newProjectName.trim() : '',
    newProjectId: typeof body?.newProjectId === 'string' ? body.newProjectId.trim() : '',
  };
}

export function createProjectRouter(repository: IRepository, userRepository: UserRepository, storage: S3Storage, exportStorage: S3Storage, queueManager: QueueManager, exportManager: ExportManager, deliveryManager: DeliveryManager, projectImportManager: ProjectImportManager, prisma: PrismaClient, providerRepository: ProviderRepository, projectDeletion: ProjectDeletion, projectEvents?: ProjectEventPublisher, liveEvents?: LiveEventPublisher) {
  const router = new Hono<{ Variables: Variables }>();

  const exportDeps = { repository, userRepository, storage, exportStorage, exportManager };
  const referenceThumbnails = new ReferenceThumbnails({ prisma, storage });

  // NOTE: /rename must be registered before /:id to avoid route shadowing
  router.post('/api/projects/rename', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const body = await c.req.json();
      const oldId = typeof body?.oldId === 'string' ? body.oldId : null;
      const newId = typeof body?.newId === 'string' ? body.newId : null;

      if (!oldId || !newId) return c.json({ error: 'Missing IDs' }, 400);

      const safeOldId = oldId.replace(/[^a-zA-Z0-9-_]/g, '_');
      const safeNewId = newId.replace(/[^a-zA-Z0-9-_]/g, '_');

      const oldPrefix = `${user.userId}/${safeOldId}/`;
      const newPrefix = `${user.userId}/${safeNewId}/`;

      await storage.rename(oldPrefix, newPrefix);

      // Update S3 keys in DB job and album records
      const project = await repository.getProject(user.userId, newId);
      if (project) {
        // Targeted rewrite — must NOT go through saveJobs, which now refuses
        // to overwrite server-controlled fields like imageUrl.
        await repository.rewriteJobStorageKeys(user.userId, newId, oldPrefix, newPrefix);

        const rewritePrefixedKey = (value?: string) => (
          value?.startsWith(oldPrefix) ? value.replace(oldPrefix, newPrefix) : value
        );
        const rewritePrefixedKeys = (values?: string[]) => {
          if (!values) return values;
          let changed = false;
          const rewritten = values.map((value) => {
            const next = rewritePrefixedKey(value);
            if (next !== value) changed = true;
            return next || value;
          });
          return changed ? rewritten : values;
        };

        // Update album item S3 keys
        const albumItems = await repository.getAllProjectAlbumItems(user.userId, newId);
        for (const item of albumItems) {
          const imageContexts = rewritePrefixedKeys(item.imageContexts);
          const videoContexts = rewritePrefixedKeys(item.videoContexts);
          const audioContexts = rewritePrefixedKeys(item.audioContexts);
          const imageUrl = rewritePrefixedKey(item.imageUrl);
          const thumbnailUrl = rewritePrefixedKey(item.thumbnailUrl);
          const optimizedUrl = rewritePrefixedKey(item.optimizedUrl);

          if (
            imageUrl !== item.imageUrl ||
            thumbnailUrl !== item.thumbnailUrl ||
            optimizedUrl !== item.optimizedUrl ||
            imageContexts !== item.imageContexts ||
            videoContexts !== item.videoContexts ||
            audioContexts !== item.audioContexts
          ) {
            await repository.addAlbumItem(user.userId, newId, {
              ...item,
              imageContexts,
              videoContexts,
              audioContexts,
              imageUrl,
              thumbnailUrl,
              optimizedUrl,
            });
          }
        }
      }

      return c.json({ success: true });
    } catch (e) {
      console.error('[POST /api/projects/rename]', e);
      return c.json({ error: 'Failed to rename project folder' }, 500);
    }
  });

  router.get('/api/projects', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const page = parseInt(c.req.query('page') || '1', 10);
      const limit = parseInt(c.req.query('limit') || '50', 10);
      const q = c.req.query('q');
      const rawStatus = c.req.query('status');
      const status: 'active' | 'archived' | 'all' | undefined =
        rawStatus === 'archived' || rawStatus === 'all' || rawStatus === 'active' ? rawStatus : undefined;
      const nameOnly = c.req.query('nameOnly') === 'true';
      const summary = c.req.query('summary') === 'true';
      const groupId = c.req.query('groupId') || undefined;

      const result = await repository.getUserProjects(user.userId, page, limit, q, status, nameOnly, summary, groupId);
      if (summary) return c.json(result);
      const signedItems = await Promise.all(
        result.items.map(async (p) => ({
          ...p,
          album: await signAlbumItems(p.album || [], storage),
        }))
      );
      return c.json({
        ...result,
        items: signedItems,
      });
    } catch (e: any) {
      if (e?.code === 'group_not_found') {
        return c.json({ error: 'Project group not found', code: 'group_not_found' }, 404);
      }
      console.error('[GET /api/projects]', e);
      return c.json({ error: 'Failed to list projects' }, 500);
    }
  });

  router.get('/api/queue-status', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const rawView = c.req.query('view');
      const view: QueueMonitorView = rawView === 'providers' ? 'providers' : 'projects';
      return c.json(await queueManager.getMonitorStatus(user.userId, view));
    } catch (e) {
      console.error('[GET /api/queue-status]', e);
      return c.json({ error: 'Failed to load queue status' }, 500);
    }
  });

  router.get('/api/queue-status/jobs', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.query('projectId')?.trim() || undefined;
      const providerId = c.req.query('providerId')?.trim() || undefined;
      if (Boolean(projectId) === Boolean(providerId)) {
        return c.json({ error: 'Choose projectId or providerId' }, 400);
      }
      const page = parseInt(c.req.query('page') || '1', 10);
      return c.json(await queueManager.getMonitorJobs(user.userId, { projectId, providerId }, Number.isFinite(page) ? page : 1));
    } catch (e) {
      console.error('[GET /api/queue-status/jobs]', e);
      return c.json({ error: 'Failed to load queue jobs' }, 500);
    }
  });

  router.delete('/api/queue-status/failed', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.query('projectId')?.trim() || undefined;
      const providerId = c.req.query('providerId')?.trim() || undefined;
      if (projectId && providerId) {
        return c.json({ error: 'Choose projectId or providerId, not both' }, 400);
      }
      return c.json(await queueManager.clearFailedJobs(user.userId, { projectId, providerId }));
    } catch (e) {
      console.error('[DELETE /api/queue-status/failed]', e);
      return c.json({ error: 'Failed to clear failed jobs' }, 500);
    }
  });

  router.get('/api/projects/:id', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      if (!projectId) return c.json({ error: 'Project id is required' }, 400);
      const project = await repository.getProject(user.userId, projectId);
      if (!project) return c.json({ error: 'Not found' }, 404);
      const sizes = await repository.getProjectSizes(user.userId, [projectId]);
      return c.json({ ...project, totalSize: sizes[projectId] || 0 });
    } catch (e) {
      console.error('[GET /api/projects/:id]', e);
      return c.json({ error: 'Failed to get project' }, 500);
    }
  });

  router.get('/api/projects/:id/workflow', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      if (!projectId) return c.json({ error: 'Project id is required' }, 400);
      const { items, workflowHash } = await repository.getProjectWorkflowState(user.userId, projectId);
      // The version a save passes back as ifWorkflowHash, to show which workflow it changed.
      c.header('X-Workflow-Hash', workflowHash);
      return c.json(await signWorkflowItems(items, storage));
    } catch (e) {
      console.error('[GET /api/projects/:id/workflow]', e);
      return c.json({ error: 'Failed to get workflow' }, 500);
    }
  });

  router.get('/api/projects/:id/jobs', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      if (!projectId) return c.json({ error: 'Project id is required' }, 400);
      const excludeStatusRaw = c.req.query('excludeStatus');
      const excludeStatus = excludeStatusRaw
        ? excludeStatusRaw.split(',').map((s) => s.trim()).filter(Boolean)
        : undefined;
      const jobs = await repository.getProjectJobs(user.userId, projectId, { excludeStatus });
      return c.json(await signJobs(user.userId, jobs, storage, referenceThumbnails));
    } catch (e) {
      console.error('[GET /api/projects/:id/jobs]', e);
      return c.json({ error: 'Failed to get jobs' }, 500);
    }
  });

  router.get('/api/projects/:id/jobs/completed', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      if (!projectId) return c.json({ error: 'Project id is required' }, 400);
      const page = parseInt(c.req.query('page') || '1', 10);
      const limit = parseInt(c.req.query('limit') || '500', 10);
      const sortRaw = c.req.query('sort');
      const sort: 'newest' | 'oldest' = sortRaw === 'oldest' ? 'oldest' : 'newest';
      const result = await repository.getProjectCompletedJobs(user.userId, projectId, { page, limit, sort });
      return c.json({
        ...result,
        items: await signJobs(user.userId, result.items, storage, referenceThumbnails),
      });
    } catch (e) {
      console.error('[GET /api/projects/:id/jobs/completed]', e);
      return c.json({ error: 'Failed to get completed jobs' }, 500);
    }
  });

  router.get('/api/projects/:id/jobs/:jobId/configuration', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      const jobId = c.req.param('jobId');
      if (!projectId || !jobId) return c.json({ error: 'Project id and job id are required' }, 400);

      const job = await repository.getJob(user.userId, projectId, jobId);
      if (!job) return c.json({ error: 'Job not found' }, 404);

      const snapshot = job.workflowSnapshot?.length ? job.workflowSnapshot : null;
      const reconstructed = snapshot ? null : reconstructWorkflowSnapshot(job);

      return c.json({
        workflowSnapshot: await signWorkflowItems(snapshot ?? reconstructed ?? [], storage),
        workflowReconstructed: !snapshot && (reconstructed?.length ?? 0) > 0,
        providerId: job.providerId,
        modelConfigId: job.modelConfigId,
        aspectRatio: job.aspectRatio,
        quality: job.quality,
        background: job.background,
        format: job.format,
        duration: job.duration,
        resolution: job.resolution,
        sound: job.sound,
        singleFrame: job.singleFrame,
        civitaiParams: job.civitaiParams,
      });
    } catch (e) {
      console.error('[GET /api/projects/:id/jobs/:jobId/configuration]', e);
      return c.json({ error: 'Failed to get job configuration' }, 500);
    }
  });

  /**
   * GET /api/projects/:id/album/:itemId/configuration
   *
   * Same payload as the job configuration endpoint, resolved from the album
   * item's originating job so a finished result can be reused straight from the
   * album. The workflow snapshot only lives on the job, so when that job is
   * gone — or predates snapshots entirely — the workflow is rebuilt from the
   * item's own prompt and references and flagged as reconstructed; the item's
   * settings fill the rest.
   */
  router.get('/api/projects/:id/album/:itemId/configuration', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      const itemId = c.req.param('itemId');
      if (!projectId || !itemId) return c.json({ error: 'Project id and album item id are required' }, 400);

      const item = await repository.getAlbumItem(user.userId, projectId, itemId);
      if (!item) return c.json({ error: 'Album item not found' }, 404);

      const job = item.jobId ? await repository.getJob(user.userId, projectId, item.jobId) : null;

      const snapshot = job?.workflowSnapshot?.length ? job.workflowSnapshot : null;
      const reconstructed = snapshot ? null : reconstructWorkflowSnapshot({ ...item, civitaiParams: job?.civitaiParams ?? item.civitaiParams, loras: job?.loras ?? sanitizeLoras(item.runner?.loras) });

      return c.json({
        workflowSnapshot: await signWorkflowItems(snapshot ?? reconstructed ?? [], storage),
        workflowReconstructed: !snapshot && (reconstructed?.length ?? 0) > 0,
        providerId: job?.providerId ?? item.providerId,
        modelConfigId: job?.modelConfigId ?? item.modelConfigId,
        aspectRatio: job?.aspectRatio ?? item.aspectRatio,
        quality: job?.quality ?? item.quality,
        background: job?.background,
        format: job?.format ?? item.format,
        duration: job?.duration ?? item.duration,
        resolution: job?.resolution ?? item.resolution,
        sound: job?.sound,
        singleFrame: job?.singleFrame,
        civitaiParams: job?.civitaiParams ?? item.civitaiParams,
      });
    } catch (e) {
      console.error('[GET /api/projects/:id/album/:itemId/configuration]', e);
      return c.json({ error: 'Failed to get album item configuration' }, 500);
    }
  });

  router.get('/api/projects/:id/album/:itemId/inputs', authMiddleware, async (c) => {
    try {
      const { userId } = c.get('user') as JwtPayload;
      const { id: projectId, itemId } = c.req.param();
      const item = await repository.getAlbumItem(userId, projectId, itemId);
      if (!item) return c.json({ error: 'Album item not found' }, 404);

      // Older album rows may only have the media references on their job.
      const job = item.jobId && !(item.imageContexts?.length && item.videoContexts?.length && item.audioContexts?.length)
        ? await repository.getJob(userId, projectId, item.jobId)
        : null;
      const signContexts = (saved?: string[], original?: string[]) =>
        Promise.all((saved?.length ? saved : original ?? []).filter(Boolean).map((url) => presignIfKey(url, storage)));
      const [imageContexts, videoContexts, audioContexts] = await Promise.all([
        signContexts(item.imageContexts, job?.imageContexts),
        signContexts(item.videoContexts, job?.videoContexts),
        signContexts(item.audioContexts, job?.audioContexts),
      ]);
      return c.json({ imageContexts, videoContexts, audioContexts });
    } catch (e) {
      console.error('[GET /api/projects/:id/album/:itemId/inputs]', e);
      return c.json({ error: 'Failed to get album inputs' }, 500);
    }
  });

  // Images saved before their size was recorded: read it from the file once, and keep it.
  router.get('/api/projects/:id/album/:itemId/dimensions', authMiddleware, async (c) => {
    try {
      const { userId } = c.get('user') as JwtPayload;
      const { id: projectId, itemId } = c.req.param();
      const item = await repository.getAlbumItem(userId, projectId, itemId);
      if (!item) return c.json({ error: 'Album item not found' }, 404);
      if (item.width && item.height) return c.json({ width: item.width, height: item.height });
      const key = stripToKey(item.imageUrl, storage.getBucketName());
      if (!key || !/\.(png|jpe?g|webp)$/i.test(key)) return c.json({ error: 'This item is not an image' }, 400);
      const size = await imageDimensions(await storage.read(key));
      await repository.setAlbumItemDimensions(userId, projectId, itemId, item.imageUrl, size);
      return c.json(size);
    } catch (e) {
      console.error('[GET /api/projects/:id/album/:itemId/dimensions]', e);
      return c.json({ error: 'Failed to read the image size' }, 500);
    }
  });

  router.delete('/api/projects/:id/jobs/:jobId', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      const jobId = c.req.param('jobId');
      if (!projectId || !jobId) return c.json({ error: 'Project id and job id are required' }, 400);
      await repository.deleteProjectJob(user.userId, projectId, jobId);
      projectEvents?.notifyProjectChanged({
        userId: user.userId,
        projectId,
        jobId,
        reason: 'job.deleted',
      });
      return c.json({ success: true });
    } catch (e) {
      console.error('[DELETE /api/projects/:id/jobs/:jobId]', e);
      return c.json({ error: 'Failed to delete job' }, 500);
    }
  });

  router.post('/api/projects/:id/jobs/delete-batch', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      const body = await c.req.json().catch(() => ({}));
      const rawJobIds: unknown[] = Array.isArray(body?.jobIds) ? body.jobIds : [];
      const jobIds: string[] = Array.from(new Set(
        rawJobIds
          .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
          .map((id) => id.trim()),
      ));
      if (!projectId || jobIds.length === 0) {
        return c.json({ error: 'Project id and jobIds are required' }, 400);
      }

      const deleted = await repository.deleteProjectJobs(user.userId, projectId, jobIds);
      projectEvents?.notifyProjectChanged({
        userId: user.userId,
        projectId,
        reason: 'job.deleted',
      });
      return c.json({ success: true, deleted });
    } catch (e) {
      console.error('[POST /api/projects/:id/jobs/delete-batch]', e);
      return c.json({ error: 'Failed to delete jobs' }, 500);
    }
  });

  // Builds drafts from the project's saved workflow and settings. Combinations
  // are picked from library item IDs and tags, and only the picked items'
  // content is read. A `seed` makes the picks repeatable, so the request can be
  // sent again with a decision on prompts over the model's limit.
  router.post('/api/projects/:id/jobs/generate', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      const body = await c.req.json().catch(() => ({}));
      const count = Number(body?.count);
      if (!projectId || !Number.isInteger(count) || count < 1 || count > MAX_GENERATED_DRAFTS) {
        return c.json({ error: `count must be a whole number from 1 to ${MAX_GENERATED_DRAFTS}` }, 400);
      }
      const promptLimitDecision: 'truncate' | 'keep' | undefined =
        body?.promptLimitDecision === 'truncate' || body?.promptLimitDecision === 'keep' ? body.promptLimitDecision : undefined;
      const random = Number.isInteger(body?.seed) ? seededRandom(body.seed) : Math.random;

      const project = await repository.getProject(user.userId, projectId);
      if (!project) return c.json({ error: 'Not found' }, 404);
      const workflow = await repository.getProjectWorkflow(user.userId, projectId);
      const provider = project.providerId ? await providerRepository.getPublicProvider(user.userId, project.providerId) : null;
      const model = provider?.models.find((m) => m.id === project.modelConfigId);

      const composed = await composeDraftJobs(repository, user.userId, project, workflow, model, count, random);
      if (composed.problem) return c.json({ error: 'The workflow cannot be drafted', problem: composed.problem }, 422);
      let { jobs } = composed;
      if (jobs.length === 0) return c.json({ success: true, created: 0 });

      const promptLimit = project.type === 'comfyui' || project.type === 'civitai' ? undefined : model?.promptLimit;
      const overLimit = promptLimit ? jobs.filter((job) => isPromptOverLimit(job.prompt, promptLimit)) : [];
      if (promptLimit && overLimit.length > 0) {
        if (!promptLimitDecision) {
          return c.json({
            error: 'Some prompts exceed the model limit',
            promptLimit: {
              limit: promptLimit,
              affectedCount: overLimit.length,
              longestPromptLength: overLimit.reduce((max, job) => Math.max(max, estimatePromptLength(job.prompt, promptLimit)), 0),
            },
          }, 409);
        }
        if (promptLimitDecision === 'truncate') {
          jobs = jobs.map((job) => (
            isPromptOverLimit(job.prompt, promptLimit) ? { ...job, prompt: truncatePromptToLimit(job.prompt, promptLimit) } : job
          ));
        }
      }

      // Simple estimate: 25MB per image (orig + thumb + opt)
      const estimatedNewSize = jobs.length * 25 * 1024 * 1024;
      const { allowed, currentUsage, limit } = await checkStorageLimit(
        user.userId,
        estimatedNewSize,
        userRepository,
        storage,
        exportStorage,
        repository
      );
      if (!allowed) {
        return c.json({
          error: `Storage limit exceeded. Cannot add more drafts. Remaining: ${((limit - currentUsage) / (1024 * 1024)).toFixed(1)}MB. Required: ~${(estimatedNewSize / (1024 * 1024)).toFixed(0)}MB.`
        }, 403);
      }

      const created = await repository.createProjectJobs(user.userId, projectId, normalizeJobsForStorage(jobs, storage.getBucketName()));
      projectEvents?.notifyProjectChanged({
        userId: user.userId,
        projectId,
        reason: 'jobs.changed',
      });
      return c.json({ success: true, created });
    } catch (e: any) {
      if (e instanceof ForeignFileError) return c.json({ error: e.message, code: e.code }, e.status);
      console.error('[POST /api/projects/:id/jobs/generate]', e);
      return c.json({ error: 'Failed to add drafts' }, 500);
    }
  });

  /** The album items a remix request names, in the order given; null when an id is not in the project. */
  const loadRemixItems = async (userId: string, projectId: string, body: any): Promise<AlbumItem[] | { error: string }> => {
    const ids: string[] = Array.isArray(body?.itemIds)
      ? [...new Set<string>(body.itemIds.filter((id: unknown): id is string => typeof id === 'string' && id.length > 0))]
      : [];
    if (ids.length === 0 || ids.length > MAX_REMIX_ITEMS) return { error: `itemIds must name 1 to ${MAX_REMIX_ITEMS} album items` };
    const items = await mapWithConcurrency(ids, STORAGE_CONCURRENCY, (id) => repository.getAlbumItem(userId, projectId, id));
    const found = items.filter((item): item is AlbumItem => Boolean(item?.imageUrl));
    if (found.length !== ids.length) return { error: 'Some album items were not found, or have no image' };
    return found;
  };

  // Pixel size and format of the images a remix would start from, read from
  // their file headers; album items do not store them.
  router.post('/api/projects/:id/album/remix/inspect', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      const project = await repository.getProject(user.userId, projectId);
      if (!project) return c.json({ error: 'Not found' }, 404);
      const items = await loadRemixItems(user.userId, projectId, await c.req.json().catch(() => ({})));
      if (!Array.isArray(items)) return c.json(items, 400);
      const infos = await mapWithConcurrency(items, REMIX_INSPECT_CONCURRENCY, (item) => readImageInfo(storage, item.imageUrl));
      return c.json({
        items: items.map((item, index) => ({ id: item.id, ...(infos[index] ?? {}) })),
      });
    } catch (e: any) {
      console.error('[POST /api/projects/:id/album/remix/inspect]', e);
      return c.json({ error: 'Failed to read the images' }, 500);
    }
  });

  // Stages one image-to-image draft per album item on the chosen model. The
  // drafts land with the project's other drafts and run when started.
  router.post('/api/projects/:id/album/remix', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      const body = await c.req.json().catch(() => ({}));
      const project = await repository.getProject(user.userId, projectId);
      if (!project) return c.json({ error: 'Not found' }, 404);
      if ((project.type ?? 'image') !== 'image') return c.json({ error: 'Remix works on image projects only' }, 400);

      const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : '';
      const providerId = typeof body?.providerId === 'string' ? body.providerId : '';
      const modelConfigId = typeof body?.modelConfigId === 'string' ? body.modelConfigId : '';
      const provider = providerId ? await providerRepository.getPublicProvider(user.userId, providerId) : null;
      const model = provider?.models.find((m) => m.id === modelConfigId);
      if (!model || (model.category && model.category !== 'image')) return c.json({ error: 'Pick an image model' }, 400);
      if (!prompt && model.task !== 'upscale') return c.json({ error: 'prompt is required' }, 400);
      const format = typeof body?.format === 'string' ? body.format : REMIX_SOURCE;
      if (format !== REMIX_SOURCE && !normalizeImageFormat(format)) return c.json({ error: 'format must be png, jpeg, webp or source' }, 400);

      const items = await loadRemixItems(user.userId, projectId, body);
      if (!Array.isArray(items)) return c.json(items, 400);

      // An edited copy of a single image, uploaded to this project beforehand.
      let inputImage: string | undefined;
      if (typeof body?.sourceImage === 'string' && body.sourceImage) {
        const key: string = body.sourceImage;
        if (items.length !== 1 || !key.startsWith(`${user.userId}/${projectId}/`) || key.split('/').includes('..')) {
          return c.json({ error: 'sourceImage must be an image uploaded to this project, for a single item' }, 400);
        }
        inputImage = key;
      }

      const aspectRatio = typeof body?.aspectRatio === 'string' && body.aspectRatio ? body.aspectRatio : REMIX_SOURCE;
      // Images only need reading when something follows the source.
      const needsInfo = aspectRatio === REMIX_SOURCE || format === REMIX_SOURCE;
      const infoList = needsInfo
        ? await mapWithConcurrency(items, REMIX_INSPECT_CONCURRENCY, (item) => readImageInfo(storage, inputImage ?? item.imageUrl))
        : [];
      const infos = new Map(items.map((item, index) => [item.id, infoList[index]]));

      const estimatedNewSize = items.length * 25 * 1024 * 1024;
      const { allowed, currentUsage, limit } = await checkStorageLimit(user.userId, estimatedNewSize, userRepository, storage, exportStorage, repository);
      if (!allowed) {
        return c.json({
          error: `Storage limit exceeded. Cannot add more drafts. Remaining: ${((limit - currentUsage) / (1024 * 1024)).toFixed(1)}MB. Required: ~${(estimatedNewSize / (1024 * 1024)).toFixed(0)}MB.`,
        }, 403);
      }

      const jobs = buildRemixJobs(project, items, infos, {
        prompt,
        providerId,
        model,
        aspectRatio,
        quality: typeof body?.quality === 'string' ? body.quality : undefined,
        format,
        background: typeof body?.background === 'string' ? body.background : undefined,
        inputImage,
      });
      const created = await repository.createProjectJobs(user.userId, projectId, normalizeJobsForStorage(jobs, storage.getBucketName()));
      projectEvents?.notifyProjectChanged({ userId: user.userId, projectId, reason: 'jobs.changed' });
      return c.json({ success: true, created });
    } catch (e: any) {
      if (e instanceof ForeignFileError) return c.json({ error: e.message, code: e.code }, e.status);
      console.error('[POST /api/projects/:id/album/remix]', e);
      return c.json({ error: 'Failed to add remix drafts' }, 500);
    }
  });

  router.get('/api/projects/:id/album', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      const page = parseInt(c.req.query('page') || '1', 10);
      const limit = parseInt(c.req.query('limit') || '500', 10);
      const sortRaw = c.req.query('sort');
      const sort: AlbumItemSort = ALBUM_ITEM_SORTS.includes(sortRaw as AlbumItemSort)
        ? (sortRaw as AlbumItemSort)
        : 'newest';
      const aspectRatiosRaw = c.req.query('aspectRatios');
      const aspectRatios = aspectRatiosRaw
        ? aspectRatiosRaw.split(',').map((s) => s.trim()).filter(Boolean)
        : undefined;
      const q = c.req.query('q')?.trim() || undefined;
      const { tags, tagMatch } = readAlbumTagFilter(c);
      if (!projectId) return c.json({ error: 'Project id is required' }, 400);
      const result = await repository.getProjectAlbum(user.userId, projectId, { page, limit, sort, aspectRatios, tags, tagMatch, q });
      return c.json({
        ...result,
        items: await signAlbumItems(result.items, storage)
      });
    } catch (e) {
      console.error('[GET /api/projects/:id/album]', e);
      return c.json({ error: 'Failed to get album' }, 500);
    }
  });

  router.post('/api/projects', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const body = await c.req.json();
      const id = typeof body?.id === 'string' ? body.id.trim() : null;
      const name = typeof body?.name === 'string' ? body.name.trim() : null;
      const description = typeof body?.description === 'string' ? body.description.trim() : undefined;

      if (!id || !name) return c.json({ error: 'id and name are required' }, 400);
      if (id.length > 128 || name.length > 256) return c.json({ error: 'Field too long' }, 400);
      if (description && description.length > 2000) return c.json({ error: 'Description too long' }, 400);

      const projectType: 'image' | 'text' | 'video' | 'audio' | 'comfyui' | 'civitai' =
        body.type === 'text'
          ? 'text'
          : body.type === 'video'
            ? 'video'
            : body.type === 'audio'
              ? 'audio'
              : body.type === 'comfyui'
                ? 'comfyui'
                : body.type === 'civitai'
                  ? 'civitai'
                  : 'image';
      const comfyFields = readComfyFields(body);
      if (comfyFields.ok === false) return c.json({ error: comfyFields.error }, 400);
      const projectStatus: 'active' | 'archived' = body.status === 'archived' ? 'archived' : 'active';
      const project = {
        id,
        name,
        description: description || undefined,
        groupId: typeof body.groupId === 'string' && body.groupId.trim() ? body.groupId.trim() : null,
        type: projectType,
        status: projectStatus,
        createdAt: typeof body.createdAt === 'number' ? body.createdAt : Date.now(),
        workflow: Array.isArray(body.workflow) ? normalizeWorkflowForStorage(body.workflow, storage.getBucketName()) : [],
        jobs: Array.isArray(body.jobs) ? normalizeJobsForStorage(body.jobs, storage.getBucketName()) : [],
        album: [],
        providerId: typeof body.providerId === 'string' ? body.providerId : undefined,
        modelConfigId: typeof body.modelConfigId === 'string' ? body.modelConfigId : undefined,
        aspectRatio: typeof body.aspectRatio === 'string' ? body.aspectRatio : undefined,
        quality: typeof body.quality === 'string' ? body.quality : undefined,
        format: typeof body.format === 'string' ? body.format : undefined,
        shuffle: typeof body.shuffle === 'boolean' ? body.shuffle : undefined,
        prefix: typeof body.prefix === 'string' ? body.prefix.trim() : undefined,
        systemPrompt: typeof body.systemPrompt === 'string' ? body.systemPrompt : undefined,
        temperature: typeof body.temperature === 'number' ? body.temperature : undefined,
        maxTokens: typeof body.maxTokens === 'number' ? body.maxTokens : undefined,
        duration: typeof body.duration === 'number' ? body.duration : undefined,
        resolution: typeof body.resolution === 'string' ? body.resolution : undefined,
        sound: body.sound === 'on' || body.sound === 'off' ? body.sound : undefined,
        singleFrame: body.singleFrame === 'start' || body.singleFrame === 'end' ? body.singleFrame : undefined,
        lastQueueCount: typeof body.lastQueueCount === 'number' ? body.lastQueueCount : undefined,
        showDisabledItems: typeof body.showDisabledItems === 'boolean' ? body.showDisabledItems : undefined,
        comfyUrl: comfyFields.comfyUrl ?? undefined,
        comfyWorkflow: comfyFields.comfyWorkflow ?? undefined,
        comfyPassword: comfyFields.comfyPassword ?? undefined,
        civitaiConfig: sanitizeCivitaiConfig(body.civitaiConfig),
        hdrEnabled: typeof body.hdrEnabled === 'boolean' ? body.hdrEnabled : undefined,
        hdrDefaultParams: body.hdrDefaultParams && typeof body.hdrDefaultParams === 'object' ? normalizeUltraHdrParams(body.hdrDefaultParams) : undefined,
        albumAgentBlocked: body.albumAgentBlocked === true,
        agentBlocked: body.agentBlocked === true,
      };

      await repository.createProject(user.userId, project);
      projectEvents?.notifyProjectChanged({
        userId: user.userId,
        projectId: project.id,
        reason: 'project.created',
      });
      return c.json({ success: true }, 201);
    } catch (e: any) {
      if (e?.code === 'group_not_found') {
        return c.json({ error: 'Project group not found', code: 'group_not_found' }, 404);
      }
      if (e instanceof ForeignFileError) return c.json({ error: e.message, code: e.code }, e.status);
      console.error('[POST /api/projects]', e);
      return c.json({ error: 'Failed to create project' }, 500);
    }
  });

  router.put('/api/projects/:id', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      if (!projectId) return c.json({ error: 'Project id is required' }, 400);
      const currentProject = await repository.getProject(user.userId, projectId);
      if (!currentProject) return c.json({ error: 'Not found' }, 404);

      const body = await c.req.json();
      const updates: Partial<Project> = {};
      if (typeof body?.name === 'string') updates.name = body.name.trim();
      if (typeof body?.description === 'string') {
        const description = body.description.trim();
        if (description.length > 2000) return c.json({ error: 'Description too long' }, 400);
        (updates as any).description = description || null;
      }
      if (body?.groupId === null || body?.groupId === '') {
        updates.groupId = null;
      } else if (typeof body?.groupId === 'string') {
        updates.groupId = body.groupId.trim() || null;
      }
      if (body?.status === 'active' || body?.status === 'archived') updates.status = body.status;
      if (body?.workflow !== undefined) {
        let workflow;
        try {
          workflow = readWorkflowInput(body.workflow);
        } catch (e) {
          if (e instanceof WorkflowInputError) return c.json({ error: e.message, code: 'invalid_workflow' }, 400);
          throw e;
        }
        // Strip presigned URLs back to bare S3 keys before storing
        const bucket = storage.getBucketName();
        updates.workflow = normalizeWorkflowForStorage(workflow, bucket);
      }
      if (body?.ifWorkflowHash !== undefined && typeof body.ifWorkflowHash !== 'string') {
        return c.json({ error: 'ifWorkflowHash must be a string.' }, 400);
      }
      if (Array.isArray(body?.jobs)) {
        updates.jobs = normalizeJobsForStorage(body.jobs, storage.getBucketName());
      }
      if (typeof body?.providerId === 'string') updates.providerId = body.providerId;
      if (typeof body?.aspectRatio === 'string') updates.aspectRatio = body.aspectRatio;
      if (typeof body?.quality === 'string') updates.quality = body.quality;
      if (typeof body?.format === 'string') updates.format = body.format as 'png' | 'jpeg' | 'webp' | 'mp4' | 'wav' | 'mp3' | 'm4a' | 'aac' | 'ogg' | 'webm';
      if (typeof body?.shuffle === 'boolean') updates.shuffle = body.shuffle;
      if (typeof body?.modelConfigId === 'string') updates.modelConfigId = body.modelConfigId;
      if (typeof body?.prefix === 'string') updates.prefix = body.prefix.trim();
      if (typeof body?.systemPrompt === 'string') updates.systemPrompt = body.systemPrompt;
      if (typeof body?.temperature === 'number') updates.temperature = body.temperature;
      if (typeof body?.maxTokens === 'number') updates.maxTokens = body.maxTokens;
      if (typeof body?.duration === 'number') updates.duration = body.duration;
      if (typeof body?.resolution === 'string') updates.resolution = body.resolution;
      if (body?.sound === 'on' || body?.sound === 'off') updates.sound = body.sound;
      if (body?.singleFrame === 'start' || body?.singleFrame === 'end') updates.singleFrame = body.singleFrame;
      if (typeof body?.lastQueueCount === 'number') updates.lastQueueCount = body.lastQueueCount;
      if (typeof body?.showDisabledItems === 'boolean') updates.showDisabledItems = body.showDisabledItems;
      if (typeof body?.hdrEnabled === 'boolean') updates.hdrEnabled = body.hdrEnabled;
      if (typeof body?.albumAgentBlocked === 'boolean') updates.albumAgentBlocked = body.albumAgentBlocked;
      if (typeof body?.agentBlocked === 'boolean') updates.agentBlocked = body.agentBlocked;
      if (body?.hdrDefaultParams === null) {
        // null clears the defaults back to the built-in ones.
        (updates as Record<string, unknown>).hdrDefaultParams = null;
      } else if (body?.hdrDefaultParams !== undefined) {
        // Read strictly: malformed defaults are refused rather than saved or reset.
        const customPresets = await new UltraHdrPresetService(prisma).list(user.userId);
        const current = projectDefaultUltraHdrParams(currentProject?.hdrDefaultParams, customPresets);
        try {
          (updates as Record<string, unknown>).hdrDefaultParams = parseUltraHdrSettings(body.hdrDefaultParams, { customPresets, current });
        } catch (e) {
          if (e instanceof UltraHdrSettingsError) return c.json({ error: e.message }, e.status);
          throw e;
        }
      }
      const comfyFields = readComfyFields(body);
      if (comfyFields.ok === false) return c.json({ error: comfyFields.error }, 400);
      if (comfyFields.comfyUrl !== undefined) (updates as any).comfyUrl = comfyFields.comfyUrl;
      if (comfyFields.comfyWorkflow !== undefined) (updates as any).comfyWorkflow = comfyFields.comfyWorkflow;
      if (comfyFields.comfyPassword !== undefined) (updates as any).comfyPassword = comfyFields.comfyPassword;
      if (body?.civitaiConfig === null) updates.civitaiConfig = null as any;
      else if (body?.civitaiConfig !== undefined) updates.civitaiConfig = sanitizeCivitaiConfig(body.civitaiConfig) ?? (null as any);
      // A Civitai project's album shows as images or as videos, so what it
      // makes stays fixed once it has jobs or results.
      if (currentProject.type === 'civitai' && updates.civitaiConfig !== undefined
        && (updates.civitaiConfig?.mediaType ?? 'image') !== (currentProject.civitaiConfig?.mediaType ?? 'image')) {
        const [jobs, album] = await Promise.all([
          repository.getProjectJobs(user.userId, projectId),
          repository.getProjectAlbum(user.userId, projectId, { limit: 1 }),
        ]);
        if (jobs.length > 0 || album.total > 0 || (updates.jobs?.length ?? 0) > 0) {
          return c.json({ error: 'This project already has jobs or results, so it can no longer switch between images and videos. Create a new Civitai project instead.' }, 409);
        }
      }

      // Storage check for new jobs (Drafts)
      if (updates.jobs) {
        const existingJobs = await repository.getProjectJobs(user.userId, projectId);
        const existingJobIds = new Set(existingJobs.map((job) => job.id));
        const newJobs = updates.jobs.filter(job => !existingJobIds.has(job.id));
        if (newJobs.length > 0) {
          // Simple estimate: 25MB per image (orig + thumb + opt)
          const estimatedNewSize = newJobs.length * 25 * 1024 * 1024;
          const { allowed, currentUsage, limit } = await checkStorageLimit(
            user.userId, 
            estimatedNewSize, 
            userRepository, 
            storage, 
            exportStorage, 
            repository
          );
          
          if (!allowed) {
            return c.json({ 
              error: `Storage limit exceeded. Cannot add more drafts. Remaining: ${((limit - currentUsage) / (1024 * 1024)).toFixed(1)}MB. Required: ~${(estimatedNewSize / (1024 * 1024)).toFixed(0)}MB.` 
            }, 403);
          }
        }
      }

      const saved = await repository.updateProject(user.userId, projectId, updates, {
        ifWorkflowHash: body?.ifWorkflowHash,
        allowEmpty: body?.clearWorkflow === true,
      });
      let reason: ProjectLiveEventReason = 'project.updated';
      if (updates.jobs) reason = 'jobs.changed';
      else if (updates.workflow) reason = 'workflow.updated';
      projectEvents?.notifyProjectChanged({
        userId: user.userId,
        projectId,
        reason,
      });
      if (updates.groupId !== undefined) {
        liveEvents?.publishChange(user.userId, { resource: 'project_group', action: 'updated' });
      }
      return c.json({ success: true, ...(saved.workflowHash ? { workflowHash: saved.workflowHash } : {}) });
    } catch (e: any) {
      if (e instanceof WorkflowConflictError) {
        return c.json({ error: e.message, code: 'workflow_conflict', workflowHash: e.currentHash }, 409);
      }
      if (e instanceof WorkflowWipeError) return c.json({ error: e.message, code: 'workflow_wipe' }, 409);
      if (e?.code === 'group_not_found') {
        return c.json({ error: 'Project group not found', code: 'group_not_found' }, 404);
      }
      if (e?.message === 'Project not found' || e?.message === 'Job not found') {
        return c.json({ error: 'Not found' }, 404);
      }
      if (e instanceof ForeignFileError) return c.json({ error: e.message, code: e.code }, e.status);
      console.error('[PUT /api/projects/:id]', e);
      return c.json({ error: 'Failed to update project' }, 500);
    }
  });

  /** Delete a project for good, with its files, exports and album items in the bin. */
  const deleteProjectWithFiles = (userId: string, projectId: string) => projectDeletion.deleteForever(userId, projectId);

  // Deleting a project puts it in the recycle bin; it is deleted for good from there.
  router.delete('/api/projects/:id', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      if (!projectId) return c.json({ error: 'Project id is required' }, 400);
      if (!(await projectDeletion.moveToTrash(user.userId, projectId))) return c.json({ error: 'Project not found' }, 404);
      return c.json({ success: true, inTrash: true });
    } catch (e) {
      console.error('[DELETE /api/projects/:id]', e);
      return c.json({ error: 'Failed to move the project to the recycle bin' }, 500);
    }
  });

  router.delete('/api/projects/:id/album/:itemId', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      const itemId = c.req.param('itemId');
      if (!projectId) return c.json({ error: 'Project id is required' }, 400);
      if (!itemId) return c.json({ error: 'Item id is required' }, 400);
      const hdrKeys = await repository.getHdrGainMapKeys(user.userId, { projectId, albumItemIds: [itemId] });
      const deleted = await repository.deleteAlbumItem(user.userId, projectId, itemId);
      if (!deleted) return c.json({ error: 'Not found' }, 404);
      await Promise.all(hdrKeys.map((key) => storage.delete(key).catch((s3Err) => {
        console.warn(`[DELETE album item] Failed to delete Ultra HDR gain map ${key}:`, s3Err);
      })));
      projectEvents?.notifyProjectChanged({
        userId: user.userId,
        projectId,
        itemId,
        reason: 'album.deleted',
      });
      return c.json({ success: true });
    } catch (e) {
      console.error('[DELETE /api/projects/:id/album/:itemId]', e);
      return c.json({ error: 'Failed to delete album item' }, 500);
    }
  });

  router.patch('/api/projects/:id/album/:itemId/filename', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      const itemId = c.req.param('itemId');
      const body = await c.req.json().catch(() => ({}));
      const requested = typeof body.filename === 'string' ? body.filename : '';
      if (!projectId) return c.json({ error: 'Project id is required' }, 400);
      if (!itemId) return c.json({ error: 'Item id is required' }, 400);

      const result = await renameAlbumItems(
        { repository, storage },
        user.userId,
        projectId,
        { updates: [{ itemId, filename: requested }] },
      );
      if (result.failed.length > 0) {
        console.error('[PATCH /api/projects/:id/album/:itemId/filename]', result.failed[0].error);
        return c.json({ error: 'Failed to rename album item' }, 500);
      }
      const [updated] = result.updatedAlbumItems;

      if (result.renamed > 0) {
        projectEvents?.notifyProjectChanged({
          userId: user.userId,
          projectId,
          itemId,
          reason: 'album.renamed',
        });
      }
      return c.json({
        ...updated,
        imageUrl: updated.imageUrl ? await presignIfKey(updated.imageUrl, storage) : updated.imageUrl,
        thumbnailUrl: updated.thumbnailUrl ? await presignIfKey(updated.thumbnailUrl, storage) : updated.thumbnailUrl,
        optimizedUrl: updated.optimizedUrl ? await presignIfKey(updated.optimizedUrl, storage) : updated.optimizedUrl,
      });
    } catch (e) {
      if (e instanceof AlbumRenameError) {
        return c.json({ error: e.code === 'item_not_found' ? 'Album item not found' : e.message }, e.status);
      }
      console.error('[PATCH /api/projects/:id/album/:itemId/filename]', e);
      return c.json({ error: 'Failed to rename album item' }, 500);
    }
  });

  const parseRawPurgeScope = (body: any): RawPurgeScope => {
    const strings = (value: unknown) => Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : undefined;
    return {
      itemIds: strings(body?.itemIds),
      all: body?.all === true,
      aspectRatios: strings(body?.aspectRatios),
      tags: strings(body?.tags),
      tagMatch: body?.tagMatch === 'any' ? 'any' : 'all',
      q: typeof body?.q === 'string' ? body.q : undefined,
    };
  };

  router.post('/api/projects/:id/album/purge-raw/preview', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      const body = await c.req.json().catch(() => ({}));
      const preview = await previewRawPurge({ repository, storage }, user.userId, projectId, parseRawPurgeScope(body));
      return c.json(preview);
    } catch (e) {
      if (e instanceof RawPurgeError) return c.json({ error: e.message, code: e.code }, e.status);
      console.error('[POST /api/projects/:id/album/purge-raw/preview]', e);
      return c.json({ error: 'Failed to check the originals' }, 500);
    }
  });

  router.post('/api/projects/:id/album/purge-raw', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      const body = await c.req.json().catch(() => ({}));
      const result = await purgeRawImages({ repository, storage }, user.userId, projectId, parseRawPurgeScope(body));
      if (result.failed.length > 0) {
        console.error('[POST /api/projects/:id/album/purge-raw]', result.failed.map((entry) => `${entry.id}: ${entry.error}`).join('; '));
      }
      if (result.purged > 0) {
        projectEvents?.notifyProjectChanged({ userId: user.userId, projectId, reason: 'album.changed' });
      }
      const { updatedAlbumItems, ...summary } = result;
      return c.json({ ...summary, failed: result.failed.length });
    } catch (e) {
      if (e instanceof RawPurgeError) return c.json({ error: e.message, code: e.code }, e.status);
      console.error('[POST /api/projects/:id/album/purge-raw]', e);
      return c.json({ error: 'Failed to remove the originals' }, 500);
    }
  });

  /**
   * GET /api/projects/:id/album/:itemId/watermark
   *
   * Describe one album image for the quick watermark page.
   */
  router.get('/api/projects/:id/album/:itemId/watermark', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const source = await findAlbumWatermarkSource(repository, storage, user.userId, c.req.param('id'), c.req.param('itemId'));
      return c.json(await describeQuickWatermarkSource(source, storage));
    } catch (e) {
      if (e instanceof QuickWatermarkError) return c.json({ error: e.message }, e.status);
      console.error('[GET /api/projects/:id/album/:itemId/watermark]', e);
      return c.json({ error: 'Failed to load album item' }, 500);
    }
  });

  /**
   * POST /api/projects/:id/album/:itemId/watermark
   *
   * Watermark one album image and return the JPEG in the response. Nothing is
   * written to storage.
   */
  router.post('/api/projects/:id/album/:itemId/watermark', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const source = await findAlbumWatermarkSource(repository, storage, user.userId, c.req.param('id'), c.req.param('itemId'));
      return await renderQuickWatermark(source, await c.req.json().catch(() => null), storage);
    } catch (e) {
      if (e instanceof QuickWatermarkError) return c.json({ error: e.message }, e.status);
      console.error('[POST /api/projects/:id/album/:itemId/watermark]', e);
      return c.json({ error: 'Failed to watermark image' }, 500);
    }
  });

  /**
   * GET /api/projects/:id/album/tags
   *
   * Every tag used in the project's album, with how many items carry it.
   */
  router.get('/api/projects/:id/album/tags', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      if (!projectId) return c.json({ error: 'Project id is required' }, 400);
      const tagCounts = await repository.getAlbumTagCounts(user.userId, projectId);
      return c.json({ tagCounts });
    } catch (e) {
      console.error('[GET /api/projects/:id/album/tags]', e);
      return c.json({ error: 'Failed to get album tags' }, 500);
    }
  });

  /**
   * PATCH /api/projects/:id/album/:itemId/tags
   *
   * Replace one album item's tag list.
   */
  router.patch('/api/projects/:id/album/:itemId/tags', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      const itemId = c.req.param('itemId');
      const body = await c.req.json().catch(() => ({}));
      if (!projectId) return c.json({ error: 'Project id is required' }, 400);
      if (!itemId) return c.json({ error: 'Item id is required' }, 400);
      if (!Array.isArray(body?.tags)) return c.json({ error: 'tags must be an array of strings' }, 400);

      const updated = await repository.setAlbumItemTags(user.userId, projectId, itemId, body.tags);
      if (!updated) return c.json({ error: 'Album item not found' }, 404);

      projectEvents?.notifyProjectChanged({
        userId: user.userId,
        projectId,
        itemId,
        reason: 'album.tagged',
      });
      const [signed] = await signAlbumItems([updated], storage);
      return c.json(signed);
    } catch (e) {
      console.error('[PATCH /api/projects/:id/album/:itemId/tags]', e);
      return c.json({ error: 'Failed to update album item tags' }, 500);
    }
  });

  /**
   * POST /api/projects/:id/album/tags-batch
   *
   * Add, remove or replace tags across many album items. Scope is either an
   * explicit `itemIds` list or `allAlbumItems: true`, which applies to every
   * item the current filters select.
   */
  router.post('/api/projects/:id/album/tags-batch', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      const body = await c.req.json().catch(() => ({}));
      if (!projectId) return c.json({ error: 'Project id is required' }, 400);

      const allAlbumItems = body?.allAlbumItems === true;
      const itemIds: string[] = Array.isArray(body?.itemIds)
        ? body.itemIds.filter((id: unknown) => typeof id === 'string' && id)
        : [];
      if (!allAlbumItems && itemIds.length === 0) {
        return c.json({ error: 'itemIds is required unless allAlbumItems is true' }, 400);
      }

      const asTagList = (value: unknown) => (Array.isArray(value) ? value : undefined);
      const add = asTagList(body?.add);
      const remove = asTagList(body?.remove);
      const replace = asTagList(body?.replace);
      if (!add && !remove && !replace) {
        return c.json({ error: 'Provide at least one of: add, remove, replace' }, 400);
      }

      const project = await repository.getProject(user.userId, projectId);
      if (!project) return c.json({ error: 'Project not found' }, 404);

      const aspectRatios = typeof body?.aspectRatios === 'string'
        ? body.aspectRatios.split(',').map((r: string) => r.trim()).filter(Boolean)
        : Array.isArray(body?.aspectRatios)
          ? body.aspectRatios.filter((r: unknown): r is string => typeof r === 'string')
          : undefined;
      const { tags: filterTags, tagMatch } = readAlbumTagFilter(c, body);
      const { updated } = await repository.updateAlbumItemsTags(user.userId, projectId, {
        itemIds: allAlbumItems ? undefined : itemIds,
        all: allAlbumItems,
        add,
        remove,
        replace,
        aspectRatios,
        tags: filterTags,
        tagMatch,
        q: typeof body?.q === 'string' ? body.q : undefined,
      });

      projectEvents?.notifyProjectChanged({
        userId: user.userId,
        projectId,
        reason: 'album.tagged',
      });
      const tagCounts = await repository.getAlbumTagCounts(user.userId, projectId);
      return c.json({ success: true, updated, tagCounts });
    } catch (e) {
      console.error('[POST /api/projects/:id/album/tags-batch]', e);
      return c.json({ error: 'Failed to update album tags' }, 500);
    }
  });

  /**
   * POST /api/projects/:id/album/copy-to-library
   *
   * Copy selected album items to a matching library. With `move: true` the
   * items then leave the album for the recycle bin, which keeps their files
   * until it is emptied — the library has its own copies by then. A move needs
   * an explicit `itemIds` list; it is never applied to a whole album.
   */
  router.post('/api/projects/:id/album/copy-to-library', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      if (!projectId) return c.json({ error: 'Project id is required' }, 400);
      const body = await c.req.json();
      
      const itemIds: string[] = body.itemIds || [];
      const allAlbumItems: boolean = body.allAlbumItems === true;
      const version: 'raw' | 'optimized' = body.version || 'optimized';
      const destinationLibraryId: string | undefined = body.destinationLibraryId;
      const newLibraryName: string | undefined = body.newLibraryName;
      const move = body.move === true;

      if (!allAlbumItems && !itemIds.length) {
        return c.json({ error: 'No items selected' }, 400);
      }
      if (move && (allAlbumItems || !itemIds.length)) {
        return c.json({ error: 'Moving to a library needs an itemIds list' }, 400);
      }
      if (!destinationLibraryId && !newLibraryName) {
        return c.json({ error: 'destinationLibraryId or newLibraryName is required' }, 400);
      }

      const project = await repository.getProject(user.userId, projectId);
      if (!project) return c.json({ error: 'Project not found' }, 404);
      const targetLibraryType = projectMediaType(project);

      const albumPage = await repository.getProjectAlbum(user.userId, projectId, { limit: 999999 });
      const albumItems = albumPage.items;
      const wanted = new Set(itemIds);
      const itemsToCopy = allAlbumItems
        ? albumItems
        : albumItems.filter((item) => wanted.has(item.id));
      if (itemsToCopy.length === 0) return c.json({ error: 'No matching items found' }, 400);

      const bucket = storage.getBucketName();

      let requiredSize = 0;
      if (targetLibraryType === 'image' || targetLibraryType === 'video' || targetLibraryType === 'audio') {
        for (const item of itemsToCopy) {
          if (targetLibraryType === 'audio' || version === 'raw') {
            requiredSize += Number(item.size) || 0;
          } else {
            requiredSize += Number(item.optimizedSize || item.size) || 0;
          }
          if (targetLibraryType !== 'audio') {
            requiredSize += Number(item.thumbnailSize) || 0;
          }
        }
      }

      if (requiredSize > 0) {
        const { allowed, currentUsage, limit } = await checkStorageLimit(
          user.userId,
          requiredSize,
          userRepository,
          storage,
          exportStorage,
          repository
        );

        if (!allowed) {
          return c.json({
            error: `Storage limit exceeded. Cannot copy to library. Remaining: ${((limit - currentUsage) / (1024 * 1024)).toFixed(1)}MB. Required: ~${(requiredSize / (1024 * 1024)).toFixed(1)}MB.`
          }, 403);
        }
      }

      let libraryId = destinationLibraryId;
      let libraryName = newLibraryName || '';

      if (!libraryId) {
        libraryId = randomUUID();
      } else {
        const lib = await repository.getLibrarySummary(user.userId, libraryId);
        if (!lib) {
          return c.json({ error: 'Destination library not found' }, 404);
        }
        if (lib.type !== targetLibraryType) {
          return c.json({ error: `Destination must be a ${targetLibraryType} library` }, 400);
        }
        libraryName = lib.name;
      }

      const newItems: LibraryItem[] = [];
      
      const jobFilenameMap = new Map<string, string>();
      const projectJobs = await repository.getProjectJobs(user.userId, projectId);
      for (const job of projectJobs) {
        if (job.filename) jobFilenameMap.set(job.id, job.filename);
      }

      if (targetLibraryType === 'text') {
        for (const item of itemsToCopy) {
          const jobFilename = item.jobId ? jobFilenameMap.get(item.jobId) : undefined;
          newItems.push({
            id: randomUUID(),
            title: jobFilename || undefined,
            content: item.textContent || item.prompt || '',
            tags: item.tags && item.tags.length > 0 ? item.tags : undefined,
          });
        }
      } else {
        const sources = itemsToCopy.map((item) => ({
          main: stripToKey(targetLibraryType === 'audio' || version === 'raw' ? item.imageUrl : (item.optimizedUrl || item.imageUrl), bucket),
          thumb: targetLibraryType === 'audio' ? undefined : stripToKey(item.thumbnailUrl, bucket),
        }));
        const copies = await copyFilesToLibrary({ repository, storage }, user.userId, libraryId, sources);

        for (const [index, item] of itemsToCopy.entries()) {
          const sourceMainKey = sources[index].main;
          const { main: destMainKey, thumb: destThumbKey } = copies[index];

          // The title keeps the name the file had in the album.
          let basename: string | undefined;
          if (sourceMainKey?.startsWith('http')) {
            try {
              basename = new URL(sourceMainKey).pathname.split('/').pop();
            } catch {
              basename = undefined;
            }
          } else if (sourceMainKey && !sourceMainKey.startsWith('data:')) {
            basename = sourceMainKey.split('/').pop() || sourceMainKey;
          }

          const jobFilename = item.jobId ? jobFilenameMap.get(item.jobId) : undefined;

          newItems.push({
            id: randomUUID(),
            title: basename || jobFilename || undefined,
            content: destMainKey || '',
            tags: item.tags && item.tags.length > 0 ? item.tags : undefined,
            thumbnailUrl: destThumbKey,
            optimizedUrl: targetLibraryType === 'audio' ? undefined : (version === 'raw' ? destMainKey : undefined),
            size: targetLibraryType === 'audio' ? item.size : (version === 'raw' ? item.size : (item.optimizedSize || item.size))
          });
        }
      }

      // Created once the files are copied, so a refused or failed copy leaves no empty library.
      if (!destinationLibraryId) {
        await repository.createLibrary(user.userId, {
          id: libraryId,
          name: newLibraryName,
          description: project.description,
          type: targetLibraryType,
          agentBlocked: project.albumAgentBlocked || project.agentBlocked,
        });
      }
      if (newItems.length > 0) {
        await repository.createLibraryItemsBatch(user.userId, libraryId, newItems);
      }
      liveEvents?.publishChange(user.userId, {
        resource: 'library',
        action: destinationLibraryId ? 'updated' : 'created',
        id: libraryId,
      });

      // The library copies exist as of here, so a failure to take one item out
      // of the album is counted rather than thrown: reporting the whole move as
      // failed would invite a retry that copies everything a second time.
      let movedItems = 0;
      if (move) {
        for (const item of itemsToCopy) {
          try {
            await repository.moveToTrash(user.userId, projectId, item.id);
            movedItems += 1;
          } catch (trashError) {
            console.warn(`[album move to library] Failed to move ${item.id} to the recycle bin:`, trashError);
          }
        }
        projectEvents?.notifyProjectChanged({
          userId: user.userId,
          projectId,
          reason: 'album.moved',
        });
      }

      return c.json({
        success: true,
        libraryId,
        libraryName,
        copiedItems: newItems.length,
        movedItems,
      });
    } catch (e) {
      if (e instanceof ForeignFileError) return c.json({ error: e.message, code: e.code }, e.status);
      console.error('[POST /api/projects/:id/album/copy-to-library]', e);
      return c.json({ error: 'Failed to copy to library' }, 500);
    }
  });

  /**
   * The project album items are copied or moved into: an existing project of
   * the same type, or a new one created here. A new project starts from the
   * source project's settings — the items were generated under them, and a
   * copy or a move is no reason to re-pick a model.
   */
  async function resolveAlbumDestinationProject(
    userId: string,
    sourceProject: Project,
    destination: ReturnType<typeof readAlbumDestination>,
  ): Promise<{ project: Project; created: boolean } | { error: string; status: 400 | 404 }> {
    const sourceType = sourceProject.type || 'image';

    if (destination.destinationProjectId) {
      if (destination.destinationProjectId === sourceProject.id) {
        return { error: 'Destination must be a different project', status: 400 };
      }
      const existing = await repository.getProject(userId, destination.destinationProjectId);
      if (!existing) return { error: 'Destination project not found', status: 404 };
      if ((existing.type || 'image') !== sourceType) {
        return { error: `Destination must be a ${sourceType} project`, status: 400 };
      }
      return { project: existing, created: false };
    }

    let targetProjectId = destination.newProjectId.replace(/[^a-zA-Z0-9-_]/g, '_').slice(0, 128) || randomUUID();
    if (targetProjectId === sourceProject.id || await repository.getProject(userId, targetProjectId)) {
      targetProjectId = `${targetProjectId}-${randomUUID().slice(0, 8)}`.slice(0, 128);
    }
    const newProject: Project = {
      id: targetProjectId,
      name: destination.newProjectName,
      description: sourceProject.description,
      type: sourceType,
      status: 'active',
      createdAt: Date.now(),
      workflow: [],
      jobs: [],
      album: [],
      providerId: sourceProject.providerId,
      modelConfigId: sourceProject.modelConfigId,
      aspectRatio: sourceProject.aspectRatio,
      quality: sourceProject.quality,
      background: sourceProject.background,
      format: sourceProject.format,
      shuffle: sourceProject.shuffle,
      prefix: sourceProject.prefix,
      systemPrompt: sourceProject.systemPrompt,
      temperature: sourceProject.temperature,
      maxTokens: sourceProject.maxTokens,
      duration: sourceProject.duration,
      resolution: sourceProject.resolution,
      sound: sourceProject.sound,
      singleFrame: sourceProject.singleFrame,
      albumAgentBlocked: sourceProject.albumAgentBlocked,
      agentBlocked: sourceProject.agentBlocked,
    };
    try {
      await repository.createProject(userId, newProject);
    } catch {
      // Project ids are unique across accounts, so a name-derived id can
      // collide with a project this user cannot see.
      newProject.id = `${targetProjectId}-${randomUUID().slice(0, 8)}`.slice(0, 128);
      await repository.createProject(userId, newProject);
    }
    return { project: newProject, created: true };
  }

  /**
   * Take back a destination project a failed copy or move created, so it does
   * not leave an empty project in the list. Only while it is still empty — if
   * anything did land there, the project is the record of it.
   */
  async function discardCreatedProjectIfEmpty(userId: string, projectId: string, logTag: string) {
    try {
      const album = await repository.getProjectAlbum(userId, projectId, { limit: 1 });
      if (album.total === 0) await repository.deleteProject(userId, projectId);
    } catch (cleanupError) {
      console.warn(`[${logTag}] Failed to clean up project ${projectId}:`, cleanupError);
    }
  }

  /**
   * After rows have left a project for another folder, delete the source
   * copies of their files that nothing left in the project still points at:
   * its workflow, its remaining jobs (snapshots included), album and trash.
   * Returns how many were deleted. Never throws — the rows have already moved,
   * and a file left behind is the orphan tool's to find.
   */
  async function removeUnreferencedSourceFiles(userId: string, projectId: string, sourceKeys: string[], bucket: string, logTag: string): Promise<number> {
    try {
      const [remainingWorkflow, remainingJobs, remainingAlbum, trashItems] = await Promise.all([
        repository.getProjectWorkflow(userId, projectId),
        repository.getProjectJobs(userId, projectId, { includeWorkflowSnapshot: true }),
        repository.getProjectAlbum(userId, projectId, { limit: 999999 }),
        repository.getTrashItems(userId),
      ]);

      const stillReferenced = new Set<string>();
      const keepKey = (value?: string) => {
        const key = stripToKey(value, bucket);
        if (key) stillReferenced.add(key);
      };
      const keepKeys = (values?: string[]) => (values || []).forEach(keepKey);

      remainingWorkflow.forEach((item) => {
        keepKey(item.value);
        keepKey(item.thumbnailUrl);
        keepKey(item.optimizedUrl);
      });
      remainingJobs.forEach((job) => {
        keepKey(job.imageUrl);
        keepKey(job.thumbnailUrl);
        keepKey(job.optimizedUrl);
        keepKeys(job.imageContexts);
        keepKeys(job.videoContexts);
        keepKeys(job.audioContexts);
      });
      remainingAlbum.items.forEach((item) => {
        keepKey(item.imageUrl);
        keepKey(item.thumbnailUrl);
        keepKey(item.optimizedUrl);
        keepKeys(item.imageContexts);
        keepKeys(item.videoContexts);
        keepKeys(item.audioContexts);
      });
      trashItems.forEach((item) => {
        if (item.projectId !== projectId) return;
        keepKey(item.imageUrl);
        keepKey(item.thumbnailUrl);
        keepKey(item.optimizedUrl);
        keepKeys(item.imageContexts);
        keepKeys(item.videoContexts);
        keepKeys(item.audioContexts);
      });

      // A job left behind keeps the media inside its workflow snapshot, which
      // is the only place a reference from a since-deleted workflow step
      // survives — so those keys count as referenced too.
      for (const job of remainingJobs) {
        for (const step of job.workflowSnapshot || []) {
          if (step.type !== 'image' && step.type !== 'video' && step.type !== 'audio') continue;
          keepKey(step.value);
          keepKey(step.thumbnailUrl);
          keepKey(step.optimizedUrl);
        }
      }

      const deletable = sourceKeys.filter((sourceKey) => !stillReferenced.has(sourceKey));
      const deleted = await mapWithConcurrency(deletable, STORAGE_CONCURRENCY, async (sourceKey) => {
        try {
          await storage.delete(sourceKey);
          return true;
        } catch (e) {
          console.warn(`[${logTag}] Failed to delete source file ${sourceKey}:`, e);
          return false;
        }
      });
      return deleted.filter(Boolean).length;
    } catch (cleanupError) {
      console.warn(`[${logTag}] Source cleanup failed after a completed move:`, cleanupError);
      return 0;
    }
  }

  /**
   * POST /api/projects/:id/album/move-to-project
   *
   * Move selected album items into another project of the same type, taking
   * everything that hangs off each item with it: the job row that produced it
   * — including the workflow snapshot that makes the result reusable — and
   * every file the item or that job references from inside this project's
   * storage folder, references and context media included.
   *
   * Files are copied into the destination folder and the source copy is
   * deleted only once nothing left in this project still points at it, so a
   * reference shared with a workflow step or a job that stayed behind keeps
   * working on both sides.
   */
  router.post('/api/projects/:id/album/move-to-project', authMiddleware, async (c) => {
    const user = c.get('user') as JwtPayload;
    // Set once this request creates the destination project, so a failure
    // further down can take it back out again rather than leaving it behind.
    let createdProjectId: string | null = null;
    try {
      const projectId = c.req.param('id');
      if (!projectId) return c.json({ error: 'Project id is required' }, 400);

      const body = await c.req.json().catch(() => ({}));
      const itemIds: string[] = Array.from(new Set(
        (Array.isArray(body?.itemIds) ? body.itemIds : [])
          .filter((id: unknown): id is string => typeof id === 'string' && id.trim().length > 0)
          .map((id: string) => id.trim()),
      ));
      const destination = readAlbumDestination(body);

      if (itemIds.length === 0) return c.json({ error: 'No items selected' }, 400);
      if (!destination.destinationProjectId && !destination.newProjectName) {
        return c.json({ error: 'destinationProjectId or newProjectName is required' }, 400);
      }
      if (destination.newProjectName.length > 256) return c.json({ error: 'Field too long' }, 400);

      const sourceProject = await repository.getProject(user.userId, projectId);
      if (!sourceProject) return c.json({ error: 'Project not found' }, 404);

      const bucket = storage.getBucketName();
      const albumPage = await repository.getProjectAlbum(user.userId, projectId, { limit: 999999 });
      const wanted = new Set(itemIds);
      const itemsToMove = albumPage.items.filter((item) => wanted.has(item.id));
      if (itemsToMove.length === 0) return c.json({ error: 'No matching items found' }, 400);

      // The jobs behind the moved items travel with them; one still running
      // does not, since its worker would write the result back into a project
      // the job had left.
      const jobIds = Array.from(new Set(itemsToMove.map((item) => item.jobId).filter((id): id is string => Boolean(id))));
      const jobsToMove = jobIds.length
        ? (await repository.getProjectJobsByIds(user.userId, projectId, jobIds, { includeWorkflowSnapshot: true }))
          .filter((job) => job.status !== 'processing')
        : [];
      const movableJobIds = new Set(jobsToMove.map((job) => job.id));

      const resolved = await resolveAlbumDestinationProject(user.userId, sourceProject, destination);
      if ('error' in resolved) return c.json({ error: resolved.error }, resolved.status);
      const targetProjectId = resolved.project.id;
      const createdProject = resolved.created;
      if (createdProject) createdProjectId = targetProjectId;

      const safeSourceId = projectId.replace(/[^a-zA-Z0-9-_]/g, '_');
      const safeTargetId = targetProjectId.replace(/[^a-zA-Z0-9-_]/g, '_');
      const sourcePrefix = `${user.userId}/${safeSourceId}/`;
      const destinationPrefix = `${user.userId}/${safeTargetId}/`;

      const movingKeys = collectAlbumStorageKeys(itemsToMove, jobsToMove, sourcePrefix, bucket);

      // Two project ids can sanitize to the same folder name, in which case
      // the files are already where they need to be and nothing is copied.
      const keyMap = sourcePrefix === destinationPrefix
        ? {}
        : await planAlbumStorageMoves(movingKeys, sourcePrefix, destinationPrefix, storage);
      // A missing source drops out of the map, so the row keeps the key it had
      // and the sweep below leaves that source alone.
      const missingFiles = await copyPlannedStorageObjects(keyMap, storage, 'album move');

      const { movedItems, movedJobs } = await repository.moveAlbumItemsToProject(
        user.userId,
        projectId,
        targetProjectId,
        { itemIds: itemsToMove.map((item) => item.id), jobIds: Array.from(movableJobIds), keyMap, bucket },
      );

      // The items have moved as of the call above — that is the point of no
      // return. Everything below is housekeeping: sweeping up the source copies
      // and telling open viewers to refresh. A failure in any of it is logged
      // and swallowed, because reporting a move that happened as one that
      // failed is worse than leaving a few files to the orphan tool.
      createdProjectId = null;
      const removedFiles = await removeUnreferencedSourceFiles(user.userId, projectId, Object.keys(keyMap), bucket, 'album move');

      // Published outside the sweep above: an open viewer on either side is
      // stale until this lands, so a failure to clean up files must not also
      // cost both projects their refresh.
      try {
        projectEvents?.notifyProjectChanged({
          userId: user.userId,
          projectId,
          reason: 'album.moved',
        });
        projectEvents?.notifyProjectChanged({
          userId: user.userId,
          projectId: targetProjectId,
          reason: createdProject ? 'project.created' : 'album.moved',
        });
      } catch (notifyError) {
        console.warn('[album move] Failed to publish move events:', notifyError);
      }

      return c.json({
        success: true,
        projectId: targetProjectId,
        projectName: resolved.project.name,
        createdProject,
        movedItems,
        movedJobs,
        movedFiles: Object.keys(keyMap).length,
        missingFiles,
        removedFiles,
      });
    } catch (e) {
      console.error('[POST /api/projects/:id/album/move-to-project]', e);
      if (createdProjectId) await discardCreatedProjectIfEmpty(user.userId, createdProjectId, 'album move');

      // The reason stays in the server log: an exception here carries bucket
      // names, object keys and table names, which do not belong in a toast.
      return c.json({ error: 'Failed to move album items' }, 500);
    }
  });

  /**
   * POST /api/projects/:id/merge-into
   *
   * Merge this project into another of the same type: every job (drafts,
   * finished and failed ones), album item, batch and trashed album item moves
   * over, with each file they reference from this project's folder —
   * results, and the uploads a job's workflow snapshot and contexts point at —
   * so "Reuse workflow" keeps working from the destination. This project's
   * workflow is not merged.
   *
   * Files are copied first; the rows then move in one transaction, which
   * re-reads the source and refuses if a job is queued or running or if
   * anything appeared since the copy was planned. Only after that commits are
   * the source copies removed — or, with `deleteSource`, the whole project.
   */
  router.post('/api/projects/:id/merge-into', authMiddleware, async (c) => {
    const user = c.get('user') as JwtPayload;
    // Destination keys this request copied, taken back if the rows never move.
    let copiedKeys: string[] = [];
    let committed = false;
    try {
      const projectId = c.req.param('id');
      if (!projectId) return c.json({ error: 'Project id is required' }, 400);
      const body = await c.req.json().catch(() => ({}));
      const targetProjectId = typeof body?.targetProjectId === 'string' ? body.targetProjectId.trim() : '';
      const deleteSource = body?.deleteSource === true;
      if (!targetProjectId) return c.json({ error: 'targetProjectId is required' }, 400);
      if (targetProjectId === projectId) return c.json({ error: 'Destination must be a different project' }, 400);

      const [sourceProject, targetProject] = await Promise.all([
        repository.getProject(user.userId, projectId),
        repository.getProject(user.userId, targetProjectId),
      ]);
      if (!sourceProject) return c.json({ error: 'Project not found' }, 404);
      if (!targetProject) return c.json({ error: 'Destination project not found' }, 404);
      const sourceType = sourceProject.type || 'image';
      if ((targetProject.type || 'image') !== sourceType) {
        return c.json({ error: `Destination must be a ${sourceType} project` }, 400);
      }

      const [jobs, items, allTrash, notes] = await Promise.all([
        repository.getProjectJobs(user.userId, projectId, { includeWorkflowSnapshot: true }),
        repository.getAllProjectAlbumItems(user.userId, projectId),
        repository.getTrashItems(user.userId),
        repository.getAllProjectNotes(user.userId, projectId),
      ]);
      const trash = allTrash.filter((item) => item.projectId === projectId);

      const pending = jobs.filter((job) => job.status === 'pending').length;
      const processing = jobs.filter((job) => job.status === 'processing').length;
      if (pending > 0 || processing > 0) {
        return c.json({ error: 'Project has queued or running jobs', code: 'merge_blocked', pending, processing }, 409);
      }

      const bucket = storage.getBucketName();
      const sourcePrefix = `${user.userId}/${projectId.replace(/[^a-zA-Z0-9-_]/g, '_')}/`;
      const destinationPrefix = `${user.userId}/${targetProjectId.replace(/[^a-zA-Z0-9-_]/g, '_')}/`;
      const keys = Array.from(new Set([
        ...collectAlbumStorageKeys(items, jobs, sourcePrefix, bucket),
        ...collectAlbumStorageKeys(trash, [], sourcePrefix, bucket),
      ]));

      let keyMap: Record<string, string> = {};
      let missingFiles = 0;
      if (sourcePrefix !== destinationPrefix && keys.length > 0) {
        const taken = new Set(await storage.listObjects(destinationPrefix));
        keyMap = await planAlbumStorageMoves(keys, sourcePrefix, destinationPrefix, storage, taken);
        copiedKeys = Object.values(keyMap);
        missingFiles = await copyPlannedStorageObjects(keyMap, storage, 'project merge');
        copiedKeys = Object.values(keyMap);
      }

      const result = await repository.mergeProjectInto(user.userId, projectId, targetProjectId, {
        plan: {
          jobIds: jobs.map((job) => job.id),
          itemIds: items.map((item) => item.id),
          trashIds: trash.map((item) => item.id),
          noteIds: notes.map((note) => note.id),
        },
        keyMap,
        bucket,
        destinationName: targetProject.name,
      });

      // The rows have moved as of the call above. What follows is cleanup, and
      // a failure in it is logged rather than reported as a failed merge.
      committed = true;
      let sourceDeleted = false;
      let removedFiles = 0;
      if (deleteSource) {
        try {
          await deleteProjectWithFiles(user.userId, projectId);
          sourceDeleted = true;
        } catch (deleteError) {
          console.warn(`[project merge] Merged, but failed to delete source project ${projectId}:`, deleteError);
        }
      } else {
        removedFiles = await removeUnreferencedSourceFiles(user.userId, projectId, Object.keys(keyMap), bucket, 'project merge');
      }

      try {
        if (!sourceDeleted) projectEvents?.notifyProjectChanged({ userId: user.userId, projectId, reason: 'album.moved' });
        projectEvents?.notifyProjectChanged({ userId: user.userId, projectId: targetProjectId, reason: 'album.moved' });
        if (result.mergedNotes > 0) {
          if (!sourceDeleted) projectEvents?.notifyProjectChanged({ userId: user.userId, projectId, reason: 'notes.changed' });
          projectEvents?.notifyProjectChanged({ userId: user.userId, projectId: targetProjectId, reason: 'notes.changed' });
        }
      } catch (notifyError) {
        console.warn('[project merge] Failed to publish merge events:', notifyError);
      }

      return c.json({
        success: true,
        projectId: targetProjectId,
        projectName: targetProject.name,
        ...result,
        movedFiles: Object.keys(keyMap).length,
        missingFiles,
        removedFiles,
        sourceDeleted,
      });
    } catch (e) {
      if (!committed && copiedKeys.length > 0) {
        await mapWithConcurrency(copiedKeys, STORAGE_CONCURRENCY, async (key) => {
          try {
            await storage.delete(key);
          } catch (cleanupError) {
            console.warn(`[project merge] Failed to remove copied file ${key}:`, cleanupError);
          }
        });
      }
      if (e instanceof ProjectMergeBlockedError) {
        return c.json({ error: 'Project has queued or running jobs', code: 'merge_blocked', pending: e.pending, processing: e.processing }, 409);
      }
      if (e instanceof ProjectMergeConflictError) {
        return c.json({ error: 'Project changed during the merge; try again', code: 'merge_conflict' }, 409);
      }
      console.error('[POST /api/projects/:id/merge-into]', e);
      return c.json({ error: 'Failed to merge project' }, 500);
    }
  });

  /**
   * POST /api/projects/:id/album/copy-to-project
   *
   * Copy album items into another project of the same type. A copy takes what
   * a move takes — the completed job behind each item, with the workflow
   * snapshot that makes it reusable, and every file either references from
   * inside this project's folder — but under new ids and new storage keys, so
   * the two projects never share a row or a file and either side can be
   * deleted on its own. The source is left as it was.
   *
   * Scope is either an explicit `itemIds` list or `allAlbumItems: true`.
   */
  router.post('/api/projects/:id/album/copy-to-project', authMiddleware, async (c) => {
    const user = c.get('user') as JwtPayload;
    let createdProjectId: string | null = null;
    // Destination objects written so far, removed again if the rows that would
    // reference them never land.
    let copiedKeys: string[] = [];
    try {
      const projectId = c.req.param('id');
      if (!projectId) return c.json({ error: 'Project id is required' }, 400);

      const body = await c.req.json().catch(() => ({}));
      const allAlbumItems = body?.allAlbumItems === true;
      const itemIds: string[] = Array.from(new Set(
        (Array.isArray(body?.itemIds) ? body.itemIds : [])
          .filter((id: unknown): id is string => typeof id === 'string' && id.trim().length > 0)
          .map((id: string) => id.trim()),
      ));
      const destination = readAlbumDestination(body);

      if (!allAlbumItems && itemIds.length === 0) return c.json({ error: 'No items selected' }, 400);
      if (!destination.destinationProjectId && !destination.newProjectName) {
        return c.json({ error: 'destinationProjectId or newProjectName is required' }, 400);
      }
      if (destination.newProjectName.length > 256) return c.json({ error: 'Field too long' }, 400);

      const sourceProject = await repository.getProject(user.userId, projectId);
      if (!sourceProject) return c.json({ error: 'Project not found' }, 404);

      const bucket = storage.getBucketName();
      const albumPage = await repository.getProjectAlbum(user.userId, projectId, { limit: 999999 });
      const wanted = new Set(itemIds);
      const itemsToCopy = allAlbumItems ? albumPage.items : albumPage.items.filter((item) => wanted.has(item.id));
      if (itemsToCopy.length === 0) return c.json({ error: 'No matching items found' }, 400);

      // Only a finished job is copied. One still queued or running would be
      // picked up again from the destination and generate a second time.
      const jobIds = Array.from(new Set(itemsToCopy.map((item) => item.jobId).filter((id): id is string => Boolean(id))));
      const jobsToCopy = jobIds.length
        ? (await repository.getProjectJobsByIds(user.userId, projectId, jobIds, { includeWorkflowSnapshot: true }))
          .filter((job) => job.status === 'completed')
        : [];

      // Checked before anything is created: the files of every copied item
      // count against the quota again.
      const requiredSize = itemsToCopy.reduce(
        (sum, item) => sum + (Number(item.size) || 0) + (Number(item.optimizedSize) || 0) + (Number(item.thumbnailSize) || 0),
        0,
      );
      if (requiredSize > 0) {
        const { allowed, currentUsage, limit } = await checkStorageLimit(
          user.userId,
          requiredSize,
          userRepository,
          storage,
          exportStorage,
          repository,
        );
        if (!allowed) {
          return c.json({
            error: `Storage limit exceeded. Cannot copy to project. Remaining: ${((limit - currentUsage) / (1024 * 1024)).toFixed(1)}MB. Required: ~${(requiredSize / (1024 * 1024)).toFixed(1)}MB.`,
          }, 403);
        }
      }

      const resolved = await resolveAlbumDestinationProject(user.userId, sourceProject, destination);
      if ('error' in resolved) return c.json({ error: resolved.error }, resolved.status);
      const targetProjectId = resolved.project.id;
      if (resolved.created) createdProjectId = targetProjectId;

      const safeSourceId = projectId.replace(/[^a-zA-Z0-9-_]/g, '_');
      const safeTargetId = targetProjectId.replace(/[^a-zA-Z0-9-_]/g, '_');
      const sourcePrefix = `${user.userId}/${safeSourceId}/`;
      const destinationPrefix = `${user.userId}/${safeTargetId}/`;

      // Planned even when both ids sanitize to the same folder: the planner
      // then finds every name taken by its own source and picks a fresh one,
      // which keeps the copies from sharing files with the originals.
      const keyMap = await planAlbumStorageMoves(
        collectAlbumStorageKeys(itemsToCopy, jobsToCopy, sourcePrefix, bucket),
        sourcePrefix,
        destinationPrefix,
        storage,
      );
      copiedKeys = Object.values(keyMap);
      const missingFiles = await copyPlannedStorageObjects(keyMap, storage, 'album copy');

      const { copiedItems, copiedJobs } = await repository.copyAlbumItemsToProject(
        user.userId,
        projectId,
        targetProjectId,
        { itemIds: itemsToCopy.map((item) => item.id), jobIds: jobsToCopy.map((job) => job.id), keyMap, bucket },
      );
      createdProjectId = null;
      copiedKeys = [];

      try {
        projectEvents?.notifyProjectChanged({
          userId: user.userId,
          projectId: targetProjectId,
          reason: resolved.created ? 'project.created' : 'album.changed',
        });
      } catch (notifyError) {
        console.warn('[album copy] Failed to publish copy event:', notifyError);
      }

      return c.json({
        success: true,
        projectId: targetProjectId,
        projectName: resolved.project.name,
        createdProject: resolved.created,
        copiedItems,
        copiedJobs,
        copiedFiles: Object.keys(keyMap).length,
        missingFiles,
      });
    } catch (e) {
      console.error('[POST /api/projects/:id/album/copy-to-project]', e);
      if (copiedKeys.length > 0) {
        await mapWithConcurrency(copiedKeys, STORAGE_CONCURRENCY, async (key) => {
          try {
            await storage.delete(key);
          } catch (cleanupError) {
            console.warn(`[album copy] Failed to remove copied file ${key}:`, cleanupError);
          }
        });
      }
      if (createdProjectId) await discardCreatedProjectIfEmpty(user.userId, createdProjectId, 'album copy');
      return c.json({ error: 'Failed to copy album items' }, 500);
    }
  });

  const assetsService = new ProjectAssetsService(repository, storage, prisma);

  /**
   * GET /api/projects/:id/assets
   *
   * List all project assets classified into `in_use` (logically grouped with
   * source badges and variant breakdowns) and `unused` (exact unreferenced S3 keys).
   */
  router.get('/api/projects/:id/assets', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      if (!projectId) return c.json({ error: 'Project id is required' }, 400);
      const project = await repository.getProject(user.userId, projectId);
      if (!project) return c.json({ error: 'Project not found' }, 404);

      const rawTab = c.req.query('tab');
      const tab = rawTab === 'in_use' || rawTab === 'unused' ? rawTab : 'all';
      const rawSource = c.req.query('source');
      const source = rawSource === 'workflow' || rawSource === 'album' || rawSource === 'jobs' || rawSource === 'trash' ? rawSource : undefined;
      const rawKind = c.req.query('kind');
      const kind = rawKind === 'image' || rawKind === 'video' || rawKind === 'audio' || rawKind === 'other' ? rawKind : undefined;
      const rawSort = c.req.query('sort');
      const sort = rawSort === 'newest' || rawSort === 'oldest' || rawSort === 'name' || rawSort === 'name-desc' ? rawSort : 'size';
      const pickable = c.req.query('pickable') === '1';
      const q = c.req.query('q');
      const page = parseInt(c.req.query('page') || '1', 10) || 1;
      const limit = parseInt(c.req.query('limit') || '48', 10) || 48;
      const refresh = c.req.query('refresh') === '1' || c.req.query('refresh') === 'true';

      const result = await assetsService.listAssets(user.userId, projectId, { tab, source, kind, sort, pickable, q, page, limit, refresh });
      return c.json(result);
    } catch (e) {
      console.error('[GET /api/projects/:id/assets]', e);
      return c.json({ error: 'Failed to load project assets' }, 500);
    }
  });

  /**
   * DELETE /api/projects/:id/assets/unused/batch
   *
   * Permanently delete selected unreferenced S3 keys after freshly recomputing
   * referencedKeys on the server.
   */
  router.delete('/api/projects/:id/assets/unused/batch', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      if (!projectId) return c.json({ error: 'Project id is required' }, 400);
      const project = await repository.getProject(user.userId, projectId);
      if (!project) return c.json({ error: 'Project not found' }, 404);
      const { keys } = await c.req.json();
      if (!Array.isArray(keys)) return c.json({ error: 'Expected an array of keys' }, 400);

      const outcome = await assetsService.deleteUnusedKeys(user.userId, projectId, keys);
      if (outcome.deletedKeys.length > 0) {
        projectEvents?.notifyProjectChanged({ userId: user.userId, projectId, reason: 'assets.changed' });
      }
      return c.json({ success: true, ...outcome });
    } catch (e) {
      console.error('[DELETE /api/projects/:id/assets/unused/batch]', e);
      return c.json({ error: 'Failed to delete unused assets' }, 500);
    }
  });

  /**
   * GET /api/projects/:id/orphans (legacy alias delegating to ProjectAssetsService)
   */
  router.get('/api/projects/:id/orphans', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      if (!projectId) return c.json({ error: 'Project id is required' }, 400);
      const project = await repository.getProject(user.userId, projectId);
      if (!project) return c.json({ error: 'Project not found' }, 404);

      const snap = await assetsService.getSnapshot(user.userId, projectId, true);
      const unused = snap.entries.filter((entry) => entry.status === 'unused');
      const result = await Promise.all(
        unused.map(async (entry) => ({
          key: entry.primaryKey,
          url: await storage.getPresignedUrl(entry.primaryKey),
          size: entry.totalSize,
        })),
      );
      return c.json(result);
    } catch (e) {
      console.error('[GET /api/projects/:id/orphans]', e);
      return c.json({ error: 'Failed to find orphan files' }, 500);
    }
  });

  /**
   * DELETE /api/projects/:id/orphans/batch (legacy alias, now server-side reference verified)
   */
  router.delete('/api/projects/:id/orphans/batch', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      if (!projectId) return c.json({ error: 'Project id is required' }, 400);
      const project = await repository.getProject(user.userId, projectId);
      if (!project) return c.json({ error: 'Project not found' }, 404);
      const { keys } = await c.req.json();
      if (!Array.isArray(keys)) return c.json({ error: 'Expected an array of keys' }, 400);

      const outcome = await assetsService.deleteUnusedKeys(user.userId, projectId, keys);
      if (outcome.deletedKeys.length > 0) {
        projectEvents?.notifyProjectChanged({ userId: user.userId, projectId, reason: 'assets.changed' });
      }
      return c.json({ success: true, ...outcome });
    } catch (e) {
      console.error('[DELETE /api/projects/:id/orphans/batch]', e);
      return c.json({ error: 'Failed to delete orphan files' }, 500);
    }
  });

  /**
   * POST /api/projects/:id/jobs/start
   *
   * Move targeted draft/failed jobs to pending and enqueue them without forcing
   * the client to PUT the entire jobs array.
   */
  router.post('/api/projects/:id/jobs/start', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      if (!projectId) return c.json({ error: 'Project id is required' }, 400);

      const project = await repository.getProject(user.userId, projectId);
      if (!project) return c.json({ error: 'Project not found' }, 404);

      const body = await c.req.json().catch(() => ({}));
      const mode = body?.mode === 'allDrafts'
        ? 'allDrafts'
        : body?.mode === 'selected'
          ? 'selected'
          : null;
      if (!mode) return c.json({ error: 'Invalid start mode' }, 400);

      const rawJobIds: unknown[] = Array.isArray(body?.jobIds) ? body.jobIds : [];
      const jobIds: string[] = Array.from(new Set(
        rawJobIds
          .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
          .map((id) => id.trim())
      ));

      if (mode === 'selected' && jobIds.length === 0) {
        return c.json({ error: 'jobIds are required' }, 400);
      }

      const startableJobs = await repository.findProjectJobsForStart(user.userId, projectId, { mode, jobIds });
      if (startableJobs.length === 0) {
        return c.json({ success: true, started: 0 }, 202);
      }

      const pendingCount = await repository.countPendingProjectJobs(user.userId, projectId);
      const movingToPendingCount = startableJobs.filter((job) => job.status !== 'pending').length;
      const futurePendingCount = pendingCount + movingToPendingCount;

      if (futurePendingCount > 0) {
        const estimatedNewSize = futurePendingCount * 25 * 1024 * 1024;
        const { allowed, currentUsage, limit } = await checkStorageLimit(
          user.userId,
          estimatedNewSize,
          userRepository,
          storage,
          exportStorage,
          repository
        );

        if (!allowed) {
          return c.json({
            error: `Storage limit exceeded. Cannot start generation. Remaining: ${((limit - currentUsage) / (1024 * 1024)).toFixed(1)}MB. Required: ~${(estimatedNewSize / (1024 * 1024)).toFixed(0)}MB.`
          }, 403);
        }
      }

      const startJobIds = startableJobs.map((job) => job.id);
      const started = await repository.startProjectJobs(user.userId, projectId, startJobIds);
      projectEvents?.notifyProjectChanged({
        userId: user.userId,
        projectId,
        reason: 'jobs.changed',
      });

      await queueManager.enqueueProjectJobs(user.userId, projectId, startJobIds);

      return c.json({ success: true, started }, 202);
    } catch (e) {
      console.error('[POST /api/projects/:id/jobs/start]', e);
      return c.json({ error: 'Failed to start project jobs' }, 500);
    }
  });

  /**
   * POST /api/projects/:id/run
   *
   * Kick off the server-side generation queue for all 'pending' jobs in the project.
   */
  router.post('/api/projects/:id/run', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      if (!projectId) return c.json({ error: 'Project id is required' }, 400);
      const project = await repository.getProject(user.userId, projectId);
      if (!project) return c.json({ error: 'Project not found' }, 404);

      // Storage check for pending jobs before enqueuing
      const allJobs = await repository.getProjectJobs(user.userId, projectId);
      const pendingJobsCount = allJobs.filter(j => j.status === 'pending').length;
      if (pendingJobsCount > 0) {
        // Simple estimate: 25MB per pending image
        const estimatedNewSize = pendingJobsCount * 25 * 1024 * 1024;
        const { allowed, currentUsage, limit } = await checkStorageLimit(
          user.userId, 
          estimatedNewSize, 
          userRepository, 
          storage, 
          exportStorage, 
          repository
        );

        if (!allowed) {
          return c.json({ 
            error: `Storage limit exceeded. Cannot start generation. Remaining: ${((limit - currentUsage) / (1024 * 1024)).toFixed(1)}MB. Required: ~${(estimatedNewSize / (1024 * 1024)).toFixed(0)}MB.`
          }, 403);
        }
      }

      // We explicitly don't await the queue processing
      queueManager.enqueueProject(user.userId, projectId);

      return c.json({ success: true }, 202);
    } catch (e) {
      console.error('[POST /api/projects/:id/run]', e);
      return c.json({ error: 'Failed to enqueue project tasks' }, 500);
    }
  });

  router.post('/api/poll', authMiddleware, async (c) => {
    try {
      // Trigger a manual poll of all detached tasks across all users
      // This is safe to call multiple times as generators handle their own status
      await queueManager.pollDetachedTasks();
      return c.json({ success: true, message: 'Poll completed' });
    } catch (e) {
      console.error('[POST /api/poll]', e);
      return c.json({ error: 'Failed to trigger poll' }, 500);
    }
  });

  router.post('/api/projects/:id/export', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      if (!projectId) return c.json({ error: 'Project id is required' }, 400);
      const body = await c.req.json();
      const itemIds = Array.isArray(body.itemIds)
        ? body.itemIds.filter((item: unknown): item is string => typeof item === 'string' && item.length > 0)
        : undefined;
      const packageName = typeof body.packageName === 'string' ? body.packageName : undefined;
      const exportVersion: 'raw' | 'optimized' = body.exportVersion === 'optimized' ? 'optimized' : 'raw';
      const includeUltraHdr = Boolean(body.includeUltraHdr);
      const watermarkSettings = body.watermarkSettings
        ? normalizePostWatermarkPayload(postWatermarkSettingSchema.parse(body.watermarkSettings))
        : undefined;
      const maxDimension = body.maxDimension !== undefined && body.maxDimension !== null
        ? exportMaxDimensionSchema.parse(body.maxDimension)
        : undefined;

      const { taskId } = await startProjectAlbumExport(exportDeps, user.userId, {
        projectId,
        itemIds,
        packageName,
        exportVersion,
        includeUltraHdr,
        watermarkSettings,
        maxDimension,
      });
      return c.json({ taskId });
    } catch (e) {
      if (e instanceof z.ZodError) return c.json({ error: 'Invalid export options' }, 400);
      if (e instanceof ProjectExportError) return c.json({ error: e.message }, e.status);
      console.error('[POST /api/projects/:id/export]', e);
      return c.json({ error: 'Failed to start export' }, 500);
    }
  });

  /**
   * POST /api/projects/:id/export-bundle
   *
   * Package a whole project — settings, workflow, album and every media file
   * they reference — into one portable .zip. The archive lands in the normal
   * exports list, so it can be downloaded, released to a drive, or sold like
   * any other package.
   */
  router.post('/api/projects/:id/export-bundle', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      if (!projectId) return c.json({ error: 'Project id is required' }, 400);

      const body = await c.req.json().catch(() => ({}));
      const packageName = typeof body?.packageName === 'string' ? body.packageName : undefined;

      const { taskId } = await startProjectBundleExport(exportDeps, user.userId, { projectId, packageName });
      return c.json({ taskId });
    } catch (e) {
      if (e instanceof ProjectExportError) return c.json({ error: e.message }, e.status);
      console.error('[POST /api/projects/:id/export-bundle]', e);
      return c.json({ error: 'Failed to start project export' }, 500);
    }
  });

  router.get('/api/projects/:id/export/:taskId', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const taskId = c.req.param('taskId');
      if (!taskId) return c.json({ error: 'Task id is required' }, 400);
      const task = await exportManager.getTask(user.userId, taskId);
      if (!task) return c.json({ error: 'Task not found' }, 404);
      return c.json(task);
    } catch (e) {
      console.error('[GET /api/projects/:id/export/:taskId]', e);
      return c.json({ error: 'Failed to get export status' }, 500);
    }
  });
  
  router.get('/api/exports', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const pageValue = Number(c.req.query('page') || '1');
      const pageSizeValue = Number(c.req.query('pageSize') || c.req.query('limit') || '20');
      const page = Math.max(1, Math.floor(Number.isFinite(pageValue) ? pageValue : 1));
      const pageSize = Math.max(1, Math.min(100, Math.floor(Number.isFinite(pageSizeValue) ? pageSizeValue : 20)));

      const result = await repository.getAllExportTasks(user.userId, page, pageSize);

      // Presign completed tasks on read
      const items = await Promise.all(result.items.map(t => exportManager.presignTask(t)));

      return c.json({ ...result, items });
    } catch (e) {
      console.error('[GET /api/exports]', e);
      return c.json({ error: 'Failed to list all exports' }, 500);
    }
  });

  router.get('/api/projects/:id/exports', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      if (!projectId) return c.json({ error: 'Project id is required' }, 400);
      const exports = await repository.getExportTasks(user.userId, projectId);
      return c.json(exports);
    } catch (e) {
      console.error('[GET /api/projects/:id/exports]', e);
      return c.json({ error: 'Failed to list exports' }, 500);
    }
  });

  /**
   * POST /api/exports/:taskId/upload-to-drive
   *
   * Queue a release of this export to one of the user's connected drives.
   * Returns { deliveryTaskId } immediately — frontend polls GET /api/deliveries/:id.
   */
  router.post('/api/exports/:taskId/upload-to-drive', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const taskId = c.req.param('taskId');

      const task = await repository.getExportTask(user.userId, taskId);
      if (!task) return c.json({ error: 'Export task not found' }, 404);
      if (task.status !== 'completed' || !task.s3Key) {
        return c.json({ error: 'Export is not ready for upload' }, 400);
      }

      const body = await c.req.json().catch(() => ({} as any));
      const requestedId = typeof body?.driveConnectionId === 'string' ? body.driveConnectionId : null;

      const connections = await prisma.driveConnection.findMany({
        where: { userId: user.userId },
        select: { id: true, provider: true },
        orderBy: { createdAt: 'desc' },
      });
      if (connections.length === 0) {
        return c.json({ error: 'No drive is connected. Connect one on the Releases page.' }, 400);
      }

      // With a single drive connected the caller may omit the target.
      const connection = requestedId
        ? connections.find((item) => item.id === requestedId)
        : connections.length === 1
          ? connections[0]
          : null;
      if (!connection) {
        return c.json(
          { error: requestedId ? 'Drive connection not found' : 'Pick which drive to release to.' },
          400,
        );
      }

      const deliveryTaskId = await deliveryManager.startDelivery(user.userId, taskId, {
        destination: 'drive',
        driveConnectionId: connection.id,
        driveProvider: connection.provider,
      });
      return c.json({ deliveryTaskId }, 202);
    } catch (e) {
      console.error('[POST /api/exports/:taskId/upload-to-drive]', e);
      return c.json({ error: 'Failed to submit drive release job' }, 500);
    }
  });

  /**
   * GET /api/deliveries/:id
   *
   * Poll the status of a delivery task (Drive upload).
   */
  router.get('/api/deliveries/:id', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const deliveryId = c.req.param('id');
      const task = await deliveryManager.getTask(user.userId, deliveryId);
      if (!task) return c.json({ error: 'Delivery task not found' }, 404);
      return c.json(task);
    } catch (e) {
      console.error('[GET /api/deliveries/:id]', e);
      return c.json({ error: 'Failed to get delivery status' }, 500);
    }
  });

  router.get('/api/deliveries', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const tasks = await repository.listActiveDeliveryTasks(user.userId);
      return c.json(tasks);
    } catch (e) {
      console.error('[GET /api/deliveries]', e);
      return c.json({ error: 'Failed to list delivery tasks' }, 500);
    }
  });


  router.get('/api/exports/:taskId', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const taskId = c.req.param('taskId');
      const task = await repository.getExportTask(user.userId, taskId);
      if (!task) return c.json({ error: 'Export not found' }, 404);
      return c.json(task);
    } catch (e) {
      console.error('[GET /api/exports/:taskId]', e);
      return c.json({ error: 'Failed to fetch export' }, 500);
    }
  });

  router.patch('/api/exports/:taskId', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const taskId = c.req.param('taskId');
      const body = await c.req.json().catch(() => ({} as any));
      const name = typeof body?.packageName === 'string' ? body.packageName.trim() : '';
      if (!name) return c.json({ error: 'A name is required' }, 400);
      const task = await repository.getExportTask(user.userId, taskId);
      if (!task) return c.json({ error: 'Export not found' }, 404);
      if (task.status !== 'completed') return c.json({ error: 'Only a finished export can be renamed' }, 409);
      const renamed = await exportManager.renameTask(user.userId, taskId, name);
      return c.json(renamed);
    } catch (e) {
      console.error('[PATCH /api/exports/:taskId]', e);
      return c.json({ error: 'Failed to rename export' }, 500);
    }
  });

  /**
   * GET /api/admin/export-orphans[?userId=]
   * Admin: archives that no export record points to — every account's, or
   * only `userId`'s — found by comparing the export bucket with the database
   * on each request.
   */
  router.get('/api/admin/export-orphans', authMiddleware, adminOnly, async (c) => {
    try {
      const userId = c.req.query('userId')?.trim();
      // A key prefix: keep it to one path segment.
      if (userId && userId.includes('/')) return c.json({ error: 'Invalid user' }, 400);
      const orphans = await exportManager.findOrphanArchives(userId || undefined);
      const owners = new Map<string, string | null>();
      for (const id of new Set(orphans.map((o) => o.userId))) {
        owners.set(id, (await userRepository.findById(id).catch(() => null))?.email ?? null);
      }
      return c.json(orphans.map((o) => ({ ...o, ownerEmail: owners.get(o.userId) ?? null })));
    } catch (e) {
      console.error('[GET /api/admin/export-orphans]', e);
      return c.json({ error: 'Failed to scan for orphaned archives' }, 500);
    }
  });

  /**
   * DELETE /api/admin/export-orphans  { ids: string[] }
   * Admin: deletes the listed orphans (files, or aborts unfinished uploads),
   * each only if it is still an orphan.
   */
  router.delete('/api/admin/export-orphans', authMiddleware, adminOnly, async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}));
      const ids = Array.isArray(body?.ids) ? body.ids.filter((k: unknown): k is string => typeof k === 'string') : [];
      if (ids.length === 0) return c.json({ error: 'No archives given' }, 400);
      return c.json(await exportManager.deleteOrphanArchives(ids));
    } catch (e) {
      console.error('[DELETE /api/admin/export-orphans]', e);
      return c.json({ error: 'Failed to delete orphaned archives' }, 500);
    }
  });

  router.delete('/api/exports/:taskId', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const taskId = c.req.param('taskId');
      const task = await repository.getExportTask(user.userId, taskId);
      if (!task) return c.json({ success: true });
      // Record first: an export still building notices and stops. Then the
      // files — whatever it already uploaded, or the finished archive.
      await repository.deleteExportTask(user.userId, taskId);
      try { await exportManager.removeTaskFiles(user.userId, taskId, task.s3Key); } catch (s3Err) {
        console.warn(`[ExportManager] Failed to delete files of export ${taskId}:`, s3Err);
      }
      return c.json({ success: true });
    } catch (e) {
      console.error('[DELETE /api/exports/:taskId]', e);
      return c.json({ error: 'Failed to delete export task' }, 500);
    }
  });

  // === Project bundle import ===

  /**
   * POST /api/project-imports
   *
   * Body is the raw .zip (no multipart wrapper) so a multi-gigabyte bundle
   * streams straight into storage instead of being buffered in memory. The
   * archive is unpacked into a new project by ProjectImportManager; the
   * response returns immediately with a task to poll.
   */
  router.post('/api/project-imports', authMiddleware, async (c) => {
    const user = c.get('user') as JwtPayload;
    const taskId = randomUUID();
    const s3Key = ProjectImportManager.uploadKey(user.userId, taskId);

    try {
      const rawName = c.req.header('x-file-name');
      const fileName = rawName ? decodeURIComponent(rawName).slice(0, 255) : undefined;

      const declaredLength = Number(c.req.header('content-length') || '0');
      if (Number.isFinite(declaredLength) && declaredLength > 0) {
        // The uploaded archive plus everything it unpacks to has to fit, so
        // reserve twice its size up front rather than failing halfway through.
        const { allowed, currentUsage, limit } = await checkStorageLimit(
          user.userId,
          declaredLength * 2,
          userRepository,
          storage,
          exportStorage,
          repository
        );
        if (!allowed) {
          return c.json({
            error: `Storage limit exceeded. Cannot import project. Remaining: ${((limit - currentUsage) / (1024 * 1024)).toFixed(1)}MB. Required: ~${((declaredLength * 2) / (1024 * 1024)).toFixed(1)}MB.`,
          }, 403);
        }
      }

      const body = c.req.raw.body;
      if (!body) return c.json({ error: 'No archive was uploaded' }, 400);

      await exportStorage.uploadStream(
        s3Key,
        Readable.fromWeb(body as any),
        'application/zip'
      );

      const size = await exportStorage.getSize(s3Key).catch(() => undefined);
      await projectImportManager.enqueue({ userId: user.userId, taskId, fileName, s3Key, size });

      return c.json({ taskId });
    } catch (e) {
      console.error('[POST /api/project-imports]', e);
      // Never leave a half-written archive eating the user's quota.
      await exportStorage.delete(s3Key).catch(() => {});
      return c.json({ error: 'Failed to upload project bundle' }, 500);
    }
  });

  /**
   * POST /api/project-imports/from-drive
   *
   * Import a bundle that sits on one of the user's connected drives. Only its
   * name and size are read here; ProjectImportManager downloads it straight
   * from the drive, so the archive is never copied into storage.
   */
  router.post('/api/project-imports/from-drive', authMiddleware, async (c) => {
    const user = c.get('user') as JwtPayload;
    const body = await c.req.json().catch(() => ({} as any));
    const driveConnectionId = typeof body?.driveConnectionId === 'string' ? body.driveConnectionId : '';
    const driveFileId = body?.fileId;
    if (!driveConnectionId || !isDriveItemId(driveFileId)) {
      return c.json({ error: 'Pick a file on a connected drive.' }, 400);
    }

    let file: { name: string; size: number };
    try {
      file = await withDriveConnection(prisma, user.userId, driveConnectionId, ({ provider, session, onTokenRefresh }) =>
        provider.openFile(session, driveFileId, onTokenRefresh)
      );
    } catch (e) {
      console.error('[POST /api/project-imports/from-drive]', e);
      const { status, message } = driveErrorAnswer(e);
      return c.json({ error: message }, status);
    }

    try {
      // Bundled media is stored already compressed, so the archive's size is a
      // fair estimate; the worker checks the unpacked size before writing.
      const { allowed, currentUsage, limit } = await checkStorageLimit(
        user.userId,
        file.size,
        userRepository,
        storage,
        exportStorage,
        repository
      );
      if (!allowed) {
        return c.json({
          error: `Storage limit exceeded. Cannot import project. Remaining: ${((limit - currentUsage) / (1024 * 1024)).toFixed(1)}MB. Required: ~${(file.size / (1024 * 1024)).toFixed(1)}MB.`,
        }, 403);
      }

      const taskId = randomUUID();
      await projectImportManager.enqueue({
        userId: user.userId,
        taskId,
        fileName: file.name.slice(0, 255),
        size: file.size,
        driveConnectionId,
        driveFileId,
      });
      return c.json({ taskId });
    } catch (e) {
      console.error('[POST /api/project-imports/from-drive]', e);
      return c.json({ error: 'Failed to start the import' }, 500);
    }
  });

  router.get('/api/project-imports', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const pageValue = Number(c.req.query('page') || '1');
      const pageSizeValue = Number(c.req.query('pageSize') || c.req.query('limit') || '10');
      const page = Math.max(1, Math.floor(Number.isFinite(pageValue) ? pageValue : 1));
      const pageSize = Math.max(1, Math.min(50, Math.floor(Number.isFinite(pageSizeValue) ? pageSizeValue : 10)));

      const result = await repository.getProjectImportTasks(user.userId, page, pageSize);
      return c.json(result);
    } catch (e) {
      console.error('[GET /api/project-imports]', e);
      return c.json({ error: 'Failed to list project imports' }, 500);
    }
  });

  router.get('/api/project-imports/:taskId', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const task = await repository.getProjectImportTask(user.userId, c.req.param('taskId'));
      if (!task) return c.json({ error: 'Import not found' }, 404);
      return c.json(task);
    } catch (e) {
      console.error('[GET /api/project-imports/:taskId]', e);
      return c.json({ error: 'Failed to fetch import' }, 500);
    }
  });

  router.delete('/api/project-imports/:taskId', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const taskId = c.req.param('taskId');
      const task = await repository.getProjectImportTask(user.userId, taskId);
      if (!task) return c.json({ error: 'Import not found' }, 404);
      if (task.status === 'processing') {
        return c.json({ error: 'This import is still running' }, 409);
      }
      // Only the record goes away — an imported project is the user's to keep.
      if (task.s3Key) {
        await exportStorage.delete(task.s3Key).catch((s3Err) => {
          console.warn(`[DELETE /api/project-imports/:taskId] Failed to delete ${task.s3Key}:`, s3Err);
        });
      }
      await repository.deleteProjectImportTask(user.userId, taskId);
      return c.json({ success: true });
    } catch (e) {
      console.error('[DELETE /api/project-imports/:taskId]', e);
      return c.json({ error: 'Failed to delete import task' }, 500);
    }
  });

  return router;
}
