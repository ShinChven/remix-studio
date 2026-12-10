import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { previewRawPurge, purgeRawImages, type RawPurgePreview, type RawPurgeResult, type RawPurgeScope, type RawPurgeSkipReason } from '../../../api';
import { Button, Dialog, Icon, LoadingIndicator, Text } from '../../../m3';
import { formatBytes, uiLocale } from '../../lib/format';

const SKIP_REASONS: RawPurgeSkipReason[] = ['already_purged', 'in_use', 'name_taken', 'transparent', 'not_image'];

export interface PurgeRawDialogProps {
  open: boolean;
  projectId: string;
  /** The items in question: a selection, or everything the filters match. */
  scope: RawPurgeScope;
  onClose: () => void;
  /** Called once the purge ran; the dialog closes itself. */
  onPurged: (result: RawPurgeResult) => void;
}

/**
 * Confirms deleting the originals of image results, keeping their optimized
 * copies: what goes, what it frees, what stays and why, and when the project
 * was last packed.
 */
export function PurgeRawDialog({ open, projectId, scope, onClose, onPurged }: PurgeRawDialogProps) {
  const { t } = useTranslation();
  const [preview, setPreview] = useState<RawPurgePreview | null>(null);
  const [loadError, setLoadError] = useState('');
  const [working, setWorking] = useState(false);
  const [runError, setRunError] = useState('');
  const scopeKey = JSON.stringify(scope);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setPreview(null);
    setLoadError('');
    setRunError('');
    previewRawPurge(projectId, JSON.parse(scopeKey) as RawPurgeScope)
      .then((next) => {
        if (!cancelled) setPreview(next);
      })
      .catch((error) => {
        if (!cancelled) setLoadError((error as Error)?.message || t('projectViewer.purgeRaw.loadFailed'));
      });
    return () => {
      cancelled = true;
    };
  }, [open, projectId, scopeKey, t]);

  const canPurge = Boolean(preview && preview.eligible > 0 && !preview.exportInProgress && !working);

  const purge = async () => {
    if (!canPurge) return;
    setWorking(true);
    setRunError('');
    try {
      const result = await purgeRawImages(projectId, scope);
      onPurged(result);
      onClose();
    } catch (error) {
      setRunError((error as Error)?.message || t('projectViewer.purgeRaw.failed'));
    } finally {
      setWorking(false);
    }
  };

  const skippedRows = preview ? SKIP_REASONS.filter((reason) => (preview.skipped[reason] ?? 0) > 0) : [];
  const bundleDate = preview?.latestBundle ? new Date(preview.latestBundle.createdAt).toLocaleString(uiLocale()) : '';

  return (
    <Dialog
      open={open}
      onClose={() => !working && onClose()}
      dismissible={!working}
      role="alertdialog"
      icon="photo_size_select_large"
      headline={t('projectViewer.purgeRaw.title')}
      maxWidth={520}
      actions={
        <>
          <Button variant="text" onClick={onClose} disabled={working}>
            {t('projectViewer.common.cancel')}
          </Button>
          <Button variant="filled" className="v2-button-danger" loading={working} disabled={!canPurge} onClick={() => void purge()}>
            {t('projectViewer.purgeRaw.confirm')}
          </Button>
        </>
      }
    >
      {!preview && !loadError ? (
        <div className="flex items-center gap-3 text-on-surface-variant">
          <LoadingIndicator size={32} />
          <Text variant="body-medium">{t('projectViewer.purgeRaw.checking')}</Text>
        </div>
      ) : loadError ? (
        <Text variant="body-medium" className="text-error">
          {loadError}
        </Text>
      ) : preview ? (
        <div className="flex flex-col gap-4">
          {preview.exportInProgress && (
            <div className="v2-notice" data-tone="error">
              <Icon name="hourglass_top" />
              <Text variant="body-medium">{t('projectViewer.purgeRaw.exportRunning')}</Text>
            </div>
          )}
          {preview.eligible > 0 ? (
            <Text variant="body-medium">
              {t('projectViewer.purgeRaw.summary', { count: preview.eligible, size: formatBytes(preview.savedBytes) })}
            </Text>
          ) : (
            <Text variant="body-medium" className="text-on-surface-variant">
              {t('projectViewer.purgeRaw.nothing')}
            </Text>
          )}
          {preview.eligible > 0 && (
            <div className="v2-notice" data-tone={preview.latestBundle?.savedToDrive ? 'info' : 'warning'}>
              <Icon name={preview.latestBundle?.savedToDrive ? 'cloud_done' : 'cloud_off'} />
              <Text variant="body-medium">
                {!preview.latestBundle
                  ? t('projectViewer.purgeRaw.noBundle')
                  : preview.latestBundle.savedToDrive
                    ? t('projectViewer.purgeRaw.bundleOnDrive', { date: bundleDate })
                    : t('projectViewer.purgeRaw.bundleNotOnDrive', { date: bundleDate })}
              </Text>
            </div>
          )}
          {skippedRows.length > 0 && (
            <div className="flex flex-col gap-1">
              <Text variant="label-medium" className="text-on-surface-variant">
                {t('projectViewer.purgeRaw.keptTitle')}
              </Text>
              {skippedRows.map((reason) => (
                <Text key={reason} variant="body-small" className="text-on-surface-variant">
                  {t(`projectViewer.purgeRaw.skip.${reason}`, { count: preview.skipped[reason] })}
                </Text>
              ))}
            </div>
          )}
          {preview.eligible > 0 && (
            <Text variant="body-small" className="text-on-surface-variant">
              {t('projectViewer.purgeRaw.irreversible')}
            </Text>
          )}
          {runError && (
            <Text variant="body-medium" className="text-error">
              {runError}
            </Text>
          )}
        </div>
      ) : null}
    </Dialog>
  );
}
