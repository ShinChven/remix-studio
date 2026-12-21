import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { deleteExportOrphans, fetchExportOrphans, getUsers, type OrphanArchive, type OrphanKind } from '../../api';
import { Icon, IconButton, isAtLeast, TextField, useWindowSizeClass } from '../../m3';
import { formatBytes, formatDateTime } from '../lib/format';
import { useAction } from '../lib/useAction';
import { useAsyncData } from '../lib/useAsyncData';
import { useSelection } from '../lib/useSelection';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { EntityList, EntityRow } from '../ui/EntityList';
import { ListTitle } from '../ui/ListBar';
import { ListPane } from '../ui/ListPane';
import { Page, PageHeader } from '../ui/Page';
import { StatTile, StatusPill } from '../ui/Stat';
import { SuggestionList } from '../ui/SuggestionList';

const KIND_ICONS: Record<OrphanKind, string> = {
  export: 'folder_zip',
  exportUpload: 'cloud_off',
  import: 'unarchive',
  importUpload: 'cloud_off',
  gumroadCover: 'image',
};

/** Pause after the last keystroke before searching accounts. */
const ACCOUNT_SEARCH_DELAY_MS = 300;
/** Accounts offered per search; narrow the query to find others. */
const ACCOUNT_SEARCH_LIMIT = 8;

interface Account {
  id: string;
  email: string;
}

/**
 * Picks one account to filter by: the same field as a list search, with the
 * matches in a menu under it. Accounts load only from what is typed — nothing
 * is fetched while the box is empty — so it scales to any number of them. The
 * chosen account stays in the field; its clear button returns to all accounts.
 */
