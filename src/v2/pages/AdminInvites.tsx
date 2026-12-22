import { uiLocale } from '../lib/format';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { createAdminInvite, deleteAdminInvite, getAdminInvites } from '../../api';
import { Button, DataTable, Dialog, IconButton, isAtLeast, Select, Text, TextField, useWindowSizeClass } from '../../m3';
import type { InviteCode } from '../../types';
import { formatStorageTierOption, storageTierForKey, STORAGE_TIERS } from '../../lib/storage-tiers';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { EmptyState, ErrorState, Page, PageHeader } from '../ui/Page';
import { NumberField } from '../ui/NumberField';
import { StatusPill } from '../ui/Stat';
import { useToast } from '../ui/useToast';
import { useCopy } from '../lib/useCopy';
import { useAsyncData } from '../lib/useAsyncData';
import { errorText } from '../lib/errors';

const TIERS = STORAGE_TIERS.map((tier) => ({ value: tier.key, label: formatStorageTierOption(tier) }));

export function AdminInvites() {
  const { t } = useTranslation();
  const toast = useToast();
  const list = useAsyncData(getAdminInvites, []);
  const invites = list.data ?? [];
  const loading = list.loading;
  const setInvites = (change: (current: InviteCode[]) => InviteCode[]) => list.setData((current) => change(current ?? []));
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [maxUses, setMaxUses] = useState(1);
  const [tier, setTier] = useState<InviteCode['membershipTier']>('free');
  const [createOpen, setCreateOpen] = useState(false);
  const [toDelete, setToDelete] = useState<InviteCode | null>(null);
  const inviteBase = useMemo(() => `${window.location.origin}/login`, []);
  const isCompact = !isAtLeast(useWindowSizeClass(), 'medium');

  const formatDate = (value?: number) => (value ? new Date(value).toLocaleString(uiLocale()) : t('adminUsers.never'));
  const tierLabel = (value: InviteCode['membershipTier']) => formatStorageTierOption(storageTierForKey(value));

  const resetForm = () => {
    setNote('');
    setMaxUses(1);
    setTier('free');
  };

  const create = async () => {
    setCreating(true);
    setError('');
    try {
      const invite = await createAdminInvite({ note: note.trim() || undefined, maxUses: Number.isInteger(maxUses) && maxUses > 0 ? maxUses : 1, membershipTier: tier });
      setInvites((current) => [invite, ...current]);
      resetForm();
      setCreateOpen(false);
      toast.success(t('adminInvites.toasts.created'));
    } catch (err) {
      const message = (err as Error).message || t('adminInvites.errors.create');
      setError(message);
      toast.error(message);
    } finally {
      setCreating(false);
    }
  };

  const copyText = useCopy();
  const copy = (value: string, message: string) => copyText(value, message, t('adminInvites.toasts.copyFailed'));

  return (
    <Page width="default" density="compact">
      <PageHeader
        size="large"
        title={t('adminInvites.title')}
        description={t('adminInvites.description')}
        backLink={{ to: '/admin/users', label: t('adminUsers.title') }}
        actions={
          <Button variant="filled" icon="add" loading={creating} onClick={() => setCreateOpen(true)}>
            {t('adminInvites.createInvite')}
          </Button>
        }
      />
      {list.error && <ErrorState message={errorText(list.error, t('adminInvites.errors.load'))} onRetry={() => void list.reload()} retryLabel={t('v2.common.retry')} />}
      {error && <ErrorState message={error} />}
      {list.error && invites.length === 0 ? null : !loading && invites.length === 0 ? (
        <EmptyState icon="confirmation_number" shape="clover-4" title={t('adminInvites.noInvites')} />
      ) : isCompact ? (
        loading ? (
          <div className="v2-invite-cards" aria-busy="true">
            {[1, 2, 3].map((idx) => (
              <div key={idx} className="v2-skeleton" style={{ height: 112 }} />
            ))}
          </div>
        ) : (
          <ul className="v2-invite-cards" aria-label={t('adminInvites.title')}>
            {invites.map((i) => {
              const canDelete = i.usedCount === 0;
              return (
                <li key={i.id} className="v2-invite-card">
                  <div className="v2-invite-card__top">
                    <span className="v2-invite-card__code-wrap">
                      <span className="v2-invite-card__code">{i.code}</span>
                      <IconButton icon="content_copy" label={t('adminInvites.copyCode')} size="sm" onClick={() => void copy(i.code, t('adminInvites.codeCopied'))} />
                    </span>
                    <StatusPill tone={i.usedCount >= i.maxUses ? 'neutral' : 'success'}>{`${i.usedCount} / ${i.maxUses}`}</StatusPill>
                  </div>
                  {i.note && <p className="v2-invite-card__note">{i.note}</p>}
                  <dl className="v2-invite-card__meta">
                    {[
                      { label: t('adminInvites.table.tier'), value: tierLabel(i.membershipTier) },
                      { label: t('adminInvites.table.created'), value: formatDate(i.createdAt) },
                      ...(i.usedCount > 0
                        ? [
                            { label: t('adminInvites.table.lastUsedBy'), value: i.lastUsedByEmail || '-' },
                            { label: t('adminInvites.table.lastUsedAt'), value: formatDate(i.lastUsedAt) },
                          ]
                        : []),
                    ].map((fact) => (
                      <div key={fact.label}>
                        <dt>{fact.label}</dt>
                        <dd>{fact.value}</dd>
                      </div>
                    ))}
                  </dl>
                  <div className="v2-invite-card__actions">
                    <Button variant="tonal" size="sm" icon="link" onClick={() => void copy(`${inviteBase}?inviteCode=${encodeURIComponent(i.code)}`, t('adminInvites.linkCopied'))}>
                      {t('adminInvites.copyLink')}
                    </Button>
                    <IconButton
                      icon="delete"
                      label={canDelete ? t('adminInvites.delete') : t('adminInvites.deleteDisabledUsed')}
                      tooltip
                      size="sm"
                      className="v2-button-danger"
                      disabled={!canDelete}
                      onClick={() => setToDelete(i)}
                    />
                  </div>
                </li>
              );
            })}
          </ul>
        )
      ) : (
        <DataTable<InviteCode>
          aria-label={t('adminInvites.title')}
          density="compact"
          loading={loading}
          rows={invites}
          getRowId={(i) => i.id}
          columns={[
            {
              key: 'code',
              header: t('adminInvites.table.code'),
              cell: (i) => (
                <span className="flex items-center gap-1">
                  <span className="font-mono tracking-[0.2em]">{i.code}</span>
                  <IconButton icon="content_copy" label={t('adminInvites.copyCode')} size="xs" onClick={() => void copy(i.code, t('adminInvites.codeCopied'))} />
                </span>
              ),
            },
            { key: 'tier', header: t('adminInvites.table.tier'), cell: (i) => tierLabel(i.membershipTier), hideBelow: 700 },
            { key: 'note', header: t('adminInvites.table.note'), cell: (i) => (i.note ? <span className="block max-w-[200px] truncate" title={i.note}>{i.note}</span> : <span className="text-on-surface-variant">{t('adminInvites.noNote')}</span>), hideBelow: 900 },
            { key: 'usage', header: t('adminInvites.table.usage'), width: 90, cell: (i) => <StatusPill tone={i.usedCount >= i.maxUses ? 'neutral' : 'success'}>{`${i.usedCount} / ${i.maxUses}`}</StatusPill> },
            { key: 'created', header: t('adminInvites.table.created'), cell: (i) => formatDate(i.createdAt), hideBelow: 1100 },
            { key: 'lastBy', header: t('adminInvites.table.lastUsedBy'), cell: (i) => i.lastUsedByEmail || <span className="text-on-surface-variant">{t('adminInvites.unused')}</span>, hideBelow: 1000 },
            { key: 'lastAt', header: t('adminInvites.table.lastUsedAt'), cell: (i) => formatDate(i.lastUsedAt), hideBelow: 1200 },
          ]}
          actionsHeader={t('adminInvites.table.actions')}
          actionsWidth={210}
          stickyActions
          rowActions={(i) => {
            const canDelete = i.usedCount === 0;
            return (
              <span className="flex items-center gap-1">
                <Button variant="tonal" size="xs" icon="link" onClick={() => void copy(`${inviteBase}?inviteCode=${encodeURIComponent(i.code)}`, t('adminInvites.linkCopied'))}>
                  {t('adminInvites.copyLink')}
                </Button>
                <IconButton
                  icon="delete"
                  label={canDelete ? t('adminInvites.delete') : t('adminInvites.deleteDisabledUsed')}
                  tooltip
                  size="xs"
                  className="v2-button-danger"
                  disabled={!canDelete}
                  onClick={() => setToDelete(i)}
                />
              </span>
            );
          }}
        />
      )}

      <Dialog
        open={createOpen}
        onClose={() => {
          if (creating) return;
          setCreateOpen(false);
          resetForm();
        }}
        dismissible={!creating}
        icon="confirmation_number"
        headline={t('adminInvites.createModal.title')}
        maxWidth={480}
        actions={
          <>
            <Button
              variant="text"
              disabled={creating}
              onClick={() => {
                setCreateOpen(false);
                resetForm();
              }}
            >
              {t('adminInvites.createModal.cancel')}
            </Button>
            <Button variant="filled" icon="add" loading={creating} onClick={() => void create()}>
              {t('adminInvites.createModal.submit')}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          <Text variant="body-medium" className="text-on-surface-variant">
            {t('adminInvites.createModal.description')}
          </Text>
          <Select variant="outlined" label={t('adminInvites.createModal.tier')} value={tier} onChange={(v) => setTier(v as InviteCode['membershipTier'])} options={TIERS} fullWidth />
          <NumberField label={t('adminInvites.createModal.uses')} min={1} max={1000} integer stepper value={maxUses} onValueChange={setMaxUses} fullWidth />
          <TextField
            variant="outlined"
            label={t('adminInvites.createModal.note')}
            placeholder={t('adminInvites.createModal.notePlaceholder')}
            value={note}
            onValueChange={setNote}
            maxLength={200}
            multiline
            rows={4}
            fullWidth
          />
        </div>
      </Dialog>

      <ConfirmDialog
        open={!!toDelete}
        tone="danger"
        icon="delete"
        title={t('adminInvites.deleteModal.title')}
        message={t('adminInvites.deleteModal.message', { code: toDelete?.code ?? '' })}
        confirmLabel={t('adminInvites.deleteModal.confirm')}
        onClose={() => setToDelete(null)}
        onConfirm={async () => {
          if (!toDelete) return;
          setError('');
          try {
            await deleteAdminInvite(toDelete.id);
            setInvites((current) => current.filter((i) => i.id !== toDelete.id));
            toast.success(t('adminInvites.toasts.deleted'));
          } catch (err) {
            const message = (err as Error).message || t('adminInvites.errors.delete');
            setError(message);
            toast.error(message);
          }
        }}
      />
    </Page>
  );
}

