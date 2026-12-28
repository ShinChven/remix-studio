import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchReleaseConnections, type ReleaseConnection } from '../../../api';
import { Button, Icon, Text } from '../../../m3';
import { errorText } from '../../lib/errors';
import { useAsyncData } from '../../lib/useAsyncData';
import { ErrorState, Section } from '../../ui/Page';
import { Row, RowList } from '../../ui/Rows';
import { driveIcon } from '../exports/releaseMeta';
import { DriveBundleDialog } from './DriveBundleDialog';

/** The connected drives, each opening a picker for the bundle to import. Hidden when the server offers no drives. */
export function DriveImportSection({ onImported }: { onImported: () => void | Promise<void> }) {
  const { t } = useTranslation();
  const data = useAsyncData(fetchReleaseConnections, []);
  const [picking, setPicking] = useState<ReleaseConnection | null>(null);
  const [open, setOpen] = useState(false);

  const providers = (data.data?.providers ?? []).filter((provider) => provider.kind === 'drive');
  const drives = (data.data?.connections ?? []).filter((connection) => connection.kind === 'drive');
  const label = (drive: ReleaseConnection) => providers.find((provider) => provider.id === drive.platform)?.label ?? drive.platform;
  const name = (drive: ReleaseConnection) => drive.displayName || drive.email || label(drive);

  if (data.loading || (data.data && drives.length === 0 && !providers.some((provider) => provider.configured))) return null;

  return (
    <>
      <Section variant="card" icon="cloud_download" title={t('projectImports.drive.title')} description={t('projectImports.drive.description')}>
        {data.error && !data.data ? (
          <ErrorState message={errorText(data.error, t('projectImports.drive.loadError'))} onRetry={() => void data.reload()} retryLabel={t('v2.common.retry')} />
        ) : drives.length === 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Text variant="body-medium" className="text-on-surface-variant">
              {t('projectImports.drive.empty')}
            </Text>
            <Button variant="tonal" size="xs" icon="add" href="/exports/releases">
              {t('projectImports.drive.connect')}
            </Button>
          </div>
        ) : (
          <RowList>
            {drives.map((drive) => (
              <Row
                key={drive.id}
                lead={<Icon name={driveIcon(drive.platform)} />}
                title={name(drive)}
                meta={
                  <>
                    <span>{label(drive)}</span>
                    {drive.email && drive.email !== name(drive) && <span>{drive.email}</span>}
                  </>
                }
                actions={
                  drive.status === 'active' ? (
                    <Button
                      variant="tonal"
                      size="xs"
                      icon="folder_open"
                      onClick={() => {
                        setPicking(drive);
                        setOpen(true);
                      }}
                    >
                      {t('projectImports.drive.browse')}
                    </Button>
                  ) : (
                    <Button variant="text" size="xs" icon="warning" href="/exports/releases">
                      {t('projectImports.drive.reconnect')}
                    </Button>
                  )
                }
              />
            ))}
          </RowList>
        )}
      </Section>
      <DriveBundleDialog
        open={open}
        drive={picking}
        driveName={picking ? name(picking) : ''}
        onClose={() => {
          setOpen(false);
          // Browsing may have found the drive's authorization expired.
          void data.reload(true);
        }}
        onImported={onImported}
      />
    </>
  );
}
