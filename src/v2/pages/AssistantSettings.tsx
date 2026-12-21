import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { createAssistantSkill, deleteAssistantSkill, fetchAssistantProviders, fetchAssistantSkills, updateAssistantSkill, type AssistantSkill, type AssistantMultiAgentPreset, type AssistantMultiAgentToolScope } from '../../api';
import { loadAssistantSettings, normalizeAssistantProviderSelection, resolveAssistantWorkerModel, resolveEnabledAssistantProviderIds, saveAssistantSettings } from '../../lib/assistant-provider-settings';
import { DEFAULT_MULTI_AGENT_PRESETS } from '../../lib/assistant-multi-agent-presets';
import { Button, ChipSet, Dialog, FilterChip, Icon, MenuButton, MenuDivider, MenuGroup, MenuItem, Switch, Tab, TabGroup, TabPanel, Tabs, TextField } from '../../m3';
import { getEnabledTextModelsForProvider, type Provider } from '../../types';
import { ToolCatalog } from '../components/tools/ToolCatalog';
import { ProviderLogo } from '../components/ProviderLogo';
import { usePaginationScroll } from '../lib/usePaginationScroll';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { EmptyState, LoadingState, Page, PageHeader, Section } from '../ui/Page';
import { PagedFooter } from '../ui/PagedFooter';
import { Row, RowList } from '../ui/Rows';
import { StatusPill } from '../ui/Stat';
import { useToast } from '../ui/useToast';

type AssistantSettingsTab = 'providers' | 'multi-agent' | 'skills' | 'tools';

type SkillEditorState = {
  mode: 'create' | 'edit';
  item: AssistantSkill | null;
};

const SKILLS_PAGE_SIZE = 8;

/** Limits the server enforces on a saved multi-agent preset. */
const PRESET_LIMITS = { name: 120, description: 500, goalTemplate: 2000, workerName: 48, workerRole: 80, workerBrief: 4000 } as const;

/** An in-app path to return to, or null for anything that would leave the app. */
function safeReturnPath(value: string | null): string | null {
  if (!value || !value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return null;
  return value;
}

/** The worker's short name, derived from its role within the server's length limit. */
function workerNameFromRole(role: string) {
  return role.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, PRESET_LIMITS.workerName).replace(/^-+|-+$/g, '') || 'worker-1';
}

function isAssistantSettingsTab(value: string | null): value is AssistantSettingsTab {
  return value === 'providers' || value === 'multi-agent' || value === 'skills' || value === 'tools';
}

function summarizeSkillContent(content: string) {
  const normalized = content.replace(/\s+/g, ' ').trim();
  if (!normalized) return 'Empty prompt';
  return normalized.length > 180 ? `${normalized.slice(0, 177)}...` : normalized;
}

