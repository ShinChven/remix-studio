import { ASK_USER_TOOL_NAME } from './ask-user-tool';
import { DELETE_MEMORY_TOOL_NAME, SAVE_MEMORY_TOOL_NAME } from './memory-tools';
import { UPDATE_STEPS_TOOL_NAME } from './update-steps-tool';

/** Areas the assistant's tools are grouped by in the composer's tool picker. */
export type AssistantToolGroup = 'core' | 'account' | 'libraries' | 'projects' | 'generation' | 'campaigns' | 'skills' | 'memory';

/** Tools the assistant needs to talk with the user; they cannot be turned off. */
export const LOCKED_ASSISTANT_TOOLS: ReadonlySet<string> = new Set([ASK_USER_TOOL_NAME, UPDATE_STEPS_TOOL_NAME]);

/** Exported for the test that keeps every assistant tool in an explicit group. */
export const GROUP_BY_TOOL: Record<string, AssistantToolGroup> = {
  get_current_account: 'account',
  get_storage_usage: 'account',
  list_available_models: 'account',
  search_available_models: 'account',
  list_providers: 'account',
  create_provider: 'account',
  update_provider: 'account',
  get_file_urls: 'account',
  create_upload: 'account',
  get_upload: 'account',

  list_libraries: 'libraries',
  create_library: 'libraries',
  update_library: 'libraries',
  get_library_items: 'libraries',
  get_library_item: 'libraries',
  search_library_items: 'libraries',
  create_prompt: 'libraries',
  batch_create_prompts: 'libraries',
  update_prompt: 'libraries',
  update_library_item: 'libraries',
  batch_update_library_items: 'libraries',
  add_files_to_library: 'libraries',
  delete_library_items: 'libraries',

  get_project: 'projects',
  create_project_with_workflow: 'projects',
  update_project: 'projects',
  list_project_groups: 'projects',
  create_project_group: 'projects',
  update_project_group: 'projects',
  delete_project_group: 'projects',
  list_project_notes: 'projects',
  get_project_note: 'projects',
  create_project_note: 'projects',
  update_project_note: 'projects',
  append_project_note: 'projects',
  delete_project_note: 'projects',
  list_albums: 'projects',
  get_album_items: 'projects',
  view_album_items: 'projects',
  get_album_item: 'projects',
  tag_album_items: 'projects',
  rename_album_items: 'projects',
  export_project: 'projects',
  export_project_album: 'projects',
  update_project_hdr_settings: 'projects',
  get_album_hdr_items: 'projects',
  inspect_album_images_for_hdr: 'projects',
  update_album_hdr_params: 'projects',
  generate_album_hdr_gainmaps: 'projects',
  export_album_hdr: 'projects',
  list_hdr_presets: 'projects',
  create_hdr_preset: 'projects',
  update_hdr_preset: 'projects',
  delete_hdr_preset: 'projects',

  draft_jobs: 'generation',
  start_jobs: 'generation',
  get_generation_batch: 'generation',
  get_project_job_counts: 'generation',
  get_queue_status: 'generation',
  clear_failed_jobs: 'generation',

  list_social_accounts: 'campaigns',
  list_campaigns: 'campaigns',
  create_campaign: 'campaigns',
  update_campaign: 'campaigns',
  list_posts: 'campaigns',
  get_post: 'campaigns',
  get_post_text: 'campaigns',
  create_post: 'campaigns',
  create_posts_from_files: 'campaigns',
  create_posts_from_album_items: 'campaigns',
  get_watermark_settings: 'campaigns',
  preview_watermark: 'campaigns',
  watermark_image: 'campaigns',
  update_post: 'campaigns',
  update_post_text: 'campaigns',
  add_media_to_post: 'campaigns',
  schedule_post: 'campaigns',

  list_skills: 'skills',
  create_skill: 'skills',
  update_skill: 'skills',
  delete_skill: 'skills',

  [SAVE_MEMORY_TOOL_NAME]: 'memory',
  [DELETE_MEMORY_TOOL_NAME]: 'memory',
};

/** The picker group of a tool. A tool missing from the table is placed by its name. */
export function assistantToolGroup(name: string): AssistantToolGroup {
  if (LOCKED_ASSISTANT_TOOLS.has(name)) return 'core';
  const known = GROUP_BY_TOOL[name];
  if (known) return known;
  if (/campaign|post|social/.test(name)) return 'campaigns';
  if (/job|queue|batch|generat/.test(name)) return 'generation';
  if (/album|project|export/.test(name)) return 'projects';
  if (/library|prompt/.test(name)) return 'libraries';
  if (/skill/.test(name)) return 'skills';
  return 'account';
}
