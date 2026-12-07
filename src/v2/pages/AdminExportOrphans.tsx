import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { deleteExportOrphans, fetchExportOrphans, type OrphanArchive } from '../../api';
import { Icon, IconButton } from '../../m3';
import { formatBytes, formatDateTime } from '../lib/format';
import { useAction } from '../lib/useAction';
import { useAsyncData } from '../lib/useAsyncData';
import { useSelection } from '../lib/useSelection';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { EntityList, EntityRow } from '../ui/EntityList';
import { ListTitle } from '../ui/ListBar';
import { ListPane } from '../ui/ListPane';
import { Page, PageHeader } from '../ui/Page';
import { StatTile } from '../ui/Stat';

/** Admin: every account's export archives that no export record points to, to review and delete. */
export function AdminExportOrphans() {
  const { t } = useTranslation();
  const action = useAction();
  const [confirm, setConfirm] = useState<OrphanArchive[] | null>(null);

  // Each visit compares the bucket with the database afresh.
  const scan = useAsyncData(() => fetchExportOrphans(), []);
  const orphans = scan.data ?? [];
  const selection = useSelection(orphans, (file) => file.key);

  const totalSize = orphans.reduce((sum, file) => sum + file.size, 0);
  const accounts = new Set(orphans.map((file) => file.userId)).size;
  const confirmSize = (confirm ?? []).reduce((sum, file) => sum + file.size, 0);
  const owner = (file: OrphanArchive) => file.ownerEmail ?? `${t('v2.exportOrphans.deletedAccount')} · ${file.userId.slice(0, 8)}`;

  return (
    <Page density="compact">
      <PageHeader
        size="large"
        title={t('v2.exportOrphans.title')}
        description={t('v2.exportOrphans.description')}
        backLink={{ to: '/admin/users', label: t('adminUsers.title') }}
      />
      <div className="v2-stat-grid mb-6">
        <StatTile icon="folder_zip" label={t('v2.exportOrphans.files')} value={scan.loading ? '—' : orphans.length} tone="primary" />
        <StatTile icon="hard_drive" label={t('v2.exportOrphans.size')} value={scan.loading ? '—' : formatBytes(totalSize)} tone="tertiary" />
        <StatTile icon="group" label={t('v2.exportOrphans.accounts')} value={scan.loading ? '—' : accounts} />
      </div>

      <ListPane
        label={t('v2.exportOrphans.files')}
        lead={<ListTitle title={t('v2.exportOrphans.files')} icon="folder_zip" count={orphans.length} />}
        tools={<IconButton icon="refresh" size="sm" label={t('v2.exportOrphans.refresh')} tooltip disabled={scan.loading || scan.refreshing} onClick={() => void scan.reload()} />}
        menuItems={orphans.length > 0 ? [{ key: 'all', icon: 'delete_sweep', label: t('v2.exportOrphans.deleteAll'), danger: true, onSelect: () => setConfirm(orphans) }] : []}
        loading={scan.loading}
        refreshing={scan.refreshing}
        error={scan.error}
        onRetry={() => void scan.reload()}
        count={orphans.length}
        empty={{ icon: 'check_circle', shape: 'sunny', title: t('v2.exportOrphans.emptyTitle'), description: t('v2.exportOrphans.emptyDesc') }}
        selection={selection}
        selectionActions={[
          {
            key: 'delete',
            icon: 'delete',
            label: t('v2.exportOrphans.deleteSelected'),
            danger: true,
            onClick: () => setConfirm(orphans.filter((file) => selection.isSelected(file.key))),
          },
        ]}
      >
        <EntityList selecting={selection.selecting}>
          {orphans.map((file) => (
            <EntityRow
              key={file.key}
              lead={() => (
                <span className="v2-erow-thumb v2-erow-thumb--empty">
                  <Icon name="folder_zip" size={22} aria-hidden />
                </span>
              )}
              title={file.name}
              ariaLabel={file.name}
              detail={
                <span className="v2-task__meta">
                  <span>
                    <Icon name="person" size={14} />
                    {owner(file)}
                  </span>
                  <span>
                    <Icon name="schedule" size={14} />
                    {formatDateTime(file.lastModified)}
                  </span>
                  <span>
                    <Icon name="hard_drive" size={14} />
                    {formatBytes(file.size)}
                  </span>
                </span>
              }
              selected={selection.isSelected(file.key)}
              selecting={selection.selecting}
              onToggleSelect={(range) => selection.toggle(file.key, range)}
              selectLabel={file.name}
              actions={<IconButton icon="delete" label={t('v2.exportOrphans.confirm')} tooltip size="xs" className="v2-button-danger" onClick={() => setConfirm([file])} />}
            />
          ))}
        </EntityList>
      </ListPane>

      <ConfirmDialog
        open={confirm !== null}
        tone="danger"
        title={t('v2.exportOrphans.confirmTitle')}
        message={t('v2.exportOrphans.confirmMessage', { count: confirm?.length ?? 0, size: formatBytes(confirmSize) })}
        confirmLabel={t('v2.exportOrphans.confirm')}
        onClose={() => setConfirm(null)}
        onConfirm={async () => {
          if (!confirm?.length) return;
          await action.run(
            async () => {
              const result = await deleteExportOrphans(confirm.map((file) => file.key));
              selection.clear();
              await scan.reload(true);
              return result;
            },
            {
              key: 'delete',
              success: (result) => t('v2.exportOrphans.deleted', { count: result.deleted.length, size: formatBytes(result.bytes) }),
              error: t('v2.exportOrphans.failed'),
              rethrow: true,
            },
          );
        }}
      />
    </Page>
  );
}
