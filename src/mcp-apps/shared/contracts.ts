/**
 * The results the MCP Apps views render, shared by the tools that produce them
 * (server/mcp/tool-definitions.ts) and the views that read them. A field the
 * server renames stops compiling here instead of leaving a view to fall back
 * to placeholders.
 */

/** Result `_meta` key carrying presigned URLs for the storage keys in a result. */
export const MEDIA_URLS_META_KEY = 'remix-studio/mediaUrls';

/** What the call behind a project result did. */
export type ProjectViewAction = 'read' | 'created' | 'updated' | 'drafted' | 'counted';

/** A project's jobs by stage, and the results in its album. */
export interface ProjectJobCounts {
  /** Staged by draft_jobs, not yet started. */
  drafts: number;
  pending: number;
  processing: number;
  /** pending + processing: what is waiting or running now. */
  queued: number;
  completed: number;
  failed: number;
  totalJobs: number;
  /** Left out when the user hid the album from AI agents. */
  albumItems?: number;
}

/** A Civitai model in a checkpoint or LoRA step. */
export interface ProjectWorkflowModel {
  ref: string;
  name: string;
  type?: string;
  strength?: number;
  triggerWords?: string[];
}

/** One workflow step, in the shape the project tools take and return. */
export interface ProjectWorkflowStep {
  id?: string;
  /**
   * text | library | image | video | audio, and on Civitai projects also
   * negative_text | negative_text_library | checkpoint | lora. For Remix Runner
   * models that take LoRAs, runner_lora.
   */
  itemType: string;
  /** The prompt of a text step, or the storage key a media step pins. */
  value?: string;
  /** The library a library step draws from. */
  libraryId?: string;
  libraryName?: string | null;
  libraryType?: string | null;
  libraryItemCount?: number | null;
  /** The user hid this library from AI agents; its name, type and count are withheld. */
  libraryBlocked?: boolean;
  selectedTags?: string[];
  disabled: boolean;
  /** Storage keys of a media step's previews. */
  thumbnailUrl?: string;
  optimizedUrl?: string;
  models?: ProjectWorkflowModel[];
  /** The LoRAs of a runner_lora step. Each job uses one. */
  loras?: { key: string; name: string; strength: number }[];
}

/**
 * The result of every tool the project view renders: get_project,
 * create_project_with_workflow, update_project, draft_jobs and
 * get_project_job_counts. A tool may add fields of its own.
 */
export interface ProjectViewResult {
  action: ProjectViewAction;
  projectId: string;
  url: string;
  name: string;
  description?: string | null;
  groupId?: string | null;
  groupName?: string | null;
  type?: string | null;
  status?: string | null;
  modelConfigId?: string | null;
  aspectRatio?: string | null;
  quality?: string | null;
  format?: string | null;
  resolution?: string | null;
  duration?: number | null;
  /** The user hid the project's album from AI agents. */
  albumBlocked?: boolean;
  counts?: ProjectJobCounts;
  /** Absent when the call did not read the workflow. */
  workflowItems?: ProjectWorkflowStep[];
  /** update_project: the project fields it changed. */
  updatedFields?: string[];
  /** draft_jobs: how many drafts it staged, and the first few prompts. */
  drafted?: number;
  promptPreviews?: string[];
  message?: string;
}

/** The result of get_post, which the post view renders. */
export interface PostViewResult {
  id: string;
  campaignId: string;
  textContent: string | null;
  status: string;
  scheduledAt: string | Date | null;
  createdAt: string | Date;
  url: string;
  campaignUrl: string;
  media: {
    id: string;
    type: string;
    status: string;
    /** Storage keys, signed into the result `_meta` for the view. */
    sourceUrl: string;
    processedUrl: string | null;
    thumbnailUrl: string | null;
    /** Bytes. Stored as a BigInt, which JSON cannot carry. */
    size: number | null;
    errorMsg: string | null;
  }[];
  executions: {
    id: string;
    status: string;
    externalUrl: string | null;
    errorMsg: string | null;
    publishedAt: string | Date | null;
  }[];
}