/** Assistant settings: chat providers, composer skills, the tools it can call, and MCP connections. */
export function AssistantSettings() {
  const toast = useToast();
  const { t } = useTranslation();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  // MCP connections moved to their own page; old links still arrive here.
  useEffect(() => {
    if (searchParams.get('tab') === 'mcp') navigate('/connected-apps', { replace: true });
  }, [navigate, searchParams]);
  const returnTo = safeReturnPath(searchParams.get('returnTo'));
  const activeTab = isAssistantSettingsTab(searchParams.get('tab'))
    ? (searchParams.get('tab') as AssistantSettingsTab)
    : 'providers';

  const [providers, setProviders] = useState<Provider[]>([]);
  const [enabledProviderIds, setEnabledProviderIds] = useState<string[]>([]);
  const [isLoadingProviders, setIsLoadingProviders] = useState(true);
  const [isSavingProviders, setIsSavingProviders] = useState(false);
  /** False until the account's saved settings are read; editing before then could overwrite them. */
  const [settingsLoaded, setSettingsLoaded] = useState(false);

  // Multi-agent settings & reusable presets
  const [multiAgentEnabled, setMultiAgentEnabled] = useState(false);
  const [multiAgentWorkerProviderId, setMultiAgentWorkerProviderId] = useState<string | null>(null);
  const [multiAgentWorkerModelId, setMultiAgentWorkerModelId] = useState<string | null>(null);
  const [multiAgentPresets, setMultiAgentPresets] = useState<AssistantMultiAgentPreset[]>([]);
  const [presetDialogOpen, setPresetDialogOpen] = useState(false);
  const [presetName, setPresetName] = useState('');
  const [presetDesc, setPresetDesc] = useState('');
  const [presetGoal, setPresetGoal] = useState('');
  const [presetWorkerRole, setPresetWorkerRole] = useState('Prompt Engineer');
  const [presetWorkerBrief, setPresetWorkerBrief] = useState('');
  const [presetWorkerScope, setPresetWorkerScope] = useState<AssistantMultiAgentToolScope>('propose');
  const [deletePresetTarget, setDeletePresetTarget] = useState<AssistantMultiAgentPreset | null>(null);

  const [skillItems, setSkillItems] = useState<AssistantSkill[]>([]);
  const [skillPage, setSkillPage] = useState(1);
  const paginationRef = usePaginationScroll({ page: skillPage, enabled: activeTab === 'skills' });
  const [skillPages, setSkillPages] = useState(1);
  const [skillTotal, setSkillTotal] = useState(0);
  const [isLoadingSkills, setIsLoadingSkills] = useState(false);
  const [editorState, setEditorState] = useState<SkillEditorState | null>(null);
  const [skillTitle, setSkillTitle] = useState('');
  const [skillContent, setSkillContent] = useState('');
  const [isSavingSkill, setIsSavingSkill] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<AssistantSkill | null>(null);
  const [isDeletingSkill, setIsDeletingSkill] = useState(false);



  const returnPath = returnTo || '/assistant';

  const providerEntries = useMemo(
    () => providers.map((provider) => ({
      provider,
      models: getEnabledTextModelsForProvider(provider),
    })),
    [providers],
  );

  const workerSelection = useMemo(
    () => resolveAssistantWorkerModel(providers, multiAgentWorkerProviderId, multiAgentWorkerModelId),
    [providers, multiAgentWorkerProviderId, multiAgentWorkerModelId],
  );

  useEffect(() => {
    let active = true;

    const load = async () => {
      setIsLoadingProviders(true);

      const [providerResult, settingsResult] = await Promise.allSettled([
        fetchAssistantProviders(),
        loadAssistantSettings({ throwOnError: true }),
      ]);
      if (!active) return;

      if (providerResult.status === 'fulfilled') setProviders(providerResult.value.providers);
      if (settingsResult.status === 'fulfilled') {
        const settings = settingsResult.value;
        setMultiAgentEnabled(settings.multiAgentEnabled);
        setMultiAgentWorkerProviderId(settings.multiAgentWorkerProviderId);
        setMultiAgentWorkerModelId(settings.multiAgentWorkerModelId);
        setMultiAgentPresets(settings.multiAgentPresets);
        setSettingsLoaded(true);
        if (providerResult.status === 'fulfilled') {
          setEnabledProviderIds(resolveEnabledAssistantProviderIds(providerResult.value.providers, settings.enabledProviderIds));
        }
      }
      if (providerResult.status === 'rejected' || settingsResult.status === 'rejected') {
        console.error('Failed to load assistant settings:', providerResult.status === 'rejected' ? providerResult.reason : (settingsResult as PromiseRejectedResult).reason);
        toast.error(t('assistant.errorOccurred', { defaultValue: 'Something went wrong. Try again.' }));
      }
      setIsLoadingProviders(false);
    };

    void load();

    return () => {
      active = false;
    };
  }, [t]);

  const skillsRequest = useRef(0);
  const loadSkills = useCallback(async (page: number) => {
    const request = ++skillsRequest.current;

    setIsLoadingSkills(true);
    try {
      const result = await fetchAssistantSkills(page, SKILLS_PAGE_SIZE);
      if (request !== skillsRequest.current) return;
      setSkillItems(result.items);
      setSkillTotal(result.total);
      setSkillPages(result.pages);

      if (page !== result.page) {
        setSkillPage(result.page);
      }
    } catch (error) {
      if (request !== skillsRequest.current) return;
      console.error('Failed to load assistant skills:', error);
      toast.error(t('assistant.errorOccurred', { defaultValue: 'Something went wrong. Try again.' }));
    } finally {
      if (request === skillsRequest.current) setIsLoadingSkills(false);
    }
  }, [t]);

  useEffect(() => {
    if (activeTab !== 'skills') return;
    void loadSkills(skillPage);
    return () => { skillsRequest.current++; };
  }, [activeTab, loadSkills, skillPage]);

  const handleTabChange = (tab: AssistantSettingsTab) => {
    const next = new URLSearchParams(searchParams);
    next.set('tab', tab);
    setSearchParams(next, { replace: true });
  };

  const handleToggleProvider = async (providerId: string) => {
    if (!settingsLoaded) return;
    const isEnabled = enabledProviderIds.includes(providerId);
    if (isEnabled && enabledProviderIds.length === 1) {
      toast.error(
        t('v2.assistant.minimumProviderValidation', {
          defaultValue: 'Keep at least one provider enabled for chat.',
        }),
      );
      return;
    }

    const nextEnabledIds = isEnabled
      ? enabledProviderIds.filter((id) => id !== providerId)
      : [...enabledProviderIds, providerId];

    const validProviderIds = providerEntries
      .filter(({ models }) => models.length > 0)
      .map(({ provider }) => provider.id);
    const normalizedEnabledIds = nextEnabledIds.filter((id) => validProviderIds.includes(id));

    if (normalizedEnabledIds.length === 0) {
      toast.error(
        t('v2.assistant.minimumProviderValidation', {
          defaultValue: 'Keep at least one provider enabled for chat.',
        }),
      );
      return;
    }

    setIsSavingProviders(true);
    try {
      const current = await loadAssistantSettings({ throwOnError: true });
      const enabledProviders = providers.filter((p) => normalizedEnabledIds.includes(p.id));
      const normalizedSelection = normalizeAssistantProviderSelection(
        enabledProviders,
        current.lastProviderId || '',
        current.lastModelId || '',
      );
      await saveAssistantSettings({
        enabledProviderIds: normalizedEnabledIds,
        lastProviderId: normalizedSelection.providerId || null,
        lastModelId: normalizedSelection.modelId || null,
      });

      setEnabledProviderIds(normalizedEnabledIds);
      toast.success(
        t('v2.assistant.providersSaved', {
          defaultValue: 'Chat-enabled providers updated.',
        }),
      );
    } catch (error) {
      console.error('Failed to save enabled providers:', error);
      toast.error(t('assistant.errorOccurred', { defaultValue: 'Something went wrong. Try again.' }));
    } finally {
      setIsSavingProviders(false);
    }
  };

  const handleChangeWorkerModel = async (providerId: string | null, modelId: string | null) => {
    const previous = { providerId: multiAgentWorkerProviderId, modelId: multiAgentWorkerModelId };
    setMultiAgentWorkerProviderId(providerId);
    setMultiAgentWorkerModelId(modelId);
    try {
      await saveAssistantSettings({ multiAgentWorkerProviderId: providerId, multiAgentWorkerModelId: modelId });
    } catch (error) {
      console.error('Failed to save the worker model:', error);
      setMultiAgentWorkerProviderId(previous.providerId);
      setMultiAgentWorkerModelId(previous.modelId);
      toast.error(t('assistant.errorOccurred', { defaultValue: 'Something went wrong. Try again.' }));
    }
  };

  const openSkillEditor = (mode: 'create' | 'edit', item?: AssistantSkill) => {
    setEditorState({ mode, item: item || null });
    setSkillTitle(item?.title || '');
    setSkillContent(item?.content || '');
  };

  const closeSkillEditor = () => {
    setEditorState(null);
    setSkillTitle('');
    setSkillContent('');
  };

  const handleSaveSkill = async () => {
    if (!editorState) return;

    const title = skillTitle.trim();
    const content = skillContent.trim();

    if (!title || !content) {
      toast.error(
        t('v2.assistant.skillValidation', {
          defaultValue: 'A title and prompt content are required.',
        }),
      );
      return;
    }

    setIsSavingSkill(true);
    try {
      if (editorState.mode === 'create') {
        await createAssistantSkill({ title, content });
        setSkillPage(1);
        await loadSkills(1);
      } else if (editorState.item) {
        await updateAssistantSkill(editorState.item.id, { title, content });
        await loadSkills(skillPage);
      }

      closeSkillEditor();
      toast.success(
        editorState.mode === 'create'
          ? t('v2.assistant.skillCreated', { defaultValue: 'Preset prompt created.' })
          : t('v2.assistant.skillUpdated', { defaultValue: 'Preset prompt updated.' }),
      );
    } catch (error) {
      console.error('Failed to save assistant skill:', error);
      toast.error(t('assistant.errorOccurred', { defaultValue: 'Something went wrong. Try again.' }));
    } finally {
      setIsSavingSkill(false);
    }
  };

  const handleDeleteSkill = async () => {
    if (!deleteTarget) return;

    setIsDeletingSkill(true);
    try {
      await deleteAssistantSkill(deleteTarget.id);

      const nextPage = skillItems.length === 1 && skillPage > 1
        ? skillPage - 1
        : skillPage;

      setSkillPage(nextPage);
      await loadSkills(nextPage);
      setDeleteTarget(null);
      toast.success(t('v2.assistant.skillDeleted', { defaultValue: 'Preset prompt deleted.' }));
    } catch (error) {
      console.error('Failed to delete assistant skill:', error);
      toast.error(t('assistant.errorOccurred', { defaultValue: 'Something went wrong. Try again.' }));
    } finally {
      setIsDeletingSkill(false);
    }
  };

  return (
    <Page ref={paginationRef} width="default" density="compact">
      <PageHeader
        title={t('v2.assistant.chatSettings', { defaultValue: 'Chat settings' })}
        description={t('v2.assistant.chatSettingsDescription', { defaultValue: 'Enable the providers available to chat across the app and manage the preset prompts shown from the composer.' })}
        backLink={{ to: returnPath, label: returnTo ? t('v2.assistant.backToConversation', { defaultValue: 'Back to chat' }) : t('v2.chatHistory.backToAssistant', { defaultValue: 'Back to assistant' }) }}
      />
      <TabGroup value={activeTab} onChange={(v) => handleTabChange(v as AssistantSettingsTab)}>
      <Tabs variant="secondary" scrollable className="mb-4">
        <Tab value="providers" icon="key" inlineIcon label={t('v2.assistant.providersTab', { defaultValue: 'Providers' })} />
        <Tab value="multi-agent" icon="hub" inlineIcon label={t('v2.assistant.multiAgentTab', { defaultValue: 'Multi-agent' })} />
        <Tab value="skills" icon="auto_awesome" inlineIcon label={t('v2.assistant.skillsTab', { defaultValue: 'Skills' })} />
        <Tab value="tools" icon="build" inlineIcon label={t('v2.assistant.toolsTab', { defaultValue: 'Tools' })} />
      </Tabs>

      <TabPanel value="providers">
        <Section
          variant="plain"
          title={t('assistant.chatProvidersTitle', { defaultValue: 'Enable providers for Assistant' })}
          description={
            <>
              {t('v2.assistant.chatProvidersDescription', { defaultValue: 'These providers appear in the assistant composer across the app. Disabled providers are hidden from new chat selection.' })}{' '}
              <Link to="/providers" className="v2-link">
                {t('v2.assistant.manageProvidersLink', { defaultValue: 'Manage provider credentials' })}
              </Link>
            </>
          }
          actions={<StatusPill tone="primary" icon="layers">{t('v2.assistant.enabledProviderCount', { defaultValue: '{{count}} enabled', count: enabledProviderIds.length })}</StatusPill>}
        >
          {isLoadingProviders ? (
            <LoadingState minHeight={200} />
          ) : providerEntries.length === 0 ? (
            <EmptyState icon="key_off" size="inline" title={t('assistant.providerNotConfigured', { defaultValue: 'No chat provider is configured yet. Add one first.' })} />
          ) : (
            <RowList>
              {providerEntries.map(({ provider, models }) => {
                const enabled = enabledProviderIds.includes(provider.id);
                const unavailable = models.length === 0;
                return (
                  <Row
                    key={provider.id}
                    className="v2-row--wrap-title"
                    phoneActions="strip"
                    lead={<ProviderLogo type={provider.type} size={28} />}
                    title={
                      <span className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
                        <span className="min-w-0 max-w-full break-words">{provider.name}</span>
                        <span className="v2-info-chip">{provider.type}</span>
                        <StatusPill tone={enabled ? 'success' : 'neutral'}>{enabled ? t('v2.assistant.providerEnabled', { defaultValue: 'Enabled' }) : t('v2.assistant.providerDisabled', { defaultValue: 'Disabled' })}</StatusPill>
                      </span>
                    }
                    meta={unavailable ? t('v2.assistant.providerUnavailable', { defaultValue: 'No text chat models are available for this provider.' }) : t('v2.assistant.providerModelSummary', { defaultValue: '{{count}} chat models available', count: models.length })}
                    actions={
                      <Button variant={enabled ? 'tonal' : 'outlined'} size="sm" icon={enabled ? 'check' : 'close'} disabled={unavailable || isSavingProviders || !settingsLoaded} onClick={() => void handleToggleProvider(provider.id)}>
                        {enabled ? t('v2.assistant.disableProviderAction', { defaultValue: 'Disable for chat' }) : t('v2.assistant.enableProviderAction', { defaultValue: 'Enable for chat' })}
                      </Button>
                    }
                  >
                    {models.length > 0 && (
                      <span className="mt-1 flex min-w-0 max-w-full flex-wrap gap-1">
                        {models.map((m) => (
                          <span key={m.id} className="v2-info-chip" title={m.name}>
                            <span className="truncate">{m.name}</span>
                          </span>
                        ))}
                      </span>
                    )}
                  </Row>
                );
              })}
            </RowList>
          )}
        </Section>
      </TabPanel>

      <TabPanel value="multi-agent">
        <div className="flex flex-col gap-6">
          <Section
            variant="plain"
            title={t('v2.assistant.multiAgent.settingsTitle', { defaultValue: 'Multi-agent defaults' })}
            description={t('v2.assistant.multiAgent.settingsDescription', { defaultValue: 'Configure default Multi-agent mode behavior and an optional faster/cheaper model for parallel workers.' })}
          >
            <RowList>
              <Row
                className="v2-row--wrap-title"
                lead={<Icon name="hub" size={24} />}
                title={t('v2.assistant.multiAgent.defaultEnabled', { defaultValue: 'Enable Multi-agent mode by default' })}
                meta={t('v2.assistant.multiAgent.defaultEnabledDesc', { defaultValue: 'Allow the Coordinator to spawn parallel specialist workers in new chats.' })}
                actions={
                  <Switch
                    checked={multiAgentEnabled}
                    disabled={!settingsLoaded}
                    onChange={async (e) => {
                      const next = e.target.checked;
                      setMultiAgentEnabled(next);
                      try {
                        await saveAssistantSettings({ multiAgentEnabled: next });
                      } catch {
                        setMultiAgentEnabled(!next);
                        toast.error(t('assistant.errorOccurred', { defaultValue: 'Something went wrong. Try again.' }));
                      }
                    }}
                  />
                }
              />
              <Row
                phoneActions="strip"
                lead={<Icon name="bolt" size={24} />}
                title={t('v2.assistant.multiAgent.workerModel', { defaultValue: 'Worker model' })}
                meta={t('v2.assistant.multiAgent.workerModelDesc', { defaultValue: 'Pair a frontier Coordinator model with a fast worker model for parallel shards.' })}
                actions={
                  <MenuButton
                    placement="bottom-end"
                    aria-label={t('v2.assistant.multiAgent.workerModel', { defaultValue: 'Worker model' })}
                    trigger={(props) => {
                      const wp = providers.find((p) => p.id === workerSelection.providerId);
                      const wm = wp ? getEnabledTextModelsForProvider(wp).find((m) => m.id === workerSelection.modelId) : null;
                      return (
                        <button {...props} type="button" disabled={!settingsLoaded} className="v2-model-chip m3-focus-ring">
                          {wp ? <ProviderLogo type={wp.type} size={16} /> : <Icon name="sync" size={16} />}
                          <span className="truncate">{wm?.name || t('v2.assistant.multiAgent.sameAsCoordinator', { defaultValue: 'Same as Coordinator' })}</span>
                          <Icon name="arrow_drop_down" size={18} />
                        </button>
                      );
                    }}
                  >
                    <MenuItem
                      icon="sync"
                      selected={!workerSelection.providerId}
                      onSelect={() => void handleChangeWorkerModel(null, null)}
                    >
                      {t('v2.assistant.multiAgent.sameAsCoordinator', { defaultValue: 'Same as Coordinator' })}
                    </MenuItem>
                    {providerEntries.map(({ provider, models }) => {
                      if (models.length === 0) return null;
                      return [
                        <MenuDivider key={`${provider.id}-sw-div`} />,
                        <MenuGroup key={`${provider.id}-sw`} label={provider.name}>
                          {models.map((model) => (
                            <MenuItem
                              key={`${provider.id}::${model.id}`}
                              icon={<ProviderLogo type={provider.type} size={16} />}
                              type="radio"
                              checked={provider.id === workerSelection.providerId && model.id === workerSelection.modelId}
                              onSelect={() => void handleChangeWorkerModel(provider.id, model.id)}
                            >
                              {model.name}
                            </MenuItem>
                          ))}
                        </MenuGroup>,
                      ];
                    })}
                  </MenuButton>
                }
              />
            </RowList>
          </Section>

          <Section
            variant="plain"
            title={t('v2.assistant.multiAgent.presetsTitle', { defaultValue: 'Multi-agent presets' })}
            description={t('v2.assistant.multiAgent.presetsDescription', { defaultValue: 'Reusable team templates available from the Agent Side Panel Tools tab.' })}
            actions={
              <Button variant="filled" size="sm" icon="add" disabled={!settingsLoaded} onClick={() => setPresetDialogOpen(true)}>
                {t('v2.assistant.multiAgent.newPreset', { defaultValue: 'New preset' })}
              </Button>
            }
          >
            <RowList>
              {multiAgentPresets.map((preset) => (
                <Row
                  key={preset.id}
                  lead={<Icon name="groups" size={22} />}
                  title={preset.name}
                  meta={`${preset.workers.length} · ${preset.description || preset.goalTemplate}`}
                  actions={
                    <Button variant="text" size="sm" icon="delete" disabled={!settingsLoaded} onClick={() => setDeletePresetTarget(preset)}>
                      {t('v2.assistant.multiAgent.delete', { defaultValue: 'Delete' })}
                    </Button>
                  }
                />
              ))}
              {DEFAULT_MULTI_AGENT_PRESETS.map((preset) => (
                <Row
                  key={preset.id}
                  lead={<Icon name="auto_awesome" size={22} />}
                  title={
                    <span className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
                      {preset.name}
                      <span className="v2-info-chip">{t('v2.assistant.multiAgent.builtIn', { defaultValue: 'Built-in' })}</span>
                    </span>
                  }
                  meta={`${preset.workers.length} · ${preset.description}`}
                />
              ))}
            </RowList>
          </Section>

          <Dialog
            open={presetDialogOpen}
            onClose={() => setPresetDialogOpen(false)}
            icon="hub"
            headline={t('v2.assistant.multiAgent.newPreset', { defaultValue: 'New preset' })}
            maxWidth={560}
            actions={
              <>
                <Button variant="text" onClick={() => setPresetDialogOpen(false)}>{t('assistant.cancel', { defaultValue: 'Cancel' })}</Button>
                <Button
                  variant="filled"
                  onClick={async () => {
                    if (!presetName.trim() || !presetWorkerBrief.trim()) {
                      toast.error(t('v2.assistant.skillValidation', { defaultValue: 'A title and prompt content are required.' }));
                      return;
                    }
                    const nextPreset: AssistantMultiAgentPreset = {
                      id: crypto.randomUUID(),
                      name: presetName.trim(),
                      description: presetDesc.trim(),
                      goalTemplate: presetGoal.trim() || presetDesc.trim(),
                      workers: [
                        {
                          name: workerNameFromRole(presetWorkerRole.trim()),
                          role: presetWorkerRole.trim() || 'Specialist',
                          brief: presetWorkerBrief.trim(),
                          toolScope: presetWorkerScope,
                        },
                      ],
                    };
                    const updated = [nextPreset, ...multiAgentPresets];
                    try {
                      await saveAssistantSettings({ multiAgentPresets: updated });
                      setMultiAgentPresets(updated);
                      setPresetDialogOpen(false);
                      setPresetName('');
                      setPresetDesc('');
                      setPresetGoal('');
                      setPresetWorkerBrief('');
                      toast.success(t('v2.assistant.multiAgent.presetSaved', { defaultValue: 'Multi-agent preset saved.' }));
                    } catch {
                      toast.error(t('assistant.errorOccurred', { defaultValue: 'Something went wrong. Try again.' }));
                    }
                  }}
                >
                  {t('v2.assistant.multiAgent.save', { defaultValue: 'Save' })}
                </Button>
              </>
            }
          >
            <div className="flex flex-col gap-3">
              <TextField label={t('v2.assistant.multiAgent.name', { defaultValue: 'Name' })} value={presetName} maxLength={PRESET_LIMITS.name} onChange={(e) => setPresetName(e.target.value)} />
              <TextField label={t('v2.assistant.multiAgent.description', { defaultValue: 'Description' })} value={presetDesc} maxLength={PRESET_LIMITS.description} onChange={(e) => setPresetDesc(e.target.value)} />
              <TextField label={t('v2.assistant.multiAgent.goalTemplate', { defaultValue: 'Goal template' })} value={presetGoal} maxLength={PRESET_LIMITS.goalTemplate} onChange={(e) => setPresetGoal(e.target.value)} />
              <TextField label={t('v2.assistant.multiAgent.workerRole', { defaultValue: 'Worker role' })} value={presetWorkerRole} maxLength={PRESET_LIMITS.workerRole} onChange={(e) => setPresetWorkerRole(e.target.value)} />
              <TextField multiline rows={3} label={t('v2.assistant.multiAgent.workerBrief', { defaultValue: 'Worker brief' })} value={presetWorkerBrief} maxLength={PRESET_LIMITS.workerBrief} onChange={(e) => setPresetWorkerBrief(e.target.value)} />
              <ChipSet>
                {(['read', 'propose', 'write'] as AssistantMultiAgentToolScope[]).map((scope) => (
                  <FilterChip key={scope} label={scope} selected={presetWorkerScope === scope} onClick={() => setPresetWorkerScope(scope)} />
                ))}
              </ChipSet>
            </div>
          </Dialog>

          <ConfirmDialog
            open={!!deletePresetTarget}
            title={t('v2.assistant.multiAgent.deletePresetTitle', { defaultValue: 'Delete multi-agent preset' })}
            message={t('v2.assistant.multiAgent.deletePresetMessage', { defaultValue: 'Remove this saved multi-agent preset?' })}
            confirmLabel={t('confirmModal.confirm', { defaultValue: 'Confirm' })}
            tone="danger"
            icon="delete"
            onConfirm={async () => {
              if (!deletePresetTarget) return;
              const updated = multiAgentPresets.filter((p) => p.id !== deletePresetTarget.id);
              try {
                await saveAssistantSettings({ multiAgentPresets: updated });
                setMultiAgentPresets(updated);
                setDeletePresetTarget(null);
              } catch {
                toast.error(t('assistant.errorOccurred', { defaultValue: 'Something went wrong. Try again.' }));
              }
            }}
            onClose={() => setDeletePresetTarget(null)}
          />
        </div>
      </TabPanel>

      <TabPanel value="skills">
        <Section
          aria-busy={isLoadingSkills}
          variant="plain"
          title={t('v2.assistant.presetPromptsTitle', { defaultValue: 'Composer skills' })}
          description={t('v2.assistant.presetPromptsDescription', { defaultValue: 'Type ` in the chat box to open this list and insert a preset prompt into the current draft.' })}
          actions={
            <Button variant="filled" icon="add" onClick={() => openSkillEditor('create')}>
              {t('v2.assistant.newSkill', { defaultValue: 'New skill' })}
            </Button>
          }
        >
          {isLoadingSkills && skillItems.length === 0 ? (
            <LoadingState minHeight={200} />
          ) : skillItems.length === 0 ? (
            <EmptyState icon="auto_awesome" shape="sunny" title={t('v2.assistant.emptySkillsTitle', { defaultValue: 'No preset prompts yet' })} description={t('v2.assistant.emptySkillsDescription', { defaultValue: 'Create a skill here, then type ` in the composer to insert it into the chat draft.' })} />
          ) : (
            <RowList>
              {skillItems.map((item, index) => (
                <Row
                  key={item.id}
                  lead={<Icon name="auto_awesome" className="text-tertiary" />}
                  title={item.title || t('v2.assistant.untitledSkill', { defaultValue: 'Untitled preset prompt' })}
                  meta={
                    <>
                      <span className="v2-info-chip">{t('v2.assistant.skillLabel', { defaultValue: 'Skill' })}</span>
                      <span>{t('v2.assistant.skillIndex', { defaultValue: '{{index}} of {{total}}', index: (skillPage - 1) * SKILLS_PAGE_SIZE + index + 1, total: skillTotal })}</span>
                      <span className="w-full">{summarizeSkillContent(item.content)}</span>
                    </>
                  }
                  phoneActions="strip"
                  actions={
                    <>
                      <Button variant="text" size="xs" icon="edit" onClick={() => openSkillEditor('edit', item)}>
                        {t('projectViewer.common.edit', { defaultValue: 'Edit' })}
                      </Button>
                      <Button variant="text" size="xs" icon="delete" className="v2-button-danger" onClick={() => setDeleteTarget(item)}>
                        {t('projectViewer.common.delete', { defaultValue: 'Delete' })}
                      </Button>
                    </>
                  }
                />
              ))}
            </RowList>
          )}
          <PagedFooter page={skillPage} pageSize={SKILLS_PAGE_SIZE} total={skillTotal} pages={skillPages} onPageChange={setSkillPage} />
        </Section>
      </TabPanel>

      <TabPanel value="tools">
        <Section variant="plain" title={t('v2.assistant.toolsTitle')} description={t('v2.assistant.toolsDescription')}>
          <ToolCatalog surface="assistant" />
        </Section>
      </TabPanel>
      </TabGroup>

      <Dialog
        open={!!editorState}
        onClose={() => !isSavingSkill && closeSkillEditor()}
        icon="auto_awesome"
        headline={editorState?.mode === 'create' ? t('v2.assistant.createSkillTitle', { defaultValue: 'Create a preset prompt' }) : t('v2.assistant.editSkillTitle', { defaultValue: 'Update preset prompt' })}
        fullScreen="compact"
        maxWidth={720}
        actions={
          <>
            <Button variant="text" disabled={isSavingSkill} onClick={closeSkillEditor}>
              {t('assistant.cancel', { defaultValue: 'Cancel' })}
            </Button>
            <Button variant="filled" icon="auto_awesome" loading={isSavingSkill} onClick={() => void handleSaveSkill()}>
              {editorState?.mode === 'create' ? t('v2.assistant.createSkillAction', { defaultValue: 'Create skill' }) : t('v2.assistant.saveSkillAction', { defaultValue: 'Save changes' })}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          <TextField variant="outlined" label={t('v2.assistant.skillTitleField', { defaultValue: 'Title' })} placeholder={t('v2.assistant.skillTitlePlaceholder', { defaultValue: 'Summarize this transcript' })} value={skillTitle} onValueChange={setSkillTitle} fullWidth data-autofocus />
          <TextField
            variant="outlined"
            multiline
            rows={10}
            maxRows={20}
            label={t('v2.assistant.skillPromptField', { defaultValue: 'Prompt template' })}
            placeholder={t('v2.assistant.skillPromptPlaceholder', { defaultValue: 'Paste the prompt template that should be inserted into the chat box.' })}
            value={skillContent}
            onValueChange={setSkillContent}
            fullWidth
          />
        </div>
      </Dialog>
      <ConfirmDialog
        open={!!deleteTarget}
        tone="danger"
        title={t('v2.assistant.deleteSkillTitle', { defaultValue: 'Delete preset prompt' })}
        message={t('v2.assistant.deleteSkillMessage', { defaultValue: 'Delete "{{name}}" from the preset prompt list?', name: deleteTarget?.title || t('v2.assistant.untitledSkill', { defaultValue: 'Untitled preset prompt' }) })}
        confirmLabel={isDeletingSkill ? t('deleteDialog.deleting', { defaultValue: 'Deleting...' }) : t('projectViewer.common.delete', { defaultValue: 'Delete' })}
        onClose={() => setDeleteTarget(null)}
        onConfirm={handleDeleteSkill}
      />
    </Page>
  );
}
