import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Navigate, useParams, useSearchParams } from 'react-router-dom';
import {
  deleteProvider,
  fetchOpenRouterCatalog,
  fetchProvider,
  fetchProviderModels,
  syncAzureFoundryDeployments,
  updateProvider,
  type AzureFoundrySyncResult,
  type OpenRouterCatalogItem,
} from '../../api';
import { Button, Icon, IconButton, LoadingIndicator, Text, TextField, useWindowSizeClass } from '../../m3';
import {
  getAllProviderRecordModels,
  isDeploymentIdRequiredProvider,
  isManualModelActivationProvider,
  isProviderModelEnabled,
  type Provider,
  type ProviderModelSettings,
} from '../../types';
import { KindBadge } from '../ui/KindBadge';
import { ListBar, SectionNav } from '../ui/ListBar';
import { ParallelStepper } from '../components/providers/ProviderItem';
import { ModelRows, useModelEntries, type ModelEntry } from '../components/providers/ModelRows';
import { ProviderHero } from '../components/providers/ProviderHero';
import { activeJobCount, PROVIDER_KINDS, projectCount, providerHasCredentials, serviceMeta, urlHost, type ProviderKind } from '../components/providers/providerMeta';
import { clampParallel, useParallelSaver } from '../components/providers/useParallelSaver';
import { relativeTime } from '../components/users/userMeta';
import { formatDateTime, uiLocale } from '../lib/format';
import { ActionMenu } from '../ui/ActionMenu';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { EmptyState, ErrorState, LoadingState, Page } from '../ui/Page';
import { PromptDialog } from '../ui/PromptDialog';
import { ListSearch } from '../ui/ListSearch';
import { StatusPill } from '../ui/Stat';
import { useToast } from '../ui/useToast';
import { errorText } from '../lib/errors';
import { useCopy } from '../lib/useCopy';
import { usePolling } from '../lib/usePolling';
import { useGoBackTo } from '../lib/returnAddress';

/** Providers whose model list is built in rather than fetched with credentials. */
const STATIC_MODELS = new Set(['RunningHub', 'KlingAI', 'BytePlus', 'Replicate', 'BlackForestLabs', 'MiniMax', 'Civitai', 'APIMart', 'AzureFoundry', 'OpenRouter']);
const OPENROUTER_QUICK_CHIPS = ['Claude', 'GPT', 'Gemini', 'DeepSeek', 'MiniMax', 'Kimi', 'Grok', 'Qwen', 'FLUX'];
const QUEUE_HREF = '/projects/queues?view=providers';
const LIVE_REFRESH_MS = 15000;

type View = 'all' | ProviderKind;
const VIEWS: View[] = ['all', ...PROVIDER_KINDS];
const VIEW_ICONS: Record<View, string> = { all: 'model_training', text: 'notes', image: 'image', video: 'movie', audio: 'music_note' };

/** Extracts a readable message from JSON error payloads (e.g. `HTTP 404: {"error":{"message":"..."}}`). */
function formatModelsError(raw: string): { summary: string; detail?: string } {
  const match = raw.match(/^(HTTP\s+\d+)\s*:\s*(\{[\s\S]*\})$/);
  const prefix = match ? match[1] : null;
  const jsonText = match ? match[2] : raw.trim().startsWith('{') ? raw.trim() : null;
  if (!jsonText) return { summary: raw };
  try {
    const parsed = JSON.parse(jsonText) as { error?: { message?: unknown } | string; message?: unknown };
    const message =
      typeof parsed?.error === 'string'
        ? parsed.error
        : typeof parsed?.error?.message === 'string'
          ? parsed.error.message
          : typeof parsed?.message === 'string'
            ? parsed.message
            : null;
    if (message) return { summary: prefix ? `${prefix} — ${message}` : message, detail: raw };
  } catch {
    // Not valid JSON; keep the original string.
  }
  return { summary: raw };
}

