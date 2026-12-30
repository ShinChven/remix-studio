/**
 * Project bundle format — a single .zip that carries one project's settings,
 * workflow, album metadata and every media file those reference, so a project
 * can be moved between Remix Studio installations (or restored later).
 *
 * Layout:
 *   project.json      manifest (see ProjectBundleManifest)
 *   media/<name>      one entry per referenced storage object
 *
 * Every storage key inside the manifest is rewritten to its bundle-relative
 * media path, so the archive is self-contained: an importer never has to know
 * anything about the exporting installation's bucket layout.
 */

import type {
  AlbumItem,
  AlbumItemHdrInfo,
  CivitaiGenerationConfig,
  ComfyWorkflow,
  Project,
  ProjectNote,
  ProjectNoteSource,
  UltraHdrGainMapMetadata,
  UltraHdrParams,
  WorkflowItem,
} from '../../src/types';
import { normalizeComfyAddress, parseComfyWorkflow } from '../../src/lib/comfyWorkflow';
import { sanitizeCivitaiConfig } from '../../src/lib/civitai';
import { normalizeUltraHdrEncoding, normalizeUltraHdrLook } from '../../src/lib/ultra-hdr-params';

export const PROJECT_BUNDLE_KIND = 'remix-studio-project';
export const PROJECT_BUNDLE_VERSION = 1;
export const PROJECT_BUNDLE_MANIFEST_ENTRY = 'project.json';
export const PROJECT_BUNDLE_MEDIA_PREFIX = 'media/';
const MAX_BUNDLE_NOTES = 1000;
const MAX_BUNDLE_NOTE_TITLE = 200;
const MAX_BUNDLE_NOTE_CONTENT = 100_000;
const VALID_NOTE_SOURCES = new Set<ProjectNoteSource>(['manual', 'assistant', 'mcp']);

export interface ProjectBundleNote {
  title?: string;
  content: string;
  pinned?: boolean;
  source?: ProjectNoteSource;
  updatedBySource?: ProjectNoteSource;
  createdAt?: number;
  updatedAt?: number;
}

/** Settings copied verbatim onto the imported project. */
export interface ProjectBundleSettings {
  name: string;
  description?: string;
  type?: Project['type'];
  status?: Project['status'];
  providerId?: string;
  modelConfigId?: string;
  aspectRatio?: string;
  quality?: string;
  format?: Project['format'];
  background?: string;
  shuffle?: boolean;
  prefix?: string;
  systemPrompt?: string;
  temperature?: number;
  maxTokens?: number;
  duration?: number;
  resolution?: string;
  sound?: Project['sound'];
  singleFrame?: Project['singleFrame'];
  showDisabledItems?: boolean;
  comfyUrl?: string;
  comfyWorkflow?: ComfyWorkflow;
  civitaiConfig?: CivitaiGenerationConfig;
  hdrEnabled?: boolean;
  hdrDefaultParams?: UltraHdrParams;
  albumAgentBlocked?: boolean;
  agentBlocked?: boolean;
  createdAt?: number;
}

/** One file carried in the archive. */
export interface ProjectBundleMediaEntry {
  /** Path inside the zip, always beginning with `media/`. */
  path: string;
  /** Storage key this file came from — informational, never used on import. */
  sourceKey?: string;
  size?: number;
}

export interface ProjectBundleManifest {
  kind: typeof PROJECT_BUNDLE_KIND;
  formatVersion: number;
  exportedAt: number;
  /** Id the project had in the source installation — informational. */
  sourceProjectId?: string;
  project: ProjectBundleSettings;
  /** Media values point at bundle paths, not storage keys. */
  workflow: WorkflowItem[];
  /** Media values point at bundle paths, not storage keys. */
  album: AlbumItem[];
  /** Optional project notes/logs carried across installations (never includes groupId). */
  notes?: ProjectBundleNote[];
  media: ProjectBundleMediaEntry[];
}

/** Media-carrying workflow item types. */
const MEDIA_WORKFLOW_TYPES = new Set(['image', 'video', 'audio']);

function isMediaWorkflowItem(item: WorkflowItem): boolean {
  return MEDIA_WORKFLOW_TYPES.has(item.type);
}

/**
 * Sanitize one path segment for use inside the archive. Keeps the extension
 * readable while refusing anything that could escape the media directory.
 */
function safeSegment(value: string, fallback: string): string {
  const base = (value.split('/').pop() || '').trim();
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '');
  return cleaned || fallback;
}

