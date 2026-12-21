import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ACCESS_SCOPES, createPersonalAccessToken, fetchPersonalAccessTokens, revokePersonalAccessToken, type AccessScope, type PersonalAccessTokenSummary } from '../../../api';
import { Button, Checkbox, Icon, IconButton, Select, Text, TextField } from '../../../m3';
import { ConfirmDialog } from '../../ui/ConfirmDialog';
import { EmptyState, Section } from '../../ui/Page';
import { Row, RowList } from '../../ui/Rows';
import { useToast } from '../../ui/useToast';
import { useCopy } from '../../lib/useCopy';
import { SCOPE_KEYS, ScopeChips, useConnectionDates } from './shared';

/** Personal access tokens: create one with chosen scopes, see when each was used, revoke. */
export function AccessTokens() {
  const { t } = useTranslation();
  const toast = useToast();
  const copyToClipboard = useCopy();
  const { formatDate, formatRelative } = useConnectionDates();

  const expiryOptions = useMemo(() => [
    { label: t('mcpConnections.expiryOptions.noExpiration'), value: 0 },
    { label: t('mcpConnections.expiryOptions.7days'), value: 7 },
    { label: t('mcpConnections.expiryOptions.30days'), value: 30 },
    { label: t('mcpConnections.expiryOptions.90days'), value: 90 },
    { label: t('mcpConnections.expiryOptions.1year'), value: 365 },
  ], [t]);

  const [tokens, setTokens] = useState<PersonalAccessTokenSummary[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [name, setName] = useState('');
  const [expiry, setExpiry] = useState(0);
  const [scopes, setScopes] = useState<Set<AccessScope>>(() => new Set<AccessScope>(['mcp:tools']));
  const [isCreating, setIsCreating] = useState(false);
  const [newToken, setNewToken] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [revokeTarget, setRevokeTarget] = useState<{ id: string; name: string } | null>(null);
  const [isRevoking, setIsRevoking] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    try {
      setIsLoading(true);
      setError(null);
      setTokens(await fetchPersonalAccessTokens());
    } catch {
      setError(t('mcpConnections.errorLoad'));
    } finally {
      setIsLoading(false);
    }
  }, [t]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => { if (showCreate) nameRef.current?.focus(); }, [showCreate]);

  const resetForm = () => {
    setName('');
    setExpiry(0);
    setScopes(new Set<AccessScope>(['mcp:tools']));
  };

  const toggleScope = (scope: AccessScope, on: boolean) => {
    setScopes((current) => {
      const next = new Set(current);
      if (on) next.add(scope);
      else next.delete(scope);
      return next;
    });
  };

  const canCreate = name.trim().length > 0 && scopes.size > 0;

  const handleCreate = async () => {
    if (!canCreate) return;
    setIsCreating(true);
    try {
      const result = await createPersonalAccessToken(name.trim(), expiry || undefined, ACCESS_SCOPES.filter((scope) => scopes.has(scope)));
      setNewToken(result.token);
      resetForm();
      await load();
    } catch {
      toast.error(t('mcpConnections.toasts.createFailed'));
    } finally {
      setIsCreating(false);
    }
  };

  const handleCopy = () => {
    if (!newToken) return;
    void copyToClipboard(newToken, t('mcpConnections.toasts.tokenCopied')).then((done) => {
      if (!done) return;
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };

  const closeNewToken = () => {
    setNewToken(null);
    setShowCreate(false);
    setCopied(false);
  };

  const handleRevoke = async () => {
    if (!revokeTarget) return;
    setIsRevoking(true);
    try {
      await revokePersonalAccessToken(revokeTarget.id);
      await load();
      toast.success(t('mcpConnections.toasts.tokenRevoked'));
      setRevokeTarget(null);
    } catch {
      toast.error(t('mcpConnections.toasts.revokeFailed'));
    } finally {
      setIsRevoking(false);
    }
  };

  const metaChip = (text: string, tone?: 'error') => (
    <span className="v2-info-chip" data-tone={tone}>
      {text}
    </span>
  );

  return (
    <div className="flex flex-col gap-4">
      {error && (
        <div className="v2-notice" data-tone="error">
          <Icon name="error" />
          <Text variant="body-medium">{error}</Text>
        </div>
      )}
      <Section
        variant="card"
        icon="key"
        title={t('mcpConnections.tokens.title')}
        description={t('v2.connectedApps.tokens.description')}
        actions={
          !showCreate ? (
            <Button variant="tonal" size="sm" icon="add" onClick={() => { setShowCreate(true); setNewToken(null); }}>
              {t('mcpConnections.tokens.newToken')}
            </Button>
          ) : undefined
        }
      >
        <div className="flex flex-col gap-3">
          {showCreate && (
            <div className="v2-inline-form">
              {newToken ? (
                <>
                  <div className="v2-notice" data-tone="success">
                    <Icon name="check_circle" />
                    <Text variant="body-medium">{t('mcpConnections.toasts.tokenCreated')}</Text>
                  </div>
                  <div className="v2-copy-field">
                    <code className="min-w-0 flex-1 select-all break-all font-mono">{newToken}</code>
                    <IconButton icon={copied ? 'check' : 'content_copy'} size="xs" label={t('mediaShare.common.copy')} onClick={handleCopy} />
                  </div>
                  <Button variant="filled" className="self-end" onClick={closeNewToken}>
                    {t('mcpConnections.tokens.form.done')}
                  </Button>
                </>
              ) : (
                <>
                  <div className="grid gap-3 sm:grid-cols-[1fr_200px]">
                    <TextField
                      ref={nameRef}
                      variant="outlined"
                      label={t('mcpConnections.tokens.form.tokenName')}
                      placeholder={t('mcpConnections.tokens.form.placeholder')}
                      value={name}
                      onValueChange={setName}
                      maxLength={128}
                      fullWidth
                      onKeyDown={(e) => { if (e.key === 'Enter' && canCreate) void handleCreate(); }}
                    />
                    <Select variant="outlined" label={t('mcpConnections.tokens.form.expiration')} value={String(expiry)} onChange={(v) => setExpiry(Number(v))} options={expiryOptions.map((o) => ({ value: String(o.value), label: o.label }))} fullWidth />
                  </div>
                  <fieldset className="v2-scope-fieldset">
                    <legend className="sr-only">{t('v2.connectedApps.tokens.scopes')}</legend>
                    <Text variant="title-small" emphasized aria-hidden="true">
                      {t('v2.connectedApps.tokens.scopes')}
                    </Text>
                    <Text variant="body-small" className="text-on-surface-variant">
                      {t('v2.connectedApps.tokens.scopesHint')}
                    </Text>
                    <div className="v2-scope-options">
                      {ACCESS_SCOPES.map((scope) => (
                        <Checkbox
                          key={scope}
                          checked={scopes.has(scope)}
                          onChange={(e) => toggleScope(scope, e.currentTarget.checked)}
                          label={t(`v2.connectedApps.scopes.${SCOPE_KEYS[scope]}.label`)}
                          supportingText={t(`v2.connectedApps.scopes.${SCOPE_KEYS[scope]}.description`)}
                        />
                      ))}
                    </div>
                    {scopes.size === 0 && (
                      <Text variant="body-small" className="text-error">
                        {t('v2.connectedApps.tokens.scopesRequired')}
                      </Text>
                    )}
                  </fieldset>
                  <div className="flex justify-end gap-2">
                    <Button variant="text" onClick={() => { setShowCreate(false); resetForm(); }}>
                      {t('mcpConnections.tokens.form.cancel')}
                    </Button>
                    <Button variant="filled" loading={isCreating} disabled={!canCreate} onClick={() => void handleCreate()}>
                      {t('mcpConnections.tokens.form.create')}
                    </Button>
                  </div>
                </>
              )}
            </div>
          )}
          {isLoading ? (
            [1, 2].map((i) => <div key={i} className="v2-skeleton" style={{ height: 56 }} />)
          ) : tokens.length === 0 ? (
            <EmptyState icon="key" size="inline" title={t('mcpConnections.tokens.empty.title')} description={t('mcpConnections.tokens.empty.desc')} />
          ) : (
            <RowList>
              {tokens.map((token) => (
                <Row
                  key={token.id}
                  className="v2-connection-row"
                  lead={<Icon name="key" className="text-primary" />}
                  title={token.name}
                  meta={
                    <>
                      <code className="font-mono">{token.tokenPrefix}...</code>
                      {metaChip(t('mcpConnections.tokens.card.created', { date: formatDate(token.createdAt) }))}
                      {metaChip(token.lastUsedAt ? t('mcpConnections.tokens.card.used', { date: formatRelative(token.lastUsedAt) }) : t('v2.connectedApps.apps.notUsed'))}
                      {token.expiresAt && token.expired
                        ? metaChip(t('mcpConnections.tokens.card.expired'), 'error')
                        : metaChip(token.expiresAt ? t('mcpConnections.tokens.card.expires', { date: formatDate(token.expiresAt) }) : t('mcpConnections.tokens.card.noExpiration'))}
                    </>
                  }
                  actions={<IconButton icon="delete" size="xs" className="v2-button-danger" label={t('mcpConnections.tokens.card.revokeTitle')} tooltip onClick={() => setRevokeTarget({ id: token.id, name: token.name })} />}
                >
                  <div className="v2-connection-row__scopes">
                    <ScopeChips scopes={token.scopes ?? ['mcp:tools']} />
                  </div>
                </Row>
              ))}
            </RowList>
          )}
        </div>
      </Section>

      <ConfirmDialog
        open={!!revokeTarget}
        tone="danger"
        title={t('mcpConnections.confirm.revokeTokenTitle')}
        message={revokeTarget ? t('mcpConnections.confirm.revokeTokenMessage', { name: revokeTarget.name }) : ''}
        confirmLabel={isRevoking ? t('mcpConnections.confirm.revoking') : t('mcpConnections.confirm.revoke')}
        onClose={() => setRevokeTarget(null)}
        onConfirm={handleRevoke}
      />
    </div>
  );
}
