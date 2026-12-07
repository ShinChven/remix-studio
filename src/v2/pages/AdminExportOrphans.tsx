import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { deleteExportOrphans, fetchExportOrphans, getUsers, type OrphanArchive } from '../../api';
import { Icon, IconButton, InputChip, Search, type SearchSuggestion } from '../../m3';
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

/** Pause after the last keystroke before searching accounts. */
const ACCOUNT_SEARCH_DELAY_MS = 300;
/** Accounts offered per search; narrow the query to find others. */
const ACCOUNT_SEARCH_LIMIT = 8;

interface Account {
  id: string;
  email: string;
}

/**
 * Picks one account to filter by. Accounts load only from what is typed —
 * nothing is fetched while the box is empty — so it scales to any number of them.
 */
function AccountFilter({ value, onChange }: { value: Account | null; onChange: (account: Account | null) => void }) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState<Account[] | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);

  useEffect(() => {
    const q = query.trim();
    const id = ++seq.current;
    if (!q) {
      setMatches(undefined);
      setLoading(false);
      return;
    }
    setLoading(true);
    const timer = setTimeout(() => {
      getUsers({ q, pageSize: ACCOUNT_SEARCH_LIMIT, sortBy: 'email', sortOrder: 'asc' })
        .then((result) => {
          if (id === seq.current) setMatches(result.items.map((user) => ({ id: user.id, email: user.email })));
        })
        .catch(() => {
          if (id === seq.current) setMatches([]);
        })
        .finally(() => {
          if (id === seq.current) setLoading(false);
        });
    }, ACCOUNT_SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [query]);

  if (value) {
    return <InputChip icon="person" label={value.email} onRemove={() => onChange(null)} removeLabel={t('v2.exportOrphans.allAccounts')} />;
  }

  const suggestions: SearchSuggestion[] | undefined = matches?.map((account) => ({ value: account.email, label: account.email, icon: 'person' }));
  return (
    <Search
      className="v2-orphan-account-filter"
      value={query}
      onChange={setQuery}
      suggestions={query.trim() ? suggestions ?? [] : undefined}
      loading={loading}
      emptyText={loading ? undefined : t('v2.exportOrphans.noAccounts')}
      placeholder={t('v2.exportOrphans.accountFilter')}
      onSuggestionSelect={(suggestion) => {
        const account = matches?.find((m) => m.email === suggestion.value);
        if (!account) return;
        onChange(account);
        setQuery('');
      }}
    />
  );
}

/** Admin: every account's export archives that no export record points to, to review and delete. */
export function AdminExportOrphans() {
  const { t } = useTranslation();
  const action = useAction();
  const [confirm, setConfirm] = useState<OrphanArchive[] | null>(null);
  const [account, setAccount] = useState<Account | null>(null);

  // Each visit, and each change of account, compares the bucket with the database afresh.
  const scan = useAsyncData(() => fetchExportOrphans(account?.id), [account?.id]);
  const orphans = scan.data ?? [];
  const selection = useSelection(orphans, (file) => file.key, [account?.id]);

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
        tools={
          <>
            <AccountFilter value={account} onChange={setAccount} />
            <IconButton icon="refresh" size="sm" label={t('v2.exportOrphans.refresh')} tooltip disabled={scan.loading || scan.refreshing} onClick={() => void scan.reload()} />
          </>
        }
        menuItems={orphans.length > 0 ? [{ key: 'all', icon: 'delete_sweep', label: t('v2.exportOrphans.deleteAll'), danger: true, onSelect: () => setConfirm(orphans) }] : []}
        loading={scan.loading}
        refreshing={scan.refreshing}
        error={scan.error}
        onRetry={() => void scan.reload()}
        count={orphans.length}
        filtered={!!account}
        onClearFilters={() => setAccount(null)}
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