/**
 * Assigns each storage key a unique path inside the archive and hands out the
 * mapping. Keys are collected in first-seen order so the manifest and the
 * archive entries can never drift apart.
 */
export class BundleMediaMap {
  private readonly byKey = new Map<string, ProjectBundleMediaEntry>();
  private readonly usedPaths = new Set<string>();

  /** Record a storage key, returning the bundle path that will hold it. */
  add(key: string | undefined | null, sizeHint?: number): string | undefined {
    if (!key || typeof key !== 'string') return undefined;
    const trimmed = key.trim();
    // data: URLs and remote http(s) references are inlined values, not stored
    // objects — they survive the round trip untouched.
    if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('http')) return undefined;

    const existing = this.byKey.get(trimmed);
    if (existing) {
      if (existing.size == null && sizeHint != null) existing.size = sizeHint;
      return existing.path;
    }

    const name = safeSegment(trimmed, `file_${this.byKey.size + 1}`);
    let path = `${PROJECT_BUNDLE_MEDIA_PREFIX}${name}`;
    let suffix = 1;
    while (this.usedPaths.has(path)) {
      path = `${PROJECT_BUNDLE_MEDIA_PREFIX}${suffix}_${name}`;
      suffix++;
    }
    this.usedPaths.add(path);

    const entry: ProjectBundleMediaEntry = { path, sourceKey: trimmed, size: sizeHint };
    this.byKey.set(trimmed, entry);
    return path;
  }

  /** Rewrite a value to its bundle path, leaving non-storage values alone. */
  rewrite(value: string | undefined | null, sizeHint?: number): string | undefined {
    if (value == null) return undefined;
    return this.add(value, sizeHint) ?? value;
  }

  entries(): ProjectBundleMediaEntry[] {
    return Array.from(this.byKey.values());
  }

  get size(): number {
    return this.byKey.size;
  }
}

function rewriteContexts(
  values: string[] | undefined,
  media: BundleMediaMap
): string[] | undefined {
  if (!values?.length) return values;
  return values.map((value) => media.rewrite(value) ?? value);
}

/**
 * Build the manifest for a project, collecting every storage key it references
 * along the way. The returned media list is exactly what must be added to the
 * archive, in the order the caller should add it.
 */
export function buildProjectBundleManifest(input: {
  project: Project;
  workflow: WorkflowItem[];
  album: AlbumItem[];
  notes?: ProjectNote[];
}): ProjectBundleManifest {
  const media = new BundleMediaMap();
  const { project } = input;

  const workflow: WorkflowItem[] = input.workflow.map((item) => {
    if (!isMediaWorkflowItem(item)) return { ...item };
    return {
      ...item,
      value: media.rewrite(item.value, item.size) ?? item.value,
      thumbnailUrl: media.rewrite(item.thumbnailUrl),
      optimizedUrl: media.rewrite(item.optimizedUrl),
    };
  });

  const album: AlbumItem[] = input.album.map((item) => {
    const imageUrl = media.rewrite(item.imageUrl, item.size) ?? item.imageUrl;
    const thumbnailUrl = media.rewrite(item.thumbnailUrl, item.thumbnailSize);
    const optimizedUrl = media.rewrite(item.optimizedUrl, item.optimizedSize);
    const imageContexts = rewriteContexts(item.imageContexts, media);
    const videoContexts = rewriteContexts(item.videoContexts, media);
    const audioContexts = rewriteContexts(item.audioContexts, media);
    let hdr: AlbumItemHdrInfo | undefined;
    if (item.hdr) {
      const gainMapUrl = media.rewrite(item.hdr.gainMapUrl, item.hdr.gainMapSize);
      const optGainMapUrl = media.rewrite(item.hdr.optGainMapUrl, item.hdr.optGainMapSize);
      hdr = {
        ...item.hdr,
        gainMapUrl: isBundleMediaPath(gainMapUrl) ? gainMapUrl : undefined,
        optGainMapUrl: isBundleMediaPath(optGainMapUrl) ? optGainMapUrl : undefined,
      };
    }
    return {
      ...item,
      // The libraries don't travel with the bundle, so neither do references to them.
      sourceItems: undefined,
      imageUrl,
      thumbnailUrl,
      optimizedUrl,
      imageContexts,
      videoContexts,
      audioContexts,
      ...(hdr ? { hdr } : {}),
    };
  });

  return {
    kind: PROJECT_BUNDLE_KIND,
    formatVersion: PROJECT_BUNDLE_VERSION,
    exportedAt: Date.now(),
    sourceProjectId: project.id,
    project: {
      name: project.name,
      description: project.description,
      type: project.type,
      status: project.status,
      providerId: project.providerId,
      modelConfigId: project.modelConfigId,
      aspectRatio: project.aspectRatio,
      quality: project.quality,
      format: project.format,
      background: project.background,
      shuffle: project.shuffle,
      prefix: project.prefix,
      systemPrompt: project.systemPrompt,
      temperature: project.temperature,
      maxTokens: project.maxTokens,
      duration: project.duration,
      resolution: project.resolution,
      sound: project.sound,
      singleFrame: project.singleFrame,
      showDisabledItems: project.showDisabledItems,
      comfyUrl: project.comfyUrl,
      comfyWorkflow: project.comfyWorkflow,
      // comfyPassword stays out: bundles get handed around, a password shouldn't.
      civitaiConfig: project.civitaiConfig,
      ...(typeof project.hdrEnabled === 'boolean' ? { hdrEnabled: project.hdrEnabled } : {}),
      ...(project.hdrDefaultParams ? { hdrDefaultParams: project.hdrDefaultParams } : {}),
      ...(project.albumAgentBlocked ? { albumAgentBlocked: true } : {}),
      ...(project.agentBlocked ? { agentBlocked: true } : {}),
      createdAt: project.createdAt,
    },
    workflow,
    album,
    ...(input.notes && input.notes.length > 0
      ? {
          notes: input.notes.slice(0, MAX_BUNDLE_NOTES).map((note) => ({
            title: note.title,
            content: note.content,
            pinned: note.pinned,
            source: note.source,
            updatedBySource: note.updatedBySource,
            createdAt: note.createdAt,
            updatedAt: note.updatedAt,
          })),
        }
      : {}),
    media: media.entries(),
  };
}