function AccountFilter({ value, onChange }: { value: Account | null; onChange: (account: Account | null) => void }) {
  const { t } = useTranslation();
  const [text, setText] = useState(value?.email ?? '');
  const [focused, setFocused] = useState(false);
  const [matches, setMatches] = useState<Account[]>([]);
  const [loading, setLoading] = useState(false);
  const [active, setActive] = useState(0);
  const wrapRef = useRef<HTMLSpanElement>(null);
  const seq = useRef(0);

  useEffect(() => setText(value?.email ?? ''), [value]);

  // Search only what was typed, never the account already shown.
  const query = text.trim() === (value?.email ?? '') ? '' : text.trim();
  useEffect(() => {
    const id = ++seq.current;
    setActive(0);
    if (!query) {
      setMatches([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    const timer = window.setTimeout(() => {
      getUsers({ q: query, pageSize: ACCOUNT_SEARCH_LIMIT, sortBy: 'email', sortOrder: 'asc' })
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
    return () => window.clearTimeout(timer);
  }, [query]);

  const open = focused && !!query;
  const pick = (account: Account | undefined) => {
    if (!account) return;
    onChange(account);
    setText(account.email);
    setMatches([]);
  };

  return (
    <span ref={wrapRef} className="v2-orphan-account-filter">
      <TextField
        variant="outlined"
        type="search"
        leadingIcon={value ? 'person' : 'search'}
        value={text}
        onValueChange={setText}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          // Typing that picked nothing goes away; the field shows what is applied.
          setText(value?.email ?? '');
        }}
        onKeyDown={(event) => {
          if (!open) return;
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const step = event.key === 'ArrowDown' ? 1 : -1;
            setActive((index) => (matches.length ? (index + step + matches.length) % matches.length : 0));
          } else if (event.key === 'Enter') {
            event.preventDefault();
            pick(matches[active]);
          } else if (event.key === 'Escape') {
            setText(value?.email ?? '');
          }
        }}
        onClear={
          text || value
            ? () => {
                setText('');
                if (value) onChange(null);
              }
            : undefined
        }
        placeholder={t('v2.exportOrphans.accountFilter')}
        aria-label={t('v2.exportOrphans.accountFilter')}
        title={t('v2.exportOrphans.accountFilter')}
        autoComplete="off"
        className="v2-search-field v2-search-field--pill v2-list-search"
      />
      <SuggestionList
        open={open}
        anchor={wrapRef.current}
        placement="bottom-end"
        options={matches.map((account) => ({ key: account.id, label: account.email, icon: 'person' }))}
        activeIndex={active}
        onActiveIndexChange={setActive}
        onSelect={(index) => pick(matches[index])}
        loading={loading}
        emptyText={t('v2.exportOrphans.noAccounts')}
        aria-label={t('v2.exportOrphans.accountFilter')}
      />
    </span>
  );
}

/** Admin: every account's export archives that no export record points to, to review and delete. */
export function AdminExportOrphans() {
  const { t } = useTranslation();
  const action = useAction();
  const [confirm, setConfirm] = useState<OrphanArchive[] | null>(null);
  const [account, setAccount] = useState<Account | null>(null);
  const isCompact = !isAtLeast(useWindowSizeClass(), 'medium');

  // Each visit, and each change of account, compares the bucket with the database afresh.
  const scan = useAsyncData(() => fetchExportOrphans(account?.id), [account?.id]);
  const orphans = scan.data ?? [];
  const selection = useSelection(orphans, (file) => file.id, [account?.id]);

  const totalSize = orphans.reduce((sum, file) => sum + file.size, 0);
  const accounts = new Set(orphans.map((file) => file.userId)).size;
  const confirmSize = (confirm ?? []).reduce((sum, file) => sum + file.size, 0);
  const owner = (file: OrphanArchive) => file.ownerEmail ?? `${t('v2.exportOrphans.deletedAccount')} · ${file.userId.slice(0, 8)}`;

  return (
    <Page density="compact">
      <PageHeader
        size="large"
        title={t('v2.exportOrphans.title')}
        description={
          isCompact ? (
            <details className="v2-orphan-details">
              <summary>
                <span>{t('v2.exportOrphans.descriptionShort')}</span>
                <Icon name="expand_more" size={16} aria-hidden />
              </summary>
              <p>{t('v2.exportOrphans.description')}</p>
            </details>
          ) : (
            t('v2.exportOrphans.description')
          )
        }
        backLink={{ to: '/admin/users', label: t('adminUsers.title') }}
      />
      <div className="v2-stat-grid v2-orphan-stats mb-4 md:mb-6">
        <StatTile icon="folder_zip" label={t('v2.exportOrphans.files')} value={scan.loading ? '—' : orphans.length} tone="primary" />
        <StatTile icon="hard_drive" label={t('v2.exportOrphans.size')} value={scan.loading ? '—' : formatBytes(totalSize)} tone="tertiary" />
        <StatTile icon="group" label={t('v2.exportOrphans.accounts')} value={scan.loading ? '—' : accounts} />
      </div>

      <ListPane
        className="v2-orphan-list"
        label={t('v2.exportOrphans.files')}
        lead={isCompact ? undefined : <ListTitle title={t('v2.exportOrphans.files')} icon="folder_zip" count={orphans.length} />}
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
            onClick: () => setConfirm(orphans.filter((file) => selection.isSelected(file.id))),
          },
        ]}
      >
        <EntityList selecting={selection.selecting}>
          {orphans.map((file) => (
            <EntityRow
              key={file.id}
              className="v2-orphan-row"
              lead={() => (
                <span className="v2-erow-thumb v2-erow-thumb--empty">
                  <Icon name="folder_zip" size={22} aria-hidden />
                </span>
              )}
              title={file.name}
              badges={
                <StatusPill tone={file.uploadId ? 'warning' : 'neutral'} icon={KIND_ICONS[file.kind]}>
                  {t(`v2.exportOrphans.kinds.${file.kind}`)}
                </StatusPill>
              }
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
              selected={selection.isSelected(file.id)}
              selecting={selection.selecting}
              onToggleSelect={(range) => selection.toggle(file.id, range)}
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
              const result = await deleteExportOrphans(confirm.map((file) => file.id));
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
