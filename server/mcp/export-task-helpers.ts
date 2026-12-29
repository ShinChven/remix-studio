import type { ExportManager, ExportTask } from '../queue/export-manager';
import type { AppUrlBuilder } from './app-urls';

export const DEFAULT_EXPORT_WAIT_SECONDS = 120;
export const MAX_EXPORT_WAIT_SECONDS = 600;
const EXPORT_POLL_INTERVAL_MS = 2000;

function formatExportSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/**
 * Archives are built by a background worker, so a tool call waits on the task
 * rather than owning the work. Returns as soon as the task settles, or when the
 * caller's wait budget runs out — whichever comes first.
 */
export async function waitForExportTask(
  exportManager: ExportManager,
  userId: string,
  taskId: string,
  waitSeconds: number,
): Promise<ExportTask | undefined> {
  const deadline = Date.now() + waitSeconds * 1000;
  let task = await exportManager.getTask(userId, taskId);

  while (task && (task.status === 'pending' || task.status === 'processing')) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(EXPORT_POLL_INTERVAL_MS, remaining)));
    task = await exportManager.getTask(userId, taskId);
  }

  return task;
}

export function describeExportTask(
  task: ExportTask,
  toolName: string,
  appUrls: AppUrlBuilder,
  taskIdParam: 'task_id' | 'taskId' = 'task_id',
) {
  const settled = task.status === 'completed' || task.status === 'failed';
  return {
    taskId: task.id,
    status: task.status,
    projectId: task.projectId ?? null,
    projectUrl: task.projectId ? appUrls.project(task.projectId) : null,
    projectName: task.projectName,
    packageName: task.packageName ?? null,
    filesArchived: task.current,
    filesTotal: task.total,
    includeUltraHdr: Boolean(task.includeUltraHdr),
    watermarked: Boolean(task.watermarked),
    ...(task.watermarkedCount !== undefined ? { watermarkedCount: task.watermarkedCount } : {}),
    ...(task.skippedWatermarkCount ? { skippedWatermarkCount: task.skippedWatermarkCount } : {}),
    ...(task.exportVersion ? { exportVersion: task.exportVersion } : {}),
    ...(task.maxDimension ? { maxDimension: task.maxDimension } : {}),
    size: task.size ?? null,
    sizeFormatted: task.size ? formatExportSize(task.size) : null,
    downloadUrl: task.downloadUrl ?? null,
    error: task.error ?? null,
    hint: task.status === 'completed'
      ? 'downloadUrl is a temporary link (valid ~24h). The archive also stays in the user\'s exports list.'
      : settled
        ? 'The export did not produce an archive. Read "error" before retrying.'
        : `Still building. Call ${toolName} again with ${taskIdParam}="${task.id}" to keep waiting — do not start a second export.`,
  };
}