export function ProviderProfile() {
  const { t, i18n } = useTranslation();
  const compact = useWindowSizeClass() === 'compact';
  const toast = useToast();
  const copyText = useCopy();
  const goBackTo = useGoBackTo();
  const { id } = useParams<{ id: string }>();
  const [params, setParams] = useSearchParams();
  const view = (VIEWS as string[]).includes(params.get('kind') ?? '') ? (params.get('kind') as View) : 'all';
  const q = params.get('q') ?? '';
  const update = useCallback(
    (patch: Record<string, string | null>) =>
      setParams(
        (previous) => {
          const next = new URLSearchParams(previous);
          for (const [key, value] of Object.entries(patch)) {
            if (!value || value === 'all') next.delete(key);
            else next.set(key, value);
          }
          return next;
        },
        { replace: true },
      ),
    [setParams],
  );
  const setSearch = useCallback((value: string) => update({ q: value.trim() }), [update]);

  const [provider, setProvider] = useState<Provider | null>(null);
  const [isLoadingProvider, setIsLoadingProvider] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const { schedule: scheduleParallel, isPending: parallelPending } = useParallelSaver(() => void loadProvider({ quiet: true }));

  const loadProvider = useCallback(
    async ({ quiet = false }: { quiet?: boolean } = {}) => {
      if (!id) return;
      try {
        if (!quiet) setIsLoadingProvider(true);
        setError(null);
        const next = await fetchProvider(id);
        // A count still waiting to be saved keeps the value on screen.
        setProvider((current) => (current && parallelPending(next.id) ? { ...next, concurrency: current.concurrency } : next));
      } catch {
        if (!quiet) setError(t('providerProfile.errorLoad'));
      } finally {
        if (!quiet) setIsLoadingProvider(false);
      }
    },
    [id, t, parallelPending],
  );
  useEffect(() => {
    void loadProvider();
  }, [loadProvider]);

  // Usage follows running jobs while there are any.
  const running = provider ? activeJobCount(provider) > 0 : false;
  usePolling(() => loadProvider({ quiet: true }), running ? LIVE_REFRESH_MS : false);

  // Which built-in models the key can reach, for services that list their models.
  const [reachable, setReachable] = useState<Set<string> | null>(null);
  const [checking, setChecking] = useState(false);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const isStatic = provider ? STATIC_MODELS.has(provider.type) : false;
  const canCheck = Boolean(provider && !isStatic && provider.hasKey);
  const checkModels = useCallback(async () => {
    if (!id) return;
    try {
      setChecking(true);
      setModelsError(null);
      const result = await fetchProviderModels(id);
      setReachable(new Set(result.models.map((model) => model.id)));
      if (result.error) setModelsError(result.error);
    } catch {
      setReachable(null);
      setModelsError(t('providerProfile.errors.fetchModels'));
    } finally {
      setChecking(false);
    }
  }, [id, t]);
  useEffect(() => {
    if (canCheck) void checkModels();
  }, [canCheck, checkModels]);

  const customIds = useMemo(() => new Set((provider?.customModels ?? []).map((model) => model.customModelId)), [provider]);
  const allCatalogModels = useMemo(
    () => (provider ? getAllProviderRecordModels({ type: provider.type, models: provider.customModels, modelSettings: provider.modelSettings }) : []),
    [provider],
  );
  const baseEntries = useModelEntries(allCatalogModels, customIds);
  const manualActivation = provider ? isManualModelActivationProvider(provider.type) : false;
  const requiresDeploymentId = provider ? isDeploymentIdRequiredProvider(provider.type) : false;
  const isOpenRouter = provider?.type === 'OpenRouter';
  const entries: ModelEntry[] = useMemo(() => {
    const mapped = baseEntries.map((entry) => {
      const enabled = provider ? isProviderModelEnabled(provider.type, entry.key, provider.modelSettings, { isCustom: entry.custom }) : true;
      const deploymentId = provider?.modelSettings?.[entry.key]?.deploymentId;
      return {
        ...entry,
        enabled,
        deploymentId,
        ...(canCheck && reachable && !entry.custom ? { reach: reachable.has(entry.modelId) ? ('yes' as const) : ('no' as const) } : {}),
      };
    });
    // OpenRouter uses search-to-add, so keep the main list focused on enabled models.
    return isOpenRouter ? mapped.filter((entry) => entry.enabled !== false) : mapped;
  }, [baseEntries, canCheck, reachable, provider, isOpenRouter]);
  const enabledCount = useMemo(() => entries.filter((entry) => entry.enabled !== false).length, [entries]);
  const totalCatalogCount = baseEntries.length;
  const matching = useMemo(() => {
    const words = q.toLocaleLowerCase().split(/\s+/).filter(Boolean);
    return entries.filter((entry) => words.every((word) => `${entry.name}\n${entry.modelId}\n${entry.description ?? ''}`.toLocaleLowerCase().includes(word)));
  }, [entries, q]);
  const counts = useMemo(() => {
    const result: Record<View, number> = { all: matching.length, text: 0, image: 0, video: 0, audio: 0 };
    for (const entry of matching) result[entry.kind] += 1;
    return result;
  }, [matching]);
  const shown = view === 'all' ? matching : matching.filter((entry) => entry.kind === view);

  const [confirmDelete, setConfirmDelete] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [togglingKey, setTogglingKey] = useState<string | null>(null);
  const [deploymentDialog, setDeploymentDialog] = useState<{ entry: ModelEntry; mode: 'enable' | 'edit' } | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncResult, setSyncResult] = useState<AzureFoundrySyncResult | null>(null);
  const [orQuery, setOrQuery] = useState('');
  const [orCatalog, setOrCatalog] = useState<OpenRouterCatalogItem[]>([]);
  const [orLive, setOrLive] = useState(false);
  const [orLoading, setOrLoading] = useState(false);

  const loadOpenRouterCatalog = useCallback(
    async (refresh = false) => {
      if (!id || !isOpenRouter) return;
      setOrLoading(true);
      try {
        const res = await fetchOpenRouterCatalog(id, { refresh });
        setOrCatalog(res.items);
        setOrLive(res.live);
        if (refresh) {
          toast.success(t('v2.providers.models.openRouterRefreshed', { count: res.items.filter((i) => i.liveMatched).length }));
        }
      } catch (err) {
        if (refresh) toast.error(errorText(err, t('v2.providers.models.openRouterLoadFailed')));
      } finally {
        setOrLoading(false);
      }
    },
    [id, isOpenRouter, t, toast],
  );

  useEffect(() => {
    if (isOpenRouter) void loadOpenRouterCatalog(false);
  }, [isOpenRouter, loadOpenRouterCatalog]);

  const orSearchResults = useMemo(() => {
    const tokens = orQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return [];
    return orCatalog.filter((item) => {
      const hay = `${item.name} ${item.modelId} ${item.modelConfigId} ${item.category} ${item.isFree ? 'free' : ''}`.toLowerCase();
      return tokens.every((tok) => hay.includes(tok));
    });
  }, [orCatalog, orQuery]);

  const handleSyncDeployments = useCallback(async () => {
    if (!provider || syncing) return;
    setSyncing(true);
    try {
      const result = await syncAzureFoundryDeployments(provider.id);
      setProvider(result.provider);
      setSyncResult(result);
      if (result.matched.length > 0) {
        toast.success(t('v2.providers.models.syncMatchedToast', { count: result.matched.length }));
      } else if (result.totalDiscovered === 0) {
        toast.info(t('v2.providers.models.syncNoneFoundToast'));
      } else {
        toast.info(t('v2.providers.models.syncNoneMatchedToast', { total: result.totalDiscovered }));
      }
    } catch (err) {
      toast.error(errorText(err, t('v2.providers.models.syncFailed')));
    } finally {
      setSyncing(false);
    }
  }, [provider, syncing, t, toast]);

  const persistModelSettings = useCallback(
    async (entry: ModelEntry, nextSettings: ProviderModelSettings, successMessage: string) => {
      if (!provider) return;
      setTogglingKey(entry.key);
      try {
        await updateProvider(provider.id, { modelSettings: nextSettings });
        const refreshed = await fetchProvider(provider.id);
        setProvider(refreshed);
        toast.success(successMessage);
      } catch (err) {
        toast.error(errorText(err, t('v2.providers.saveFailed')));
        throw err;
      } finally {
        setTogglingKey(null);
      }
    },
    [provider, t, toast],
  );

  const handleToggleModel = useCallback(
    (entry: ModelEntry, nextEnabled: boolean) => {
      if (!provider) return;
      const currentSettings = provider.modelSettings ?? {};
      if (requiresDeploymentId && nextEnabled) {
        setDeploymentDialog({ entry, mode: 'enable' });
        return;
      }
      const existing = currentSettings[entry.key];
      const nextSettings: ProviderModelSettings = {
        ...currentSettings,
        [entry.key]: {
          ...(existing?.deploymentId ? { deploymentId: existing.deploymentId } : {}),
          enabled: nextEnabled,
        },
      };
      void persistModelSettings(
        entry,
        nextSettings,
        nextEnabled
          ? t('v2.providers.models.enabledToast', { name: entry.name })
          : t('v2.providers.models.disabledToast', { name: entry.name }),
      ).catch(() => {});
    },
    [manualActivation, persistModelSettings, provider, t],
  );

  const handleEditDeployment = useCallback((entry: ModelEntry) => {
    setDeploymentDialog({ entry, mode: 'edit' });
  }, []);

  const handleToggleOpenRouterItem = useCallback(
    (item: OpenRouterCatalogItem, nextEnabled: boolean) => {
      if (!provider) return;
      const currentSettings = provider.modelSettings ?? {};
      const nextSettings: ProviderModelSettings = {
        ...currentSettings,
        [item.modelConfigId]: {
          enabled: nextEnabled,
          deploymentId: item.modelId,
        },
      };
      const fakeEntry: ModelEntry = {
        key: item.modelConfigId,
        name: item.name,
        modelId: item.modelId,
        kind: item.category,
        traits: [],
      };
      void persistModelSettings(
        fakeEntry,
        nextSettings,
        nextEnabled
          ? t('v2.providers.models.enabledToast', { name: item.name })
          : t('v2.providers.models.disabledToast', { name: item.name }),
      ).catch(() => {});
    },
    [persistModelSettings, provider, t],
  );

  const copy = (text: string) => void copyText(text, t('v2.providers.copied'), t('v2.providers.copyFailed'));

  if (isLoadingProvider) return <LoadingState minHeight={400} />;
  if (error || !provider) {
    return (
      <Page>
        <EmptyState
          icon="error"
          shape="boom"
          title={error || t('providerProfile.errorNotFound')}
          action={
            <Button variant="tonal" href="/providers">
              {t('providerProfile.backToProviders')}
            </Button>
          }
        />
      </Page>
    );
  }

  if (provider.type === 'RemixRunner') return <Navigate to="/connected-apps?tab=runners" replace />;

  const ready = providerHasCredentials(provider);
  const editHref = `/provider/${provider.id}/edit`;
  const projects = projectCount(provider);
  const jobs = activeJobCount(provider);
  const reachableCount = entries.filter((entry) => entry.reach === 'yes').length;
  const checkedCount = entries.filter((entry) => entry.reach).length;
  const summary = isStatic
    ? t('v2.providers.models.builtIn')
    : checking
      ? t('v2.providers.models.checking')
      : canCheck && reachable && checkedCount > 0
        ? t('v2.providers.models.checked', { reachable: reachableCount, total: checkedCount })
        : '';
  const usage = projects > 0 || jobs > 0 ? t('providers.deleteDialog.usageWarning', { projectCount: projects, jobCount: jobs }) : '';

  return (
    <Page className="v2-provider-page v2-provider-profile" density="compact">
      <ProviderHero
        type={provider.type}
        backLink={{ to: '/providers', label: t('providers.title') }}
        kicker={
          compact ? (
            <>
              {serviceMeta(provider.type).label}
              <span className="v2-provider-hero__since" title={formatDateTime(provider.createdAt)}>
                {' · '}
                {t('v2.providers.added')} {relativeTime(provider.createdAt, i18n.language)}
              </span>
            </>
          ) : undefined
        }
        title={provider.name}
        subtitle={
          provider.apiUrl && (
            <span className="v2-provider-hero__host" title={provider.apiUrl}>
              <Icon name="public" size={16} aria-hidden />
              {urlHost(provider.apiUrl)}
            </span>
          )
        }
        badges={
          ready ? (
            <StatusPill tone="success" icon="verified">
              {provider.type === 'KlingAI' ? t('providerProfile.credentialsStored') : t('providerProfile.keyStored')}
            </StatusPill>
          ) : (
            <StatusPill tone="warning" icon="key_off">
              {provider.type === 'KlingAI' ? t('providerProfile.missingCredentials') : t('providerProfile.noKey')}
            </StatusPill>
          )
        }
        actions={
          <>
            {requiresDeploymentId && ready && (
              <Button variant="tonal" icon="sync" loading={syncing} onClick={() => void handleSyncDeployments()}>
                {t('v2.providers.models.syncDeployments')}
              </Button>
            )}
            {(provider.type === 'BytePlus' || provider.type === 'APIMart') && (
              <Button variant="tonal" icon="layers" href={`/provider/${provider.id}/custom-models`}>
                {t('providerProfile.customModels')}
              </Button>
            )}
            <Button variant="filled" icon={ready ? 'edit' : 'key'} href={editHref} emphasized>
              {ready ? t('providerProfile.edit') : t('v2.providers.addKey')}
            </Button>
            <ActionMenu
              label={t('v2.providers.actionsFor', { name: provider.name })}
              size="md"
              items={[
                { key: 'rename', icon: 'drive_file_rename_outline', label: t('v2.providers.rename'), onSelect: () => setRenaming(true) },
                { key: 'queue', icon: 'monitoring', label: t('sidebar.queueMonitor'), href: QUEUE_HREF },
                { key: 'copy-id', icon: 'fingerprint', label: t('v2.providers.copyId'), onSelect: () => copy(provider.id) },
                { key: 'delete', icon: 'delete', label: t('providers.deleteDialog.confirm'), danger: true, divider: true, onSelect: () => setConfirmDelete(true) },
              ]}
            />
          </>
        }
        stats={
          <ul className="v2-provider-hero__stats">
            <li className="v2-provider-hero__stat v2-provider-hero__stat--parallel">
              <span className="v2-provider-hero__stat-label">{t('v2.providers.parallel')}</span>
              <ParallelStepper
                value={provider.concurrency || 1}
                name={provider.name}
                onChange={(value) => {
                  const concurrency = clampParallel(value);
                  setProvider({ ...provider, concurrency });
                  scheduleParallel(provider, concurrency);
                }}
              />
            </li>
            <li className="v2-provider-hero__stat">
              <span className="v2-provider-hero__stat-label">{t('v2.providers.projects')}</span>
              <strong>{projects.toLocaleString(uiLocale())}</strong>
            </li>
            <li className="v2-provider-hero__stat" data-active={jobs > 0 ? '' : undefined}>
              <span className="v2-provider-hero__stat-label">{t('v2.providers.running')}</span>
              <strong>
                {jobs > 0 && <span className="v2-provider__pulse" aria-hidden />}
                {jobs.toLocaleString(uiLocale())}
              </strong>
            </li>
            <li className="v2-provider-hero__stat">
              <span className="v2-provider-hero__stat-label">{t('providerProfile.models')}</span>
              <strong>
                {provider.type === 'Civitai'
                  ? t('v2.providers.catalog')
                  : enabledCount !== totalCatalogCount
                    ? `${enabledCount.toLocaleString(uiLocale())} / ${totalCatalogCount.toLocaleString(uiLocale())}`
                    : entries.length.toLocaleString(uiLocale())}
              </strong>
            </li>
            {!compact && (
              <li className="v2-provider-hero__stat" title={formatDateTime(provider.createdAt)}>
                <span className="v2-provider-hero__stat-label">{t('v2.providers.added')}</span>
                <strong className="v2-provider-hero__stat-text">{relativeTime(provider.createdAt, i18n.language)}</strong>
              </li>
            )}
          </ul>
        }
      />

      <section className="v2-list-pane v2-provider-models" data-variant="surface" aria-label={t('providerProfile.supportedModels')}>
        {entries.length > 0 && (
          <ListBar
            lead={
              <SectionNav<View>
                scope="provider-models"
                label={t('v2.providers.kindsLabel')}
                value={view}
                onChange={(next) => update({ kind: next })}
                items={VIEWS.filter((value) => value === 'all' || entries.some((entry) => entry.kind === value)).map((value) => ({
                  value,
                  label: t(`v2.providers.kinds.${value}`),
                  icon: VIEW_ICONS[value],
                  count: counts[value],
                }))}
              />
            }
            fitKey={view}
            refreshing={checking}
            summary={summary || undefined}
            tools={
              <>
                <ListSearch value={q} onChange={setSearch} label={t('v2.providers.models.search')} />
                {canCheck && <IconButton icon="refresh" size="sm" label={t('v2.providers.models.recheck')} tooltip disabled={checking} onClick={() => void checkModels()} />}
              </>
            }
          />
        )}

        {isOpenRouter && (
          <div className="v2-openrouter-search">
            <div className="v2-openrouter-search__bar">
              <TextField
                variant="outlined"
                leadingIcon="search"
                label={t('v2.providers.models.openRouterSearchLabel')}
                placeholder={t('v2.providers.models.openRouterSearchPlaceholder')}
                value={orQuery}
                onValueChange={setOrQuery}
                trailingIcon={
                  orQuery ? (
                    <IconButton icon="close" size="xs" label={t('v2.project.clearFilters')} onClick={() => setOrQuery('')} />
                  ) : undefined
                }
                fullWidth
              />
              <IconButton
                icon="sync"
                size="sm"
                label={t('v2.providers.models.openRouterRefresh')}
                tooltip
                disabled={orLoading}
                onClick={() => void loadOpenRouterCatalog(true)}
              />
            </div>
            <div className="v2-openrouter-search__chips">
              {OPENROUTER_QUICK_CHIPS.map((chip) => (
                <button
                  key={chip}
                  type="button"
                  className="v2-openrouter-chip m3-focus-ring"
                  data-active={orQuery.trim().toLowerCase() === chip.toLowerCase() ? '' : undefined}
                  onClick={() => setOrQuery((prev) => (prev.trim().toLowerCase() === chip.toLowerCase() ? '' : chip))}
                >
                  {chip}
                </button>
              ))}
              {orLive && (
                <span className="v2-openrouter-search__meta">
                  {t('v2.providers.models.openRouterLiveBadge', { count: orCatalog.filter((c) => c.liveMatched).length })}
                </span>
              )}
            </div>
            {orQuery.trim() && (
              <div className="v2-openrouter-search__results">
                {orLoading && orCatalog.length === 0 ? (
                  <div className="v2-openrouter-search__empty">
                    <LoadingIndicator />
                  </div>
                ) : orSearchResults.length === 0 ? (
                  <Text variant="body-small" className="v2-openrouter-search__empty">
                    {t('v2.providers.models.openRouterNoResults', { query: orQuery.trim() })}
                  </Text>
                ) : (
                  <ul className="v2-openrouter-results-list">
                    {orSearchResults.map((item) => {
                      const alreadyEnabled = isProviderModelEnabled('OpenRouter', item.modelConfigId, provider.modelSettings);
                      return (
                        <li key={item.modelConfigId} className="v2-openrouter-result">
                          <KindBadge kind={item.category} size={32} tone="solid" />
                          <span className="v2-openrouter-result__body">
                            <span className="v2-model-row__name-line">
                              <Text as="span" variant="title-small" emphasized className="v2-model-row__name">
                                {item.name}
                              </Text>
                              {item.liveMatched && <span className="v2-openrouter-live-pill">{t('v2.providers.models.openRouterMatched')}</span>}
                              {item.isFree && <span className="v2-model-row__custom">Free</span>}
                            </span>
                            <span className="v2-model-row__traits">
                              <span className="font-mono">{item.modelId}</span>
                              {item.contextLength ? `  ·  ${Math.round(item.contextLength / 1000)}K ctx` : ''}
                              {item.supportsTools ? '  ·  Tools' : ''}
                              {item.supportsVision ? '  ·  Vision' : ''}
                            </span>
                          </span>
                          {compact ? (
                            <IconButton
                              icon={alreadyEnabled ? 'check' : 'add'}
                              variant={alreadyEnabled ? 'tonal' : 'filled'}
                              size="xs"
                              label={`${alreadyEnabled ? t('v2.providers.models.openRouterAdded') : t('v2.providers.models.openRouterAdd')}: ${item.name}`}
                              disabled={togglingKey === item.modelConfigId}
                              onClick={() => handleToggleOpenRouterItem(item, !alreadyEnabled)}
                            />
                          ) : (
                            <Button
                              variant={alreadyEnabled ? 'tonal' : 'filled'}
                              size="xs"
                              icon={alreadyEnabled ? 'check' : 'add'}
                              disabled={togglingKey === item.modelConfigId}
                              onClick={() => handleToggleOpenRouterItem(item, !alreadyEnabled)}
                            >
                              {alreadyEnabled ? t('v2.providers.models.openRouterAdded') : t('v2.providers.models.openRouterAdd')}
                            </Button>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            )}
          </div>
        )}
        {requiresDeploymentId && (
          <div className="v2-notice v2-provider-models__notice" data-tone={enabledCount === 0 ? 'warning' : undefined}>
            <Icon name="deployed_code" />
            <Text variant="body-medium" className="flex-1">
              {t('v2.providers.models.manualActivationNotice')}
            </Text>
            {ready ? (
              <Button variant="tonal" size="xs" icon="sync" loading={syncing} onClick={() => void handleSyncDeployments()}>
                {t('v2.providers.models.syncDeployments')}
              </Button>
            ) : (
              <Button variant="tonal" size="xs" icon="key" href={editHref}>
                {t('v2.providers.addKey')}
              </Button>
            )}
          </div>
        )}
        {requiresDeploymentId && syncResult && syncResult.unmatched.length > 0 && (
          <div className="v2-notice v2-provider-models__notice v2-unmatched-deployments">
            <Icon name="help" />
            <div className="flex-1">
              <Text variant="body-medium">
                {t('v2.providers.models.unmatchedDeploymentsNotice', { count: syncResult.unmatched.length })}
              </Text>
              <div className="v2-unmatched-deployments__chips">
                {syncResult.unmatched.map((item) => (
                  <button
                    key={item.deploymentId}
                    type="button"
                    className="v2-model-row__id m3-focus-ring"
                    title={t('v2.providers.models.copyId')}
                    onClick={() => copy(item.deploymentId)}
                  >
                    <span>
                      {item.deploymentId}
                      {item.baseModel && item.baseModel !== item.deploymentId ? ` (${item.baseModel})` : ''}
                    </span>
                    <Icon name="content_copy" size={14} aria-hidden />
                  </button>
                ))}
              </div>
            </div>
            <IconButton icon="close" size="xs" label={t('v2.providers.models.dismissNotice')} onClick={() => setSyncResult(null)} />
          </div>
        )}
        {!provider.hasKey && !isStatic && (
          <div className="v2-notice v2-provider-models__notice" data-tone="warning">
            <Icon name="key_off" />
            <Text variant="body-medium" className="flex-1">
              {t('providerProfile.addKeyToFetch')}
            </Text>
            <Button variant="tonal" size="xs" icon="key" href={editHref}>
              {t('v2.providers.addKey')}
            </Button>
          </div>
        )}
        {modelsError && (() => {
          const parsed = formatModelsError(modelsError);
          return (
            <div className="v2-pane-inset">
              <ErrorState
                message={
                  parsed.detail ? (
                    <>
                      <span>{parsed.summary}</span>
                      <details className="v2-error-details">
                        <summary>{t('v2.providers.models.errorDetails')}</summary>
                        <pre className="v2-code-block font-mono">{parsed.detail}</pre>
                      </details>
                    </>
                  ) : (
                    parsed.summary
                  )
                }
                onRetry={() => void checkModels()}
                retryLabel={t('v2.providers.retry')}
              />
            </div>
          );
        })()}

        {entries.length === 0 ? (
          <div className="v2-notice v2-provider-models__notice">
            <Icon name={isOpenRouter ? 'search' : 'info'} />
            <Text variant="body-medium">
              {provider.type === 'Civitai'
                ? t('providerForm.civitaiModelsNote')
                : isOpenRouter
                  ? t('v2.providers.models.openRouterEmptyHint')
                  : t('providerProfile.noModels')}
            </Text>
          </div>
        ) : shown.length === 0 ? (
          <EmptyState
            className="v2-pane-empty"
            shape="puffy"
            icon="search_off"
            title={t('v2.providers.models.noMatches')}
            action={
              <Button variant="tonal" icon="filter_alt_off" onClick={() => update({ q: null, kind: null })}>
                {t('v2.project.clearFilters')}
              </Button>
            }
          />
        ) : (
          <div className="v2-provider-models__body">
            <ModelRows
              models={shown}
              onCopy={copy}
              onToggle={handleToggleModel}
              onEditDeployment={requiresDeploymentId ? handleEditDeployment : undefined}
              togglingKey={togglingKey}
            />
          </div>
        )}
      </section>

      <ConfirmDialog
        open={confirmDelete}
        tone="danger"
        icon="delete"
        title={t('v2.providers.confirmDeleteOne', { name: provider.name })}
        message={`${t('providers.deleteDialog.message', { name: provider.name })}${usage}`}
        confirmLabel={t('providers.deleteDialog.confirm')}
        onClose={() => setConfirmDelete(false)}
        onConfirm={async () => {
          try {
            await deleteProvider(provider.id);
            toast.success(t('v2.providers.deleted', { name: provider.name }));
            goBackTo('/providers');
          } catch (err) {
            toast.error(errorText(err, t('providers.errors.delete')));
          }
        }}
      />

      <PromptDialog
        open={deploymentDialog !== null}
        icon="deployed_code"
        title={
          deploymentDialog?.mode === 'edit'
            ? t('v2.providers.models.editDeploymentTitle', { name: deploymentDialog.entry.name })
            : t('v2.providers.models.enableDeploymentTitle', { name: deploymentDialog?.entry.name ?? '' })
        }
        description={t('v2.providers.models.deploymentDescription')}
        label={t('v2.providers.models.deploymentIdLabel')}
        initialValue={deploymentDialog ? deploymentDialog.entry.deploymentId || deploymentDialog.entry.modelId : ''}
        placeholder={deploymentDialog?.entry.modelId ?? ''}
        confirmLabel={deploymentDialog?.mode === 'edit' ? t('v2.providers.models.saveDeployment') : t('v2.providers.models.enableAndSave')}
        maxLength={200}
        onClose={() => setDeploymentDialog(null)}
        onConfirm={async (value) => {
          if (!deploymentDialog || !provider) return;
          const deploymentId = value.trim();
          if (!deploymentId) return;
          const { entry, mode } = deploymentDialog;
          const nextSettings: ProviderModelSettings = {
            ...(provider.modelSettings ?? {}),
            [entry.key]: { enabled: true, deploymentId },
          };
          await persistModelSettings(
            entry,
            nextSettings,
            mode === 'edit'
              ? t('v2.providers.models.deploymentSaved', { name: entry.name })
              : t('v2.providers.models.enabledToast', { name: entry.name }),
          );
        }}
      />

      <PromptDialog
        open={renaming}
        icon="drive_file_rename_outline"
        title={t('v2.providers.renameTitle')}
        label={t('providerForm.nameLabel')}
        initialValue={provider.name}
        placeholder={t('providerForm.namePlaceholder')}
        confirmLabel={t('v2.providers.rename')}
        maxLength={120}
        onClose={() => setRenaming(false)}
        onConfirm={async (value) => {
          const name = value.trim();
          if (name === provider.name) return;
          try {
            await updateProvider(provider.id, { name });
            setProvider({ ...provider, name });
            toast.success(t('v2.providers.renamed', { name }));
          } catch (err) {
            toast.error(errorText(err, t('v2.providers.saveFailed')));
            throw err;
          }
        }}
      />
    </Page>
  );
}
