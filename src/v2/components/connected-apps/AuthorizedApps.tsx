import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchOAuthClients, registerOAuthClient, revokeOAuthClient, updateOAuthClientRedirectUris, type OAuthClientRegistrationResult, type OAuthClientSummary } from '../../../api';
import { Button, Icon, IconButton, Select, Text, TextField } from '../../../m3';
import { ConfirmDialog } from '../../ui/ConfirmDialog';
import { CopyField } from '../../ui/CopyField';
import { EmptyState, Section } from '../../ui/Page';
import { Row, RowList } from '../../ui/Rows';
import { useToast } from '../../ui/useToast';
import { ScopeChips, useConnectionDates } from './shared';

type AuthMethod = 'client_secret_basic' | 'client_secret_post' | 'none';

function parseRedirectUris(text: string): string[] {
  return text.split('\n').map((uri) => uri.trim()).filter(Boolean);
}

/**
 * Apps the user approved through OAuth, with what each may do and when it was
 * last used. Below them, folded away, the clients the user registered by hand.
 */
export function AuthorizedApps() {
  const { t } = useTranslation();
  const toast = useToast();
  const { formatDate, formatRelative } = useConnectionDates();

  const [clients, setClients] = useState<OAuthClientSummary[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<{ clientId: string; name: string } | null>(null);
  const [isRevoking, setIsRevoking] = useState(false);

  const [showDeveloper, setShowDeveloper] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [clientName, setClientName] = useState('');
  const [redirectUrisText, setRedirectUrisText] = useState('');
  const [authMethod, setAuthMethod] = useState<AuthMethod>('client_secret_basic');
  const [isCreating, setIsCreating] = useState(false);
  const [credentials, setCredentials] = useState<OAuthClientRegistrationResult | null>(null);
  const clientNameRef = useRef<HTMLInputElement>(null);
  const [editing, setEditing] = useState<OAuthClientSummary | null>(null);
  const [editingUrisText, setEditingUrisText] = useState('');
  const [isSaving, setIsSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      setIsLoading(true);
      setError(null);
      setClients(await fetchOAuthClients());
    } catch {
      setError(t('mcpConnections.errorLoad'));
    } finally {
      setIsLoading(false);
    }
  }, [t]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => { if (showCreate) clientNameRef.current?.focus(); }, [showCreate]);

  const authorized = clients.filter((client) => client.activeTokens > 0);
  const owned = clients.filter((client) => client.isOwned);

  const handleRevoke = async () => {
    if (!revokeTarget) return;
    setIsRevoking(true);
    try {
      await revokeOAuthClient(revokeTarget.clientId);
      await load();
      toast.success(t('mcpConnections.toasts.clientRevoked'));
      setRevokeTarget(null);
    } catch {
      toast.error(t('mcpConnections.toasts.revokeFailed'));
    } finally {
      setIsRevoking(false);
    }
  };

  const closeCreate = () => {
    setShowCreate(false);
    setCredentials(null);
    setClientName('');
    setRedirectUrisText('');
    setAuthMethod('client_secret_basic');
  };

  const handleCreate = async () => {
    const redirectUris = parseRedirectUris(redirectUrisText);
    if (redirectUris.length === 0) {
      toast.error(t('mcpConnections.toasts.clientRedirectRequired'));
      return;
    }
    setIsCreating(true);
    try {
      setCredentials(await registerOAuthClient({ clientName, redirectUris, tokenEndpointAuthMethod: authMethod }));
      setClientName('');
      setRedirectUrisText('');
      setAuthMethod('client_secret_basic');
      toast.success(t('mcpConnections.toasts.clientCreated'));
      await load();
    } catch {
      toast.error(t('mcpConnections.toasts.clientCreateFailed'));
    } finally {
      setIsCreating(false);
    }
  };

  const handleSaveUris = async () => {
    if (!editing) return;
    const redirectUris = parseRedirectUris(editingUrisText);
    if (redirectUris.length === 0) {
      toast.error(t('mcpConnections.toasts.clientRedirectRequired'));
      return;
    }
    setIsSaving(true);
    try {
      const updated = await updateOAuthClientRedirectUris(editing.clientId, redirectUris);
      setClients((current) => current.map((client) => (client.clientId === updated.clientId ? { ...client, ...updated } : client)));
      setEditing(null);
      setEditingUrisText('');
      toast.success(t('mcpConnections.toasts.clientUpdated'));
    } catch {
      toast.error(t('mcpConnections.toasts.clientUpdateFailed'));
    } finally {
      setIsSaving(false);
    }
  };

  const metaChip = (text: string) => <span className="v2-info-chip">{text}</span>;
  const skeleton = [1, 2].map((i) => <div key={i} className="v2-skeleton" style={{ height: 56 }} />);

  return (
    <div className="flex flex-col gap-4">
      {error && (
        <div className="v2-notice" data-tone="error">
          <Icon name="error" />
          <Text variant="body-medium">{error}</Text>
        </div>
      )}

      <Section variant="card" icon="verified_user" title={t('v2.connectedApps.apps.title')} description={t('v2.connectedApps.apps.description')}>
        {isLoading ? (
          <div className="flex flex-col gap-3">{skeleton}</div>
        ) : authorized.length === 0 ? (
          <EmptyState icon="verified_user" size="inline" title={t('v2.connectedApps.apps.emptyTitle')} description={t('v2.connectedApps.apps.emptyDesc')} />
        ) : (
          <RowList>
            {authorized.map((client) => (
              <Row
                key={client.id}
                className="v2-connection-row"
                lead={<Icon name="apps" className="text-primary" />}
                title={client.clientName || client.clientId}
                meta={
                  <>
                    {metaChip(client.lastUsedAt ? t('v2.connectedApps.apps.used', { date: formatRelative(client.lastUsedAt) }) : t('v2.connectedApps.apps.notUsed'))}
                    {metaChip(t('mcpConnections.oauth.card.activeToken', { count: client.activeTokens }))}
                  </>
                }
                actions={<IconButton icon="link_off" size="xs" className="v2-button-danger" label={t('mcpConnections.oauth.card.revokeTitle')} tooltip onClick={() => setRevokeTarget({ clientId: client.clientId, name: client.clientName || client.clientId })} />}
              >
                <div className="v2-connection-row__scopes">
                  <ScopeChips scopes={client.grantedScopes?.length ? client.grantedScopes : ['mcp:tools']} />
                </div>
              </Row>
            ))}
          </RowList>
        )}
      </Section>

      <details className="v2-disclosure" open={showDeveloper} onToggle={(e) => setShowDeveloper((e.target as HTMLDetailsElement).open)}>
        <summary>
          <Icon name="code" />
          <span className="flex min-w-0 flex-col">
            <Text variant="title-small" emphasized>
              {t('v2.connectedApps.apps.developerTitle')}
            </Text>
            <Text variant="body-small" className="text-on-surface-variant">
              {t('v2.connectedApps.apps.developerSubtitle')}
            </Text>
          </span>
        </summary>
        <div className="flex flex-col gap-3 pt-3">
          {!showCreate && !editing && (
            <Button variant="tonal" size="sm" icon="add" className="self-start" onClick={() => { setShowCreate(true); setCredentials(null); setEditing(null); }}>
              {t('mcpConnections.oauth.newClient')}
            </Button>
          )}
          {editing && (
            <div className="v2-inline-form">
              <Text variant="title-small" emphasized>
                {t('mcpConnections.oauth.edit.title', { name: editing.clientName || editing.clientId })}
              </Text>
              <Text variant="body-small" className="text-on-surface-variant">
                {t('mcpConnections.oauth.edit.description')}
              </Text>
              <TextField variant="outlined" multiline rows={4} label={t('mcpConnections.oauth.form.redirectUris')} placeholder={t('mcpConnections.oauth.form.redirectUrisPlaceholder')} supportingText={t('mcpConnections.oauth.form.redirectUrisHint')} value={editingUrisText} onValueChange={setEditingUrisText} fullWidth />
              <div className="flex justify-end gap-2">
                <Button variant="text" onClick={() => { setEditing(null); setEditingUrisText(''); }}>
                  {t('mcpConnections.tokens.form.cancel')}
                </Button>
                <Button variant="filled" loading={isSaving} onClick={() => void handleSaveUris()}>
                  {t('mcpConnections.oauth.edit.save')}
                </Button>
              </div>
            </div>
          )}
          {showCreate && (
            <div className="v2-inline-form">
              {credentials ? (
                <>
                  <div className="v2-notice" data-tone="success">
                    <Icon name="check_circle" />
                    <div className="flex flex-col">
                      <Text variant="label-large">{t('mcpConnections.oauth.form.created')}</Text>
                      <Text variant="body-small">{t('v2.connectedApps.apps.createdHint')}</Text>
                    </div>
                  </div>
                  <CopyField label={t('mcpConnections.oauth.form.clientId')} value={credentials.client_id} copiedMessage={t('mcpConnections.toasts.clientIdCopied')} />
                  {credentials.client_secret && <CopyField label={t('mcpConnections.oauth.form.clientSecret')} value={credentials.client_secret} copiedMessage={t('mcpConnections.toasts.clientSecretCopied')} />}
                  <div className="flex flex-wrap gap-2">
                    {metaChip(`${t('mcpConnections.oauth.form.authMethod')}: ${credentials.token_endpoint_auth_method}`)}
                    {metaChip(`${t('mcpConnections.oauth.form.redirectUris')}: ${credentials.redirect_uris.length}`)}
                  </div>
                  <Button variant="filled" className="self-end" onClick={closeCreate}>
                    {t('mcpConnections.tokens.form.done')}
                  </Button>
                </>
              ) : (
                <>
                  <div className="grid gap-3 sm:grid-cols-[1fr_220px]">
                    <TextField ref={clientNameRef} variant="outlined" label={t('mcpConnections.oauth.form.clientName')} placeholder={t('mcpConnections.oauth.form.clientNamePlaceholder')} value={clientName} onValueChange={setClientName} maxLength={128} fullWidth />
                    <Select<AuthMethod>
                      variant="outlined"
                      label={t('mcpConnections.oauth.form.authMethod')}
                      value={authMethod}
                      onChange={setAuthMethod}
                      options={(['client_secret_basic', 'client_secret_post', 'none'] as const).map((v) => ({ value: v, label: v }))}
                      fullWidth
                    />
                  </div>
                  <TextField variant="outlined" multiline rows={4} label={t('mcpConnections.oauth.form.redirectUris')} placeholder={t('mcpConnections.oauth.form.redirectUrisPlaceholder')} supportingText={t('mcpConnections.oauth.form.redirectUrisHint')} value={redirectUrisText} onValueChange={setRedirectUrisText} fullWidth />
                  <div className="flex justify-end gap-2">
                    <Button variant="text" onClick={closeCreate}>
                      {t('mcpConnections.tokens.form.cancel')}
                    </Button>
                    <Button variant="filled" loading={isCreating} onClick={() => void handleCreate()}>
                      {t('mcpConnections.oauth.form.create')}
                    </Button>
                  </div>
                </>
              )}
            </div>
          )}
          {isLoading ? (
            skeleton
          ) : owned.length === 0 ? (
            <Text variant="body-small" className="text-on-surface-variant">
              {t('v2.connectedApps.apps.developerEmpty')}
            </Text>
          ) : (
            <RowList>
              {owned.map((client) => (
                <Row
                  key={client.id}
                  className="v2-connection-row v2-connection-row--nested"
                  lead={<Icon name="code" className="text-primary" />}
                  title={client.clientName || client.clientId}
                  meta={
                    <>
                      <code className="font-mono">{client.clientId.slice(0, 12)}...</code>
                      {metaChip(t('mcpConnections.oauth.card.registered', { date: formatDate(client.createdAt) }))}
                      {metaChip(client.activeTokens > 0 ? t('mcpConnections.oauth.card.activeToken', { count: client.activeTokens }) : t('mcpConnections.oauth.card.noTokens'))}
                    </>
                  }
                  actions={<IconButton icon="edit" size="xs" label={t('mcpConnections.oauth.card.editTitle')} tooltip onClick={() => { closeCreate(); setEditing(client); setEditingUrisText(client.redirectUris.join('\n')); }} />}
                />
              ))}
            </RowList>
          )}
        </div>
      </details>

      <ConfirmDialog
        open={!!revokeTarget}
        tone="danger"
        title={t('mcpConnections.confirm.revokeClientTitle')}
        message={revokeTarget ? t('mcpConnections.confirm.revokeClientMessage', { name: revokeTarget.name }) : ''}
        confirmLabel={isRevoking ? t('mcpConnections.confirm.revoking') : t('mcpConnections.confirm.revoke')}
        onClose={() => setRevokeTarget(null)}
        onConfirm={handleRevoke}
      />
    </div>
  );
}
