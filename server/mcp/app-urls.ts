/**
 * Builders for browser-facing Remix Studio links returned by tools.
 *
 * Tools hand back these absolute URLs alongside the raw ids so an MCP client
 * (or the in-app assistant) can show the user a clickable link to the library,
 * project, campaign, or post it just read or wrote.
 *
 * The public origin comes from `APP_URL` when configured — it is the documented
 * browser-visible origin — otherwise from the incoming request (MCP transport)
 * and finally from the local dev default.
 */

const DEFAULT_APP_URL = 'http://localhost:3000';

export function resolveAppBaseUrl(requestOrigin?: string | null): string {
  const raw = process.env.APP_URL?.trim() || requestOrigin?.trim() || DEFAULT_APP_URL;
  return raw.replace(/\/+$/, '');
}

export interface AppUrlBuilder {
  /** Normalized public origin, without a trailing slash. */
  base: string;
  library(libraryId: string): string;
  project(projectId: string): string;
  projectNotes(projectId: string): string;
  projectAssets(projectId: string): string;
  projectsByGroup(groupId: string): string;
  provider(providerId: string): string;
  /**
   * The queue monitor page, which shows the same numbers as get_queue_status.
   * Pass "providers" for the tab that groups them by provider queue.
   */
  queue(view?: 'projects' | 'providers'): string;
  /** Assistant Settings, on the tab that manages composer skills. */
  assistantSkills(): string;
  campaign(campaignId: string): string;
  campaignPost(campaignId: string, postId: string): string;
  /** Where a create_upload client PUTs the file; the token is single-use. */
  stagedUpload(uploadId: string, token: string): string;
  /** Where an agent downloads a watermarked single image; the token is short-lived. */
  watermarkedDownload(token: string): string;
}

export function createAppUrlBuilder(requestOrigin?: string | null): AppUrlBuilder {
  const base = resolveAppBaseUrl(requestOrigin);
  const seg = (value: string) => encodeURIComponent(value);
  return {
    base,
    library: (libraryId) => `${base}/library/${seg(libraryId)}`,
    project: (projectId) => `${base}/project/${seg(projectId)}`,
    projectNotes: (projectId) => `${base}/project/${seg(projectId)}/notes`,
    projectAssets: (projectId) => `${base}/project/${seg(projectId)}/assets`,
    projectsByGroup: (groupId) => `${base}/projects?group=${seg(groupId)}&status=all`,
    provider: (providerId) => `${base}/provider/${seg(providerId)}`,
    queue: (view) => `${base}/projects/queues${view === 'providers' ? '?view=providers' : ''}`,
    assistantSkills: () => `${base}/assistant/settings?tab=skills`,
    campaign: (campaignId) => `${base}/campaigns/${seg(campaignId)}`,
    campaignPost: (campaignId, postId) => `${base}/campaigns/${seg(campaignId)}/posts/${seg(postId)}`,
    stagedUpload: (uploadId, token) => `${base}/api/staged-uploads/${seg(uploadId)}?token=${seg(token)}`,
    watermarkedDownload: (token) => `${base}/api/watermarked-download?token=${seg(token)}`,
  };
}