export class ProjectBundleError extends Error {}

function parseBundleComfyUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  try {
    return normalizeComfyAddress(value);
  } catch {
    return undefined;
  }
}

function parseBundleComfyWorkflow(value: unknown): ComfyWorkflow | undefined {
  if (value === undefined || value === null) return undefined;
  const parsed = parseComfyWorkflow(value);
  return parsed.ok ? parsed.workflow : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0);
  return items.length > 0 ? items : undefined;
}

const VALID_HDR_STATUSES = new Set<AlbumItemHdrInfo['status']>(['pending', 'processing', 'ready', 'stale', 'failed']);

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function nonNegInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

function parseBundleUltraHdrParams(value: unknown): UltraHdrParams | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const look = normalizeUltraHdrLook({
    stops: finiteNumber(raw.stops),
    knee: finiteNumber(raw.knee),
    curve: finiteNumber(raw.curve),
    sat: finiteNumber(raw.sat),
  });
  const encoding = normalizeUltraHdrEncoding({
    gainMapQuality: finiteNumber(raw.gainMapQuality),
    gainMapScale: finiteNumber(raw.gainMapScale),
  });
  const preset = typeof raw.preset === 'string' && raw.preset.trim() ? raw.preset.trim().slice(0, 128) : undefined;
  return { ...(preset ? { preset } : {}), ...look, ...encoding };
}

function parseBundleGainMapMetadata(value: unknown): UltraHdrGainMapMetadata | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const maxContentBoost = finiteNumber(raw.maxContentBoost);
  const minContentBoost = finiteNumber(raw.minContentBoost);
  const hdrCapacityMax = finiteNumber(raw.hdrCapacityMax);
  const channels = raw.channels === 1 || raw.channels === 3 ? raw.channels : undefined;
  if (maxContentBoost === undefined || minContentBoost === undefined || hdrCapacityMax === undefined || channels === undefined) {
    return undefined;
  }
  return { maxContentBoost, minContentBoost, hdrCapacityMax, channels };
}

