import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchDriveFiles, importProjectBundleFromDrive, type DriveEntry, type ReleaseConnection } from '../../../api';
import { Button, Dialog, Icon, Text } from '../../../m3';
import { errorText } from '../../lib/errors';
import { formatBytes, formatDateTime } from '../../lib/format';
import { useAsyncData } from '../../lib/useAsyncData';
import { EmptyState, ErrorState, LoadingState } from '../../ui/Page';
import { Row, RowList } from '../../ui/Rows';
import { useToast } from '../../ui/useToast';

export interface DriveBundleDialogProps {
  open: boolean;
  /** The drive to browse. Keep it set while the dialog closes, so its content stays put. */
  drive: ReleaseConnection | null;
  driveName: string;
  onClose: () => void;
  /** Called once the import is queued. */
  onImported: () => void | Promise<void>;
}

type Folder = Pick<DriveEntry, 'id' | 'name'>;

/** Folders by name, then archives with the newest first. */
function compareEntries(a: DriveEntry, b: DriveEntry): number {
  if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1;
  if (a.kind === 'folder') return a.name.localeCompare(b.name);
  return (b.modifiedAt ?? '').localeCompare(a.modifiedAt ?? '');
}

/** Browse a connected drive and import one of its zip archives as a project. */
export function DriveBundleDialog({ open, drive, driveName, onClose, onImported }: DriveBundleDialogProps) {
  const { t } = useTranslation();
  const toast = useToast();
  /** Folders opened so far, outermost first. */
  const [path, setPath] = useState<Folder[]>([]);
  const [importing, setImporting] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const driveId = drive?.id;
  const folderId = path.at(-1)?.id;
  const place = `${driveId ?? ''}/${folderId ?? ''}`;
  const placeRef = useRef(place);
  placeRef.current = place;

  useEffect(() => {
    if (open) setPath([]);
  }, [open, driveId]);

  const listing = useAsyncData(async () => ({ place, ...(await fetchDriveFiles(driveId!, { folderId })) }), [driveId, folderId], { enabled: open && !!driveId });
  // While a folder opens, the hook still holds the one before it.
  const current = listing.data?.place === place ? listing.data : undefined;
  const entries = useMemo(() => [...(current?.entries ?? [])].sort(compareEntries), [current]);

  const loadMore = async () => {
    if (!driveId || !current?.nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const next = await fetchDriveFiles(driveId, { folderId, cursor: current.nextCursor });
      // The answer may arrive after another folder was opened.
      if (placeRef.current === place) {
        listing.setData((shown) => (shown?.place === place ? { place, entries: [...shown.entries, ...next.entries], nextCursor: next.nextCursor } : shown));
      }
    } catch (error) {
      toast.error(errorText(error, t('projectImports.drive.listError')));
    } finally {
      setLoadingMore(false);
    }
  };

  const importFile = async (entry: DriveEntry) => {
    if (!driveId || importing) return;
    setImporting(entry.id);
    try {
      await importProjectBundleFromDrive(driveId, entry.id);
      toast.success(t('projectImports.drive.queued', { name: entry.name }));
      onClose();
      await onImported();
    } catch (error) {
      toast.error(errorText(error, t('projectImports.drive.failed')));
    } finally {
      setImporting(null);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      headline={t('projectImports.drive.dialogTitle')}
      describeContent={false}
      fullScreen="compact"
      maxWidth={640}
      actions={
        <Button variant="text" onClick={onClose}>
          {t('projectImports.drive.close')}
        </Button>
      }
    >
      <div className="flex flex-col gap-3" data-density="compact">
        <nav className="flex flex-wrap items-center gap-1" aria-label={driveName}>
          {[{ id: '', name: driveName }, ...path].map((folder, index) => (
            <span key={folder.id} className="inline-flex min-w-0 items-center gap-1">
              {index > 0 && <Icon name="chevron_right" size={16} className="m3-mirror-rtl text-on-surface-variant" aria-hidden />}
              {index === path.length ? (
                <Text as="span" variant="label-large" emphasized className="truncate" aria-current="page">
                  {folder.name}
                </Text>
              ) : (
                <Button variant="text" size="xs" onClick={() => setPath(path.slice(0, index))}>
                  {folder.name}
                </Button>
              )}
            </span>
          ))}
        </nav>
        {listing.error && !listing.loading && !listing.refreshing ? (
          <ErrorState message={errorText(listing.error, t('projectImports.drive.listError'))} onRetry={() => void listing.reload()} retryLabel={t('v2.common.retry')} />
        ) : !current ? (
          <LoadingState minHeight={200} />
        ) : (
          <>
            {entries.length === 0 ? (
              <EmptyState size="inline" icon="folder_zip" title={t('projectImports.drive.folderEmpty')} />
            ) : (
              <RowList>
                {entries.map((entry) =>
                  entry.kind === 'folder' ? (
                    <Row
                      key={entry.id}
                      lead={<Icon name="folder" />}
                      title={entry.name}
                      actions={<Icon name="chevron_right" className="m3-mirror-rtl text-on-surface-variant" aria-hidden />}
                      onClick={() => setPath([...path, { id: entry.id, name: entry.name }])}
                    />
                  ) : (
                    <Row
                      key={entry.id}
                      lead={<Icon name="folder_zip" />}
                      title={<span title={entry.name}>{entry.name}</span>}
                      meta={
                        <>
                          {entry.size ? <span>{formatBytes(entry.size)}</span> : null}
                          {entry.modifiedAt && <span>{formatDateTime(entry.modifiedAt)}</span>}
                        </>
                      }
                      actions={
                        <Button
                          variant="tonal"
                          size="xs"
                          aria-label={t('projectImports.drive.importAria', { name: entry.name })}
                          loading={importing === entry.id}
                          disabled={importing !== null && importing !== entry.id}
                          onClick={() => void importFile(entry)}
                        >
                          {t('projectImports.drive.importOne')}
                        </Button>
                      }
                    />
                  ),
                )}
              </RowList>
            )}
            {current.nextCursor && (
              <Button variant="text" size="xs" className="self-center" loading={loadingMore} onClick={() => void loadMore()}>
                {t('projectImports.drive.loadMore')}
              </Button>
            )}
          </>
        )}
        {drive?.platform === 'google-drive' && (
          <Text variant="body-small" className="text-on-surface-variant">
            {t('projectImports.drive.googleHint')}
          </Text>
        )}
      </div>
    </Dialog>
  );
}
