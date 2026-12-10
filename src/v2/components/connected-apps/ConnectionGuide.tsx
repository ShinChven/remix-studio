import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Icon, Text } from '../../../m3';
import { CopyField } from '../../ui/CopyField';
import { Section } from '../../ui/Page';
import { useCopy } from '../../lib/useCopy';
import { OPEN_API_SCOPES, SCOPE_KEYS } from './shared';

/** How to connect an MCP client, and how to call the open API. */
export function ConnectionGuide() {
  const { t } = useTranslation();
  const copyToClipboard = useCopy();
  const [showJsonSetup, setShowJsonSetup] = useState(false);
  const [showCliSetup, setShowCliSetup] = useState(false);
  const [showApiExample, setShowApiExample] = useState(false);

  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const mcpUrl = `${origin}/mcp`;
  const oauthMetadataUrl = `${origin}/.well-known/oauth-authorization-server`;
  const apiBaseUrl = `${origin}/api/open`;
  const openApiUrl = `${apiBaseUrl}/openapi.json`;

  const projectOAuthJson = JSON.stringify({ mcpServers: { 'remix-studio': { type: 'http', url: mcpUrl } } }, null, 2);
  const projectTokenJson = JSON.stringify({ mcpServers: { 'remix-studio': { type: 'http', url: mcpUrl, headers: { Authorization: 'Bearer YOUR_MCP_TOKEN' } } } }, null, 2);
  const claudeCodeOAuthCommand = `claude mcp add --transport http remix-studio ${mcpUrl}`;
  const claudeCodeTokenCommand = `claude mcp add --transport http remix-studio ${mcpUrl} --header "Authorization: Bearer YOUR_MCP_TOKEN"`;
  const codexOAuthCommand = `codex mcp add remix-studio --url ${mcpUrl}\ncodex mcp login remix-studio`;
  const codexTokenCommand = `codex mcp add remix-studio --url ${mcpUrl} --bearer-token-env-var REMIX_STUDIO_TOKEN`;

  const listCommand = [
    `API=${apiBaseUrl}`,
    `curl "$API/libraries?type=image&limit=20" \\`,
    `  -H "Authorization: Bearer $REMIX_STUDIO_TOKEN"`,
  ].join('\n');
  const uploadCommand = [
    `API=${apiBaseUrl}`,
    `AUTH="Authorization: Bearer $REMIX_STUDIO_TOKEN"`,
    ``,
    `# 1. Declare the file`,
    `SIZE=$(( $(wc -c < photo.png) ))`,
    `curl -X POST "$API/uploads" -H "$AUTH" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -d '{"filename":"photo.png","mimeType":"image/png",`,
    `       "size":'$SIZE'}'`,
    ``,
    `# 2. Send the bytes to the uploadUrl it returned`,
    `curl -T photo.png "UPLOAD_URL"`,
    ``,
    `# 3. Add the upload to an image library`,
    `curl -X POST "$API/libraries/LIBRARY_ID/items" \\`,
    `  -H "$AUTH" -H "Content-Type: application/json" \\`,
    `  -d '{"uploadId":"UPLOAD_ID"}'`,
  ].join('\n');

  const copyText = (value: string, label: string) =>
    copyToClipboard(value, t('mcpConnections.toasts.copied', { label }), t('mcpConnections.toasts.copyFailed', { label: label.toLowerCase() }));

  const snippet = (label: string, value: string, copyLabel: string, hint?: string) => (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <Text variant="label-large" emphasized>
          {label}
        </Text>
        <Button variant="text" size="xs" icon="content_copy" onClick={() => void copyText(value, label)}>
          {copyLabel}
        </Button>
      </div>
      <pre className="v2-code-block font-mono">{value}</pre>
      {hint && (
        <Text variant="body-small" className="text-on-surface-variant">
          {hint}
        </Text>
      )}
    </div>
  );

  const disclosure = (open: boolean, setOpen: (open: boolean) => void, icon: string, title: string, subtitle: string, body: ReactNode) => (
    <details className="v2-disclosure" open={open} onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary>
        <Icon name={icon} />
        <span className="flex min-w-0 flex-col">
          <Text variant="title-small" emphasized>
            {title}
          </Text>
          <Text variant="body-small" className="text-on-surface-variant">
            {subtitle}
          </Text>
        </span>
      </summary>
      <div className="flex flex-col gap-3 pt-3">{body}</div>
    </details>
  );

  return (
    <div className="flex flex-col gap-4">
      <Section variant="card" icon="hub" title={t('mcpConnections.connectSection.title')} description={t('mcpConnections.connectSection.description')}>
        <div className="flex flex-col gap-4">
          <div className="grid gap-3 md:grid-cols-2">
            <div className="v2-kv">
              <Text variant="label-large" emphasized>
                {t('mcpConnections.connectSection.oauthMethod.title')}
              </Text>
              <Text variant="body-small" className="text-on-surface-variant">
                {t('mcpConnections.connectSection.oauthMethod.description')}
              </Text>
            </div>
            <div className="v2-kv">
              <Text variant="label-large" emphasized>
                {t('mcpConnections.connectSection.tokenMethod.title')}
              </Text>
              <Text variant="body-small" className="text-on-surface-variant">
                {t('mcpConnections.connectSection.tokenMethod.description')}
              </Text>
            </div>
          </div>
          <div className="grid gap-3 md:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-1">
              <CopyField label={t('mcpConnections.connectSection.appAddress.label')} value={mcpUrl} copiedMessage={t('mcpConnections.toasts.copied', { label: 'MCP URL' })} />
              <Text variant="body-small" className="text-on-surface-variant">
                {t('mcpConnections.connectSection.appAddress.instruction')}
              </Text>
            </div>
            <div className="flex min-w-0 flex-col gap-1">
              <CopyField label={t('mcpConnections.connectSection.advancedUrl.label')} value={oauthMetadataUrl} copiedMessage={t('mcpConnections.toasts.copied', { label: 'OAuth metadata URL' })} />
              <Text variant="body-small" className="text-on-surface-variant">
                {t('mcpConnections.connectSection.advancedUrl.instruction')}
              </Text>
            </div>
          </div>
          <ol className="v2-steps">
            {(['1', '2', '3'] as const).map((n) => (
              <li key={n}>
                <span className="v2-steps__n">{n}</span>
                <span className="flex min-w-0 flex-col">
                  <Text variant="label-large" emphasized>
                    {t(`mcpConnections.connectSection.steps.${n}.title`)}
                  </Text>
                  <Text variant="body-small" className="text-on-surface-variant">
                    {t(`mcpConnections.connectSection.steps.${n}.desc`)}
                  </Text>
                </span>
              </li>
            ))}
          </ol>
          {disclosure(showJsonSetup, setShowJsonSetup, 'data_object', t('mcpConnections.connectSection.jsonSetup.title'), t('mcpConnections.connectSection.jsonSetup.subtitle'), (
            <>
              <Text variant="body-small" className="text-on-surface-variant">
                {t('mcpConnections.connectSection.jsonSetup.instruction')}
              </Text>
              <div className="grid gap-3 lg:grid-cols-2">
                {snippet(t('mcpConnections.connectSection.jsonSetup.oauthJson'), projectOAuthJson, t('mcpConnections.connectSection.jsonSetup.copyJson'), t('mcpConnections.connectSection.oauthMethod.description'))}
                {snippet(t('mcpConnections.connectSection.jsonSetup.tokenJson'), projectTokenJson, t('mcpConnections.connectSection.jsonSetup.copyJson'), t('mcpConnections.connectSection.jsonSetup.tokenInstruction'))}
              </div>
            </>
          ))}
          {disclosure(showCliSetup, setShowCliSetup, 'terminal', t('mcpConnections.connectSection.cliSetup.title'), t('mcpConnections.connectSection.cliSetup.subtitle'), (
            <>
              <Text variant="body-small" className="text-on-surface-variant">
                {t('mcpConnections.connectSection.cliSetup.instruction')}
              </Text>
              <Text variant="title-small" emphasized>
                {t('mcpConnections.connectSection.cliSetup.claudeCode.title')}
              </Text>
              <div className="grid gap-3 lg:grid-cols-2">
                {snippet(t('mcpConnections.connectSection.cliSetup.oauthCommand'), claudeCodeOAuthCommand, t('mcpConnections.connectSection.cliSetup.copyCommand'), t('mcpConnections.connectSection.cliSetup.claudeCode.oauthHint'))}
                {snippet(t('mcpConnections.connectSection.cliSetup.tokenCommand'), claudeCodeTokenCommand, t('mcpConnections.connectSection.cliSetup.copyCommand'), t('mcpConnections.connectSection.cliSetup.claudeCode.tokenHint'))}
              </div>
              <Text variant="title-small" emphasized>
                {t('mcpConnections.connectSection.cliSetup.codex.title')}
              </Text>
              <div className="grid gap-3 lg:grid-cols-2">
                {snippet(t('mcpConnections.connectSection.cliSetup.oauthCommand'), codexOAuthCommand, t('mcpConnections.connectSection.cliSetup.copyCommand'), t('mcpConnections.connectSection.cliSetup.codex.oauthHint'))}
                {snippet(t('mcpConnections.connectSection.cliSetup.tokenCommand'), codexTokenCommand, t('mcpConnections.connectSection.cliSetup.copyCommand'), t('mcpConnections.connectSection.cliSetup.codex.tokenHint'))}
              </div>
            </>
          ))}
        </div>
      </Section>

      <Section variant="card" icon="api" title={t('v2.connectedApps.api.title')} description={t('v2.connectedApps.api.description')}>
        <div className="flex flex-col gap-4">
          <div className="grid gap-3 md:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-1">
              <CopyField label={t('v2.connectedApps.api.baseUrl')} value={apiBaseUrl} copiedMessage={t('mcpConnections.toasts.copied', { label: 'API URL' })} />
              <Text variant="body-small" className="text-on-surface-variant">
                {t('v2.connectedApps.api.baseUrlHint')}
              </Text>
            </div>
            <div className="flex min-w-0 flex-col gap-1">
              <CopyField label={t('v2.connectedApps.api.openapi')} value={openApiUrl} copiedMessage={t('mcpConnections.toasts.copied', { label: 'OpenAPI URL' })} />
              <Text variant="body-small" className="text-on-surface-variant">
                {t('v2.connectedApps.api.openapiHint')}
              </Text>
            </div>
          </div>
          <ol className="v2-steps">
            {(['1', '2', '3'] as const).map((n) => (
              <li key={n}>
                <span className="v2-steps__n">{n}</span>
                <span className="flex min-w-0 flex-col">
                  <Text variant="label-large" emphasized>
                    {t(`v2.connectedApps.api.steps.${n}.title`)}
                  </Text>
                  <Text variant="body-small" className="text-on-surface-variant">
                    {t(`v2.connectedApps.api.steps.${n}.desc`)}
                  </Text>
                </span>
              </li>
            ))}
          </ol>
          <div className="flex flex-col gap-2">
            <Text variant="title-small" emphasized>
              {t('v2.connectedApps.api.scopesTitle')}
            </Text>
            <Text variant="body-small" className="text-on-surface-variant">
              {t('v2.connectedApps.api.scopesHint')}
            </Text>
            <ul className="v2-scope-list">
              {OPEN_API_SCOPES.map((scope) => (
                <li key={scope}>
                  <code className="v2-scope-list__name">{scope}</code>
                  <span className="flex min-w-0 flex-col">
                    <Text variant="label-large" emphasized>
                      {t(`v2.connectedApps.scopes.${SCOPE_KEYS[scope]}.label`)}
                    </Text>
                    <Text variant="body-small" className="text-on-surface-variant">
                      {t(`v2.connectedApps.scopes.${SCOPE_KEYS[scope]}.description`)}
                    </Text>
                  </span>
                </li>
              ))}
            </ul>
            <Text variant="body-small" className="text-on-surface-variant">
              {t('v2.connectedApps.api.syncHint')}
            </Text>
          </div>
          {disclosure(showApiExample, setShowApiExample, 'terminal', t('v2.connectedApps.api.exampleTitle'), t('v2.connectedApps.api.exampleSubtitle'), (
            <>
              <Text variant="body-small" className="text-on-surface-variant">
                {t('v2.connectedApps.api.exampleHint')}
              </Text>
              <div className="grid gap-3 lg:grid-cols-2">
                {snippet(t('v2.connectedApps.api.listExample'), listCommand, t('v2.connectedApps.api.copyCommand'))}
                {snippet(t('v2.connectedApps.api.uploadExample'), uploadCommand, t('v2.connectedApps.api.copyCommand'))}
              </div>
            </>
          ))}
        </div>
      </Section>
    </div>
  );
}