function parseBundleAlbumItemHdr(value: unknown): AlbumItemHdrInfo | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const params = parseBundleUltraHdrParams(raw);
  if (!params) return undefined;
  const status: AlbumItemHdrInfo['status'] = VALID_HDR_STATUSES.has(raw.status as any)
    ? (raw.status as AlbumItemHdrInfo['status'])
    : 'stale';
  const gainMapUrl = isBundleMediaPath(raw.gainMapUrl as string) ? (raw.gainMapUrl as string) : undefined;
  const optGainMapUrl = isBundleMediaPath(raw.optGainMapUrl as string) ? (raw.optGainMapUrl as string) : undefined;
  return {
    id: typeof raw.id === 'string' ? raw.id : '',
    albumItemId: typeof raw.albumItemId === 'string' ? raw.albumItemId : '',
    ...(params.preset ? { preset: params.preset } : {}),
    stops: params.stops,
    knee: params.knee,
    curve: params.curve,
    sat: params.sat,
    gainMapQuality: params.gainMapQuality,
    gainMapScale: params.gainMapScale,
    paramsHash: typeof raw.paramsHash === 'string' ? raw.paramsHash : '',
    status,
    ...(gainMapUrl ? { gainMapUrl } : {}),
    ...(optGainMapUrl ? { optGainMapUrl } : {}),
    ...(nonNegInt(raw.gainMapSize) !== undefined ? { gainMapSize: nonNegInt(raw.gainMapSize) } : {}),
    ...(nonNegInt(raw.optGainMapSize) !== undefined ? { optGainMapSize: nonNegInt(raw.optGainMapSize) } : {}),
    ...(parseBundleGainMapMetadata(raw.gainMapMetadata) ? { gainMapMetadata: parseBundleGainMapMetadata(raw.gainMapMetadata) } : {}),
    ...(typeof raw.generatedHash === 'string' && raw.generatedHash ? { generatedHash: raw.generatedHash } : {}),
    ...(typeof raw.error === 'string' && raw.error ? { error: raw.error.slice(0, 2000) } : {}),
    ...(finiteNumber(raw.generatedAt) !== undefined ? { generatedAt: finiteNumber(raw.generatedAt) } : {}),
  };
}

/**
 * Validate a parsed `project.json`. Throws ProjectBundleError with a message
 * meant for the user when the archive is not a project bundle we can read.
 */
