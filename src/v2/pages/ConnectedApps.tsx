import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { Tab, TabGroup, TabPanel, Tabs } from '../../m3';
import { AccessTokens } from '../components/connected-apps/AccessTokens';
import { AuthorizedApps } from '../components/connected-apps/AuthorizedApps';
import { ConnectionGuide } from '../components/connected-apps/ConnectionGuide';
import { RunnersPanel } from '../components/runners/RunnersPanel';
import { ToolCatalog } from '../components/tools/ToolCatalog';
import { Page, PageHeader, Section } from '../ui/Page';

const TABS = ['guide', 'runners', 'tools', 'apps', 'tokens'] as const;
type ConnectedAppsTab = (typeof TABS)[number];

function isTab(value: string | null): value is ConnectedAppsTab {
  return (TABS as readonly string[]).includes(value ?? '');
}

/**
 * Everything about programs that use the account from outside the app: how
 * to connect over MCP or the open API, the tools MCP clients get, the apps
 * the user approved, personal access tokens, and the user's own runners.
 */
export function ConnectedApps() {
  const { t } = useTranslation();
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab: ConnectedAppsTab = isTab(searchParams.get('tab')) ? (searchParams.get('tab') as ConnectedAppsTab) : 'guide';

  const changeTab = (tab: ConnectedAppsTab) => {
    const next = new URLSearchParams(searchParams);
    if (tab === 'guide') next.delete('tab');
    else next.set('tab', tab);
    setSearchParams(next, { replace: true });
  };

  return (
    <Page width="default">
      <TabGroup value={activeTab} onChange={(v) => changeTab(v as ConnectedAppsTab)}>
      <PageHeader size="large" title={t('v2.connectedApps.title')} description={t('v2.connectedApps.description')}>
        <Tabs scrollable variant="secondary">
          <Tab value="guide" icon="cable" inlineIcon label={t('v2.connectedApps.tabs.guide')} />
          <Tab value="runners" icon="memory" inlineIcon label={t('v2.connectedApps.tabs.runners')} />
          <Tab value="tools" icon="build" inlineIcon label={t('v2.connectedApps.tabs.tools')} />
          <Tab value="apps" icon="verified_user" inlineIcon label={t('v2.connectedApps.tabs.apps')} />
          <Tab value="tokens" icon="key" inlineIcon label={t('v2.connectedApps.tabs.tokens')} />
        </Tabs>
      </PageHeader>

      <TabPanel value="guide"><ConnectionGuide /></TabPanel>
      <TabPanel value="runners"><RunnersPanel /></TabPanel>
      <TabPanel value="tools">
        <Section variant="plain" title={t('v2.toolCatalog.mcpTitle')} description={t('v2.toolCatalog.mcpDescription')}>
          <ToolCatalog surface="mcp" />
        </Section>
      </TabPanel>
      <TabPanel value="apps"><AuthorizedApps /></TabPanel>
      <TabPanel value="tokens"><AccessTokens /></TabPanel>
      </TabGroup>
    </Page>
  );
}
