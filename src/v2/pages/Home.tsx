import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate } from 'react-router-dom';
import { deleteProject, fetchAssistantProviders, fetchCampaigns, fetchLibraries, fetchProjects, restoreTrashedProjects } from '../../api';
import { useLiveRefresh } from '../../hooks/useLiveRefresh';
import { filterEnabledAssistantProviders, getCachedAssistantSettings, loadAssistantSettings, normalizeAssistantProviderSelection, rememberAssistantModel, saveAssistantSettings } from '../../lib/assistant-provider-settings';
import { Button, Icon, IconButton, Shape, Text } from '../../m3';
import type { Library, Project, Provider } from '../../types';
import type { AttachedImage, BoundContext } from '../components/assistant/Composer';
import { AssistantHero } from '../components/assistant/Hero';
import { useAutoModeConfirm } from '../components/assistant/useAutoModeConfirm';
import { CampaignCard, LibraryCard, ProjectCard } from '../components/EntityCards';
import { useProjectActions } from '../components/project/useProjectActions';
import { ProjectFormDialog } from '../components/ProjectFormDialog';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { EmptyState, LoadingState, Page } from '../ui/Page';
import { useToast } from '../ui/useToast';

type CampaignSummary = Parameters<typeof CampaignCard>[0]['campaign'];

function Shelf({ title, icon, to, onAdd, addLabel, children, empty }: { title: string; icon: string; to: string; onAdd: () => void; addLabel: string; children: ReactNode[]; empty: string }) {
  return (
    <section className="v2-shelf">
      <div className="v2-shelf__head">
        <Link to={to} className="v2-shelf__title m3-focus-ring">
          <Icon name={icon} className="text-primary" />
          <Text as="span" variant="title-large" emphasized>
            {title}
          </Text>
          <Icon name="chevron_right" className="v2-shelf__chevron" />
        </Link>
        <IconButton icon="add" label={addLabel} tooltip variant="tonal" onClick={onAdd} />
      </div>
      {children.length > 0 ? <div className="v2-shelf__row">{children}</div> : <EmptyState size="inline" title={empty} icon={icon} />}
    </section>
  );
}