export function parseProjectBundleManifest(raw: unknown): ProjectBundleManifest {
  if (!raw || typeof raw !== 'object') {
    throw new ProjectBundleError('project.json is not a valid manifest');
  }
  const manifest = raw as Record<string, any>;

  if (manifest.kind !== PROJECT_BUNDLE_KIND) {
    throw new ProjectBundleError('This archive is not a Remix Studio project bundle');
  }
  const formatVersion = Number(manifest.formatVersion);
  if (!Number.isFinite(formatVersion) || formatVersion < 1) {
    throw new ProjectBundleError('project.json is missing a valid formatVersion');
  }
  if (formatVersion > PROJECT_BUNDLE_VERSION) {
    throw new ProjectBundleError(
      `This bundle was exported by a newer version (format ${formatVersion}); upgrade before importing it`
    );
  }
  const project = manifest.project;
  if (!project || typeof project !== 'object' || typeof project.name !== 'string' || !project.name.trim()) {
    throw new ProjectBundleError('project.json is missing the project name');
  }

  const workflow: WorkflowItem[] = Array.isArray(manifest.workflow)
    ? manifest.workflow.filter((item: any) => item && typeof item === 'object' && typeof item.type === 'string')
    : [];
  const album: AlbumItem[] = Array.isArray(manifest.album)
    ? manifest.album.filter((item: any) => item && typeof item === 'object')
    : [];
  const media: ProjectBundleMediaEntry[] = Array.isArray(manifest.media)
    ? manifest.media
        .filter((entry: any) => entry && typeof entry.path === 'string')
        .map((entry: any) => ({
          path: entry.path,
          sourceKey: typeof entry.sourceKey === 'string' ? entry.sourceKey : undefined,
          size: typeof entry.size === 'number' ? entry.size : undefined,
        }))
    : [];
  const rawNotes = Array.isArray(manifest.notes) ? manifest.notes : [];
  if (rawNotes.length > MAX_BUNDLE_NOTES) {
    throw new ProjectBundleError(`Bundle contains too many notes (max ${MAX_BUNDLE_NOTES})`);
  }
  const notes: ProjectBundleNote[] = rawNotes
    .filter((entry: any) => entry && typeof entry === 'object' && typeof entry.content === 'string' && entry.content.trim().length > 0)
    .map((entry: any) => {
      if (entry.content.length > MAX_BUNDLE_NOTE_CONTENT) {
        throw new ProjectBundleError(`Bundle note content exceeds ${MAX_BUNDLE_NOTE_CONTENT} characters`);
      }
      const source: ProjectNoteSource = VALID_NOTE_SOURCES.has(entry.source) ? entry.source : 'manual';
      const updatedBySource: ProjectNoteSource | undefined = VALID_NOTE_SOURCES.has(entry.updatedBySource) ? entry.updatedBySource : undefined;
      return {
        title: typeof entry.title === 'string' && entry.title.trim() ? entry.title.trim().slice(0, MAX_BUNDLE_NOTE_TITLE) : undefined,
        content: entry.content,
        pinned: entry.pinned === true,
        source,
        updatedBySource,
        createdAt: typeof entry.createdAt === 'number' && Number.isFinite(entry.createdAt) ? entry.createdAt : undefined,
        updatedAt: typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt) ? entry.updatedAt : undefined,
      };
    });

  return {
    kind: PROJECT_BUNDLE_KIND,
    formatVersion,
    exportedAt: typeof manifest.exportedAt === 'number' ? manifest.exportedAt : Date.now(),
    sourceProjectId: typeof manifest.sourceProjectId === 'string' ? manifest.sourceProjectId : undefined,
    project: {
      name: project.name.trim().slice(0, 256),
      description: typeof project.description === 'string' ? project.description.slice(0, 2000) : undefined,
      type: ['image', 'text', 'video', 'audio', 'comfyui', 'civitai'].includes(project.type) ? project.type : 'image',
      status: project.status === 'archived' ? 'archived' : 'active',
      providerId: typeof project.providerId === 'string' ? project.providerId : undefined,
      modelConfigId: typeof project.modelConfigId === 'string' ? project.modelConfigId : undefined,
      aspectRatio: typeof project.aspectRatio === 'string' ? project.aspectRatio : undefined,
      quality: typeof project.quality === 'string' ? project.quality : undefined,
      format: typeof project.format === 'string' ? project.format : undefined,
      background: typeof project.background === 'string' ? project.background : undefined,
      shuffle: typeof project.shuffle === 'boolean' ? project.shuffle : undefined,
      prefix: typeof project.prefix === 'string' ? project.prefix : undefined,
      systemPrompt: typeof project.systemPrompt === 'string' ? project.systemPrompt : undefined,
      temperature: typeof project.temperature === 'number' ? project.temperature : undefined,
      maxTokens: typeof project.maxTokens === 'number' ? project.maxTokens : undefined,
      duration: typeof project.duration === 'number' ? project.duration : undefined,
      resolution: typeof project.resolution === 'string' ? project.resolution : undefined,
      sound: project.sound === 'on' || project.sound === 'off' ? project.sound : undefined,
      singleFrame: project.singleFrame === 'start' || project.singleFrame === 'end' ? project.singleFrame : undefined,
      showDisabledItems: typeof project.showDisabledItems === 'boolean' ? project.showDisabledItems : undefined,
      comfyUrl: parseBundleComfyUrl(project.comfyUrl),
      comfyWorkflow: parseBundleComfyWorkflow(project.comfyWorkflow),
      civitaiConfig: sanitizeCivitaiConfig(project.civitaiConfig),
      ...(typeof project.hdrEnabled === 'boolean' ? { hdrEnabled: project.hdrEnabled } : {}),
      ...(parseBundleUltraHdrParams(project.hdrDefaultParams) ? { hdrDefaultParams: parseBundleUltraHdrParams(project.hdrDefaultParams) } : {}),
      ...(project.albumAgentBlocked === true ? { albumAgentBlocked: true } : {}),
      ...(project.agentBlocked === true ? { agentBlocked: true } : {}),
      createdAt: typeof project.createdAt === 'number' ? project.createdAt : undefined,
    },
    workflow: workflow.map((item: any) => ({
      ...item,
      selectedTags: asStringArray(item.selectedTags),
    })) as WorkflowItem[],
    album: album.map((item: any) => {
      const hdr = parseBundleAlbumItemHdr(item.hdr);
      return {
        ...item,
        tags: asStringArray(item.tags),
        hdr,
      };
    }) as AlbumItem[],
    ...(notes.length > 0 ? { notes } : {}),
    media,
  };
}

/** True when a manifest value points at a file carried inside the bundle. */
export function isBundleMediaPath(value: string | undefined | null): value is string {
  return typeof value === 'string' && value.startsWith(PROJECT_BUNDLE_MEDIA_PREFIX);
}

/**
 * Reject archive entry names that would escape the extraction root. We never
 * write zip entries to disk, but the same names become storage keys.
 */
export function isSafeBundlePath(path: string): boolean {
  if (!path || path.startsWith('/') || path.includes('\\')) return false;
  if (path.includes('..')) return false;
  if (/^[a-zA-Z]:/.test(path)) return false;
  return true;
}

/** Storage-key basename for an imported media file. */
export function bundlePathToFilename(path: string): string {
  const raw = path.slice(PROJECT_BUNDLE_MEDIA_PREFIX.length);
  return safeSegment(raw, 'file');
}
