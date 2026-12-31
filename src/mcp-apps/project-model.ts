import type { ProjectViewResult, ProjectWorkflowStep } from './shared/contracts';
import type { Translator } from './shared/i18n';

export type StatTone = 'info' | 'success' | 'danger';
export type PreviewKind = 'image' | 'video' | 'audio';

export interface ProjectStat {
  label: string;
  value: number;
  tone?: StatTone;
}

export interface ProjectStepView {
  /** What the step is: "Text", "Library", "LoRA"… */
  label: string;
  /** The library a library step draws from, or that it no longer exists. */
  library?: { name: string; missing: boolean; itemCount: number | null };
  tags: string[];
  /** The prompt of a text step. */
  text?: string;
  /** A media step's pinned file, or that the slot is empty. */
  preview?: { kind: PreviewKind; url?: string };
  emptySlot: boolean;
  /** The models of a checkpoint or LoRA step, with any LoRA strength. */
  models: string[];
  disabled: boolean;
}

/** What the project view shows, worked out from a project tool's result. */
export interface ProjectView {
  projectId: string;
  title: string;
  status?: string;
  url?: string;
  chips: string[];
  description?: string;
  /** One line saying what the call did, for the calls that changed something. */
  summary?: string;
  stats: ProjectStat[];
  /** Null when the call did not read the workflow. */
  steps: ProjectStepView[] | null;
  promptPreviews: string[];
}

const MEDIA_STEPS = new Set<string>(['image', 'video', 'audio']);

function stepLabel(itemType: string, t: Translator): string {
  const key = `step_${itemType}`;
  if (t.has(key)) return t(key);
  // A step type this view does not know yet: show its own name.
  return itemType
    .split(/[_-]/g)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

function toStepView(step: ProjectWorkflowStep, mediaUrls: Record<string, string>, t: Translator): ProjectStepView {
  const isMedia = MEDIA_STEPS.has(step.itemType);
  const pinned = isMedia ? step.value || undefined : undefined;
  const previewKey = step.itemType === 'image'
    ? step.thumbnailUrl || step.optimizedUrl || pinned
    : step.itemType === 'video'
      ? step.thumbnailUrl
      : undefined;

  return {
    label: stepLabel(step.itemType, t),
    library: step.libraryId
      ? step.libraryName
        ? { name: step.libraryName, missing: false, itemCount: step.libraryItemCount ?? null }
        : { name: t(step.libraryBlocked ? 'blockedLibrary' : 'missingLibrary'), missing: true, itemCount: null }
      : undefined,
    tags: Array.isArray(step.selectedTags) ? step.selectedTags : [],
    text: !isMedia && !step.libraryId && step.value ? step.value : undefined,
    preview: pinned
      ? { kind: step.itemType as PreviewKind, url: previewKey ? mediaUrls[previewKey] : undefined }
      : undefined,
    emptySlot: isMedia && !pinned,
    models: [...(step.models ?? []), ...(step.loras ?? [])].map((model) =>
      typeof model.strength === 'number' ? `${model.name} ×${model.strength}` : model.name),
    disabled: Boolean(step.disabled),
  };
}

function summaryOf(data: ProjectViewResult, t: Translator): string | undefined {
  switch (data.action) {
    case 'created':
      return t('projectCreated');
    case 'updated':
      return t('projectUpdated');
    case 'drafted':
      return typeof data.drafted === 'number' ? t('draftsStaged', { count: data.drafted }) : undefined;
    default:
      return undefined;
  }
}

export function toProjectView(
  data: ProjectViewResult,
  mediaUrls: Record<string, string>,
  t: Translator,
): ProjectView {
  const counts = data.counts;
  const stats: ProjectStat[] = counts
    ? [
        { label: t('drafts'), value: counts.drafts },
        { label: t('queued'), value: counts.queued, tone: counts.queued > 0 ? 'info' : undefined },
        { label: t('completed'), value: counts.completed, tone: counts.completed > 0 ? 'success' : undefined },
        ...(counts.albumItems === undefined ? [] : [{ label: t('album'), value: counts.albumItems }]),
        ...(counts.failed > 0 ? [{ label: t('failed'), value: counts.failed, tone: 'danger' as const }] : []),
      ]
    : [];

  return {
    projectId: data.projectId,
    title: data.name || data.projectId,
    status: data.status ? t.status(data.status) : undefined,
    url: data.url,
    chips: [
      data.type ? data.type.toUpperCase() : null,
      data.modelConfigId,
      data.aspectRatio,
      data.quality,
      data.resolution,
      data.format ? data.format.toUpperCase() : null,
      data.duration != null ? `${data.duration}s` : null,
    ].filter((chip): chip is string => Boolean(chip)),
    description: data.description || undefined,
    summary: summaryOf(data, t),
    stats,
    steps: Array.isArray(data.workflowItems)
      ? data.workflowItems.map((step) => toStepView(step, mediaUrls, t))
      : null,
    promptPreviews: data.action === 'drafted' ? data.promptPreviews ?? [] : [],
  };
}