export function Home() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const toast = useToast();
  const [projects, setProjects] = useState<Project[]>([]);
  const [libraries, setLibraries] = useState<Library[]>([]);
  const [campaigns, setCampaigns] = useState<CampaignSummary[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [deleteTarget, setDeleteTarget] = useState<Project | null>(null);
  const [projectForm, setProjectForm] = useState<{ copyFromId?: string } | null>(null);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [selectedProviderId, setSelectedProviderId] = useState(() => getCachedAssistantSettings()?.lastProviderId || '');
  const [selectedModelId, setSelectedModelId] = useState(() => getCachedAssistantSettings()?.lastModelId || '');
  // Same composer modes as the assistant page, remembered in the account
  // settings and handed over with the first message.
  const [multiAgentMode, setMultiAgentMode] = useState(() => getCachedAssistantSettings()?.multiAgentEnabled ?? false);
  const [webSearchMode, setWebSearchMode] = useState(() => getCachedAssistantSettings()?.webSearchEnabled ?? false);
  const [autoMode, setAutoMode] = useState(() => getCachedAssistantSettings()?.autoModeEnabled ?? false);
  const handleChangeAutoMode = (enabled: boolean) => {
    setAutoMode(enabled);
    void saveAssistantSettings({ autoModeEnabled: enabled }).catch(() => {});
  };
  const { requestAutoMode, confirmDialog: autoModeConfirmDialog } = useAutoModeConfirm(handleChangeAutoMode);
  const handleToggleMultiAgentMode = (enabled: boolean) => {
    setMultiAgentMode(enabled);
    void saveAssistantSettings({ multiAgentEnabled: enabled }).catch(() => {});
  };
  const handleToggleWebSearchMode = (enabled: boolean) => {
    setWebSearchMode(enabled);
    void saveAssistantSettings({ webSearchEnabled: enabled }).catch(() => {});
  };

  useEffect(() => {
    rememberAssistantModel(selectedProviderId, selectedModelId);
  }, [selectedProviderId, selectedModelId]);

  useEffect(() => {
    let mounted = true;
    (async () => {
      setIsLoading(true);
      try {
        const [projRes, libRes, provRes, campRes] = await Promise.all([
          fetchProjects(1, 8, undefined, 'active'),
          fetchLibraries(1, 8),
          fetchAssistantProviders(),
          fetchCampaigns({ pageSize: 8 }).catch(() => []),
        ]);
        const settings = await loadAssistantSettings();
        if (!mounted) return;
        const enabled = filterEnabledAssistantProviders(provRes.providers, settings.enabledProviderIds);
        setMultiAgentMode(settings.multiAgentEnabled);
        setWebSearchMode(settings.webSearchEnabled);
        setAutoMode(settings.autoModeEnabled);
        setProjects(projRes.items);
        setLibraries(libRes.items);
        setProviders(enabled);
        setCampaigns(Array.isArray(campRes) ? (campRes as CampaignSummary[]).slice(0, 8) : []);
        const normalized = normalizeAssistantProviderSelection(enabled, settings.lastProviderId || '', settings.lastModelId || '');
        setSelectedProviderId(normalized.providerId);
        setSelectedModelId(normalized.modelId);
      } catch (err) {
        console.error('Failed to load home data:', err);
      } finally {
        if (mounted) setIsLoading(false);
      }
    })();
    return () => {
      mounted = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loadProjects = async () => {
    try {
      setProjects((await fetchProjects(1, 8, undefined, 'active')).items);
    } catch (err) {
      console.error('Failed to reload projects:', err);
    }
  };

  const projectActions = useProjectActions(loadProjects);

  useLiveRefresh(
    () => true,
    async (events) => {
      const changed = new Set(events.map((event) => event.resource));
      const all = events.length === 0;
      await Promise.all([
        (all || changed.has('project')) && loadProjects(),
        (all || changed.has('library')) &&
          fetchLibraries(1, 8)
            .then((res) => setLibraries(res.items))
            .catch((err) => console.error('Failed to reload libraries:', err)),
        (all || changed.has('campaign') || changed.has('post')) &&
          fetchCampaigns({ pageSize: 8 })
            .then((res) => setCampaigns(Array.isArray(res) ? (res as CampaignSummary[]).slice(0, 8) : []))
            .catch((err) => console.error('Failed to reload campaigns:', err)),
      ]);
    },
  );

  const startChat = (context: BoundContext) => {
    localStorage.removeItem('assistant_last_conversation');
    navigate('/assistant', { state: { draftBoundContexts: [context] } });
  };

  const handleStartChat = (text: string, contexts: BoundContext[], images: AttachedImage[]) => {
    const trimmed = text.trim();
    if (!trimmed && contexts.length === 0 && images.length === 0) return;
    localStorage.removeItem('assistant_last_conversation');
    navigate('/assistant', {
      state: {
        initialMessage: trimmed,
        providerId: selectedProviderId,
        modelId: selectedModelId,
        boundContexts: contexts,
        attachedImages: images,
        multiAgentMode,
        webSearchMode,
        autoMode,
      },
    });
  };

  return (
    <Page className="v2-home" width="full">
      {!isLoading && providers.length === 0 && (
        <section className="v2-setup-banner">
          <span className="v2-setup-banner__art" aria-hidden>
            <Shape name="sunny" size={72} />
            <span className="material-symbols-outlined">auto_awesome</span>
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <Text as="h2" variant="title-large" emphasized>
              {t('dashboard.setupNoticeTitle')}
            </Text>
            <Text variant="body-medium">{t('dashboard.setupNoticeDescription')}</Text>
          </div>
          <Button variant="filled" icon="add" href="/provider/new" emphasized>
            {t('dashboard.setupNoticeButton')}
          </Button>
        </section>
      )}

      <section className="v2-home__hero">
        <AssistantHero
          selectedProviderId={selectedProviderId}
          setSelectedProviderId={setSelectedProviderId}
          selectedModelId={selectedModelId}
          setSelectedModelId={setSelectedModelId}
          providers={providers}
          isSending={false}
          multiAgentMode={multiAgentMode}
          onToggleMultiAgentMode={handleToggleMultiAgentMode}
          webSearchMode={webSearchMode}
          onToggleWebSearchMode={handleToggleWebSearchMode}
          autoMode={autoMode}
          onChangeAutoMode={requestAutoMode}
          onSend={handleStartChat}
          placeholder={t('assistant.typePlaceholder', 'Type a message...')}
        />
        {autoModeConfirmDialog}
      </section>

      {isLoading ? (
        <LoadingState />
      ) : (
        <div className="flex flex-col gap-8">
          <Shelf title={t('dashboard.recentProjects')} icon="schedule" to="/projects" onAdd={() => setProjectForm({})} addLabel={t('dashboard.newProject')} empty={t('dashboard.noProjects')}>
            {projects.map((project) => (
              <div key={project.id} className="v2-shelf__item min-w-0">
                <ProjectCard
                  project={project}
                  actions={projectActions}
                  onStartAssistantChat={(p) => startChat({ id: p.id, name: p.name, type: 'project', subType: p.type || 'image' })}
                  onOpenGroup={(groupId) => navigate(`/projects?${new URLSearchParams({ group: groupId, status: 'all' })}`)}
                  onDuplicate={(p) => setProjectForm({ copyFromId: p.id })}
                  onDelete={setDeleteTarget}
                />
              </div>
            ))}
          </Shelf>
          <Shelf title={t('dashboard.libraries')} icon="grid_view" to="/libraries" onAdd={() => navigate('/library/new')} addLabel={t('dashboard.newLibrary')} empty={t('dashboard.noLibraries')}>
            {libraries.map((library) => (
              <div key={library.id} className="v2-shelf__item min-w-0">
                <LibraryCard library={library} onStartAssistantChat={(l) => startChat({ id: l.id, name: l.name, type: 'library', subType: l.type || 'text' })} />
              </div>
            ))}
          </Shelf>
          <Shelf title={t('sidebar.campaigns', 'Campaigns')} icon="campaign" to="/campaigns" onAdd={() => navigate('/campaigns/new')} addLabel={t('v2.campaigns.newCampaign', 'New Campaign')} empty={t('v2.campaigns.noCampaigns', 'No campaigns yet.')}>
            {campaigns.map((campaign) => (
              <div key={campaign.id} className="v2-shelf__item min-w-0">
                <CampaignCard campaign={campaign} />
              </div>
            ))}
          </Shelf>
        </div>
      )}

      {projectActions.dialogs}
      {projectForm && (
        <ProjectFormDialog
          copyFromId={projectForm.copyFromId}
          onClose={() => setProjectForm(null)}
          onSaved={(saved) => {
            setProjectForm(null);
            navigate(`/project/${saved.id}`);
          }}
        />
      )}
      <ConfirmDialog
        open={!!deleteTarget}
        tone="danger"
        title={t('projectViewer.confirm.deleteProject.title', { defaultValue: 'Delete Project' })}
        message={t('projectViewer.confirm.deleteProject.message', { name: deleteTarget?.name })}
        confirmLabel={t('projectViewer.common.delete', { defaultValue: 'Delete' })}
        onConfirm={async () => {
          if (!deleteTarget) return;
          const target = deleteTarget;
          try {
            await deleteProject(target.id);
            await loadProjects();
          } catch (err) {
            console.error('Failed to delete project:', err);
            throw err;
          }
          // Deleting puts the project in the recycle bin; Undo takes it straight back out.
          const undo = async () => {
            try {
              await restoreTrashedProjects([target.id]);
              await loadProjects();
              toast.success(t('v2.projectList.restoreSuccess', { name: target.name }));
            } catch (err) {
              toast.error(t('v2.projectList.restoreFailed'));
              console.error('Failed to restore project:', err);
            }
          };
          toast.success(t('v2.projectList.deleteSuccess', { name: target.name }), { action: { label: t('v2.trash.undo'), onClick: () => void undo() } });
        }}
        onClose={() => setDeleteTarget(null)}
      />
    </Page>
  );
}
