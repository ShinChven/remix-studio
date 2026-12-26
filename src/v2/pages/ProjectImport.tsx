import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { deleteProjectImport, fetchProjectImports, uploadProjectBundle } from '../../api';
import { Icon, IconButton, LinearProgress, Text } from '../../m3';
import type { ProjectImportTask } from '../../types';
import { formatBytes, formatDateTime } from '../lib/format';
import { DriveImportSection } from '../components/projects/DriveImportSection';
import { driveIcon } from '../components/exports/releaseMeta';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { DropZone } from '../ui/DropZone';
import { Page, PageHeader } from '../ui/Page';
import { StatusPill } from '../ui/Stat';
import { useToast } from '../ui/useToast';
import { errorText } from '../lib/errors';
import { usePolling } from '../lib/usePolling';

const IMPORTS_PAGE_SIZE = 5;
const POLL_INTERVAL_MS = 3000;

const formatSize = (bytes?: number) => (!bytes || bytes <= 0 ? null : formatBytes(bytes));

/** A bundle still on its way from a drive, before the server starts unpacking it. */
const isDownloading = (task: ProjectImportTask) => task.status === 'processing' && !!task.driveFileId && (task.bytesDownloaded ?? 0) < (task.size ?? 1);

/** Upload a project bundle, or pick one from a connected drive, and watch it unpack. */
export function ProjectImport() {
  const { t } = useTranslation();
  const toast = useToast();
  const [imports, setImports] = useState<ProjectImportTask[]>([]);
  const [uploadPercent, setUploadPercent] = useState<number | null>(null);
  const [toDelete, setToDelete] = useState<string | null>(null);
  // Finished imports already announced; the first load only seeds this, so old ones stay quiet.
  const announced = useRef<Set<string>>(new Set());
  const seeded = useRef(false);
  const hasActive = imports.some((task) => task.status === 'pending' || task.status === 'processing');
  const uploading = uploadPercent !== null;

  const load = useCallback(async () => {
    try {
      const { items } = await fetchProjectImports(1, IMPORTS_PAGE_SIZE);
      setImports(items);
      const seeding = !seeded.current;
      seeded.current = true;
      for (const task of items) {
        if ((task.status !== 'completed' && task.status !== 'failed') || announced.current.has(task.id)) continue;
        announced.current.add(task.id);
        if (seeding) continue;
        if (task.status === 'completed') toast.success(t('projectImports.toast.completed', { name: task.projectName || '' }));
        else toast.error(task.error || t('projectImports.toast.failed'));
      }
    } catch (err) {
      console.error('Failed to load project imports:', err);
    }
  }, [toast, t]);

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  usePolling(load, hasActive ? POLL_INTERVAL_MS : false);

  const upload = async (file: File) => {
    if (uploading) return;
    if (!file.name.toLowerCase().endsWith('.zip')) {
      toast.error(t('projectImports.errors.notZip'));
      return;
    }
    setUploadPercent(0);
    try {
      await uploadProjectBundle(file, { onProgress: setUploadPercent });
      toast.success(t('projectImports.toast.queued'));
      await load();
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') toast.error(errorText(err, t('projectImports.errors.uploadFailed')));
    } finally {
      setUploadPercent(null);
    }
  };

  return (
    <Page width="default">
      <PageHeader title={t('projectImports.title')} description={t('projectImports.description')} backLink={{ to: '/projects', label: t('projectImports.backToProjects') }} />
      <div className="flex flex-col gap-3" data-density="compact">
        <DropZone
          icon="folder_zip"
          title={t('projectImports.dropzone.title')}
          hint={t('projectImports.dropzone.hint')}
          accept=".zip,application/zip"
          buttonLabel={uploading ? t('projectImports.uploading', { percent: uploadPercent ?? 0 }) : t('projectImports.selectFile')}
          busy={uploading}
          progress={uploadPercent}
          onFiles={(files) => void upload(files[0])}
        />
        <DriveImportSection onImported={load} />
        {imports.map((task) => {
          const downloading = isDownloading(task);
          const [done, total] = downloading ? [task.bytesDownloaded ?? 0, task.size ?? 0] : [task.current, task.total];
          const percent = total > 0 ? Math.round((done / total) * 100) : 0;
          const running = task.status === 'pending' || task.status === 'processing';
          return (
            <div key={task.id} className="v2-task" data-failed={task.status === 'failed' ? '' : undefined}>
              <div className="v2-task__body">
                <div className="flex flex-wrap items-center gap-2">
                  {task.projectId ? (
                    <Link to={`/project/${task.projectId}`} className="v2-link inline-flex items-center gap-1">
                      <Text as="span" variant="title-small" emphasized>
                        {task.projectName || t('projectImports.untitled')}
                      </Text>
                      <Icon name="arrow_forward" size={16} className="m3-mirror-rtl" />
                    </Link>
                  ) : (
                    <Text as="span" variant="title-small" emphasized>
                      {task.projectName || t('projectImports.untitled')}
                    </Text>
                  )}
                  <Text as="span" variant="body-small" className="truncate text-on-surface-variant">
                    {task.fileName || 'bundle.zip'}
                  </Text>
                </div>
                <div className="v2-task__meta">
                  <span>
                    <Icon name="schedule" size={14} />
                    {formatDateTime(task.createdAt)}
                  </span>
                  {formatSize(task.size) && (
                    <span>
                      {task.driveProvider && <Icon name={driveIcon(task.driveProvider)} size={14} />}
                      {formatSize(task.size)}
                    </span>
                  )}
                  {running && (
                    <span className="v2-task__progress">
                      <LinearProgress value={task.status === 'pending' ? 0 : percent} aria-label={task.fileName || 'bundle.zip'} />
                      {task.status === 'pending' ? t('projectImports.status.queued') : downloading ? `${percent}%` : `${task.current}/${task.total}`}
                    </span>
                  )}
                  {task.status === 'failed' && task.error && <span className="text-error">{task.error}</span>}
                </div>
              </div>
              <div className="v2-task__actions">
                {task.status === 'completed' && <StatusPill tone="success" icon="check_circle">{t('projectImports.status.imported')}</StatusPill>}
                {task.status === 'processing' && (
                  <StatusPill tone="tertiary" icon="progress_activity">
                    {downloading ? t('projectImports.status.downloading') : t('projectImports.status.unpacking')}
                  </StatusPill>
                )}
                {task.status === 'pending' && <StatusPill icon="hourglass_top">{t('projectImports.status.queued')}</StatusPill>}
                {task.status === 'failed' && <StatusPill tone="error" icon="cancel">{t('projectImports.status.failed')}</StatusPill>}
                <IconButton icon="delete" label={t('projectImports.deleteRecord')} tooltip size="xs" className="v2-button-danger" disabled={task.status === 'processing'} onClick={() => setToDelete(task.id)} />
              </div>
            </div>
          );
        })}
      </div>
      <ConfirmDialog
        open={toDelete !== null}
        tone="danger"
        title={t('projectImports.confirmDelete.title')}
        message={imports.find((task) => task.id === toDelete)?.driveFileId ? t('projectImports.confirmDelete.driveMessage') : t('projectImports.confirmDelete.message')}
        confirmLabel={t('projectImports.confirmDelete.confirm')}
        onClose={() => setToDelete(null)}
        onConfirm={async () => {
          if (!toDelete) return;
          try {
            await deleteProjectImport(toDelete);
            setImports((prev) => prev.filter((task) => task.id !== toDelete));
          } catch (err) {
            toast.error(errorText(err, t('projectImports.errors.deleteFailed')));
          }
        }}
      />
    </Page>
  );
}
