import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import {
  deleteProject,
  deleteProjectGroup,
  fetchProjectGroup,
  fetchProjectGroups,
  fetchProjects,
  restoreTrashedProjects,
  startProjectBundleExport,
  updateProject,
} from '../../api';
import { Button, Tab, TabGroup, TabPanel, Tabs } from '../../m3';
import type { Project, ProjectGroup } from '../../types';
import { ProjectCard } from '../components/EntityCards';
import { ProjectFormDialog } from '../components/ProjectFormDialog';
import { GroupCard } from '../components/projects/GroupCard';
import { GroupFormDialog } from '../components/projects/GroupFormDialog';
import { MoveToGroupDialog } from '../components/projects/MoveToGroupDialog';
import { ProjectsHero } from '../components/projects/ProjectsHero';
import { useAction } from '../lib/useAction';
import { useAssistantChat } from '../lib/useAssistantChat';
import { useAsyncData } from '../lib/useAsyncData';
import { CARD_PAGE_SIZES, useListParams } from '../lib/useListParams';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { SectionNav } from '../ui/ListBar';
import { ListPane } from '../ui/ListPane';
import { ListSearch } from '../ui/ListSearch';
import { Page } from '../ui/Page';
import { FilterChip } from '../ui/ResultFilters';
import { CardGrid, MobileFab } from '../ui/Toolbar';
import { useToast } from '../ui/useToast';

type ViewMode = 'projects' | 'groups';
const VIEWS: readonly ViewMode[] = ['projects', 'groups'];
type StatusFilter = 'active' | 'archived' | 'all';
const STATUSES: readonly StatusFilter[] = ['active', 'all', 'archived'];
const STATUS_ICONS: Record<StatusFilter, string> = { active: 'play_circle', all: 'apps', archived: 'inventory_2' };

export function Projects() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const toast = useToast();
  const startChat = useAssistantChat();
  const action = useAction();
  const list = useListParams({
    pageSize: 24,
    pageSizes: CARD_PAGE_SIZES,
    defaults: { view: 'projects', status: 'active' },
  });
  const view = list.oneOf('view', VIEWS);
  const status = list.oneOf('status', STATUSES);
  const groupFilter = list.get('group') || undefined;
  const size = list.pageSize === 'all' ? 24 : list.pageSize;

  const [deleteTarget, setDeleteTarget] = useState<Project | null>(null);
  const [exportTarget, setExportTarget] = useState<Project | null>(null);
  const [moveTarget, setMoveTarget] = useState<Project | null>(null);
  const [projectForm, setProjectForm] = useState<{ copyFromId?: string; defaultGroupId?: string } | null>(null);
  const [groupForm, setGroupForm] = useState<{ groupId?: string } | null>(null);
  const [disbandTarget, setDisbandTarget] = useState<ProjectGroup | null>(null);
  const [activeGroup, setActiveGroup] = useState<ProjectGroup | null>(null);

  const projects = useAsyncData(
    () => fetchProjects(list.page, size, list.q, status, false, false, groupFilter),
    [list.page, size, list.q, status, groupFilter],
    {
      enabled: view === 'projects',
      live: (event) => event.resource === 'project' || event.resource === 'project_group',
    },
  );

  const groups = useAsyncData(
    () => fetchProjectGroups(list.page, size, list.q),
    [list.page, size, list.q],
    {
      enabled: view === 'groups',
      live: (event) => event.resource === 'project_group' || event.resource === 'project',
    },
  );

  // Load the filtered group's label; clear the filter cleanly if the group was deleted elsewhere.
  useEffect(() => {
    if (!groupFilter || groupFilter === 'none') {
      setActiveGroup(null);
      return;
    }
    let cancelled = false;
    fetchProjectGroup(groupFilter)
      .then((group) => {
        if (!cancelled) setActiveGroup(group);
      })
      .catch(() => {
        if (cancelled) return;
        setActiveGroup(null);
        toast.info(t('v2.projectGroups.notFoundCleared'));
        list.set({ group: undefined });
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groupFilter]);

  // Also recover gracefully if the list request itself returns group_not_found.
  useEffect(() => {
    if (view === 'projects' && groupFilter && groupFilter !== 'none' && projects.error && /not found/i.test(projects.error.message)) {
      list.set({ group: undefined });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, groupFilter, projects.error]);

  const items = projects.data?.items ?? [];
  const total = projects.data?.total ?? 0;
  const groupItems = groups.data?.items ?? [];
  const groupTotal = groups.data?.total ?? 0;

  const switchView = (next: ViewMode) => {
    if (next === view) return;
    // Reset search and page when switching between entities so group queries never leak into projects.
    list.set({ view: next, q: undefined, page: undefined });
  };

  const openGroup = (groupId: string) => {
    list.set({ view: 'projects', group: groupId, status: 'all', q: undefined, page: undefined });
  };

  const toggleArchive = (project: Project) => {
    const next = project.status === 'archived' ? 'active' : 'archived';
    void action.run(
      async () => {
        await updateProject(project.id, { status: next });
        await projects.reload(true);
      },
      { key: project.id, success: next === 'archived' ? t('projects.archivedToast', { name: project.name }) : t('projects.unarchivedToast', { name: project.name }), error: t('projects.archiveFailed') },
    );
  };

  const exportBundle = (project: Project) =>
    action.run(() => startProjectBundleExport(project.id, `${project.name}_Project`), {
      key: `export:${project.id}`,
      success: t('projects.exportBundle.queued', { name: project.name }),
      successOptions: { action: { label: t('sidebar.exports'), onClick: () => navigate('/exports') } },
      error: t('projects.exportBundle.failed'),
    });

  const tabs = (
    <Tabs value={view} onChange={(next) => switchView(next as ViewMode)} aria-label={t('projects.title')}>
      <Tab value="projects" icon="play_circle" inlineIcon label={t('projects.title')} />
      <Tab value="groups" icon="folder" inlineIcon label={t('v2.projectGroups.tabLabel')} />
    </Tabs>
  );

  const filterRow =
    view === 'projects' && groupFilter ? (
      <div className="flex flex-wrap items-center gap-2 pt-1">
        <FilterChip
          icon="folder"
          label={groupFilter === 'none' ? t('v2.projectGroups.ungrouped') : activeGroup?.name || groupFilter}
          removeLabel={t('v2.projectGroups.clearGroupFilter')}
          onRemove={() => list.set({ group: undefined })}
        />
      </div>
    ) : undefined;

  const newProjectDefaultGroup = groupFilter && groupFilter !== 'none' ? groupFilter : undefined;

  return (
    <Page className="v2-projects">
      <ProjectsHero
        actions={
          view === 'groups' ? (
            <Button variant="filled" icon="create_new_folder" emphasized className="v2-hide-mobile" onClick={() => setGroupForm({})}>
              {t('v2.projectGroups.newGroup')}
            </Button>
          ) : (
            <>
              <Button variant="filled" icon="add" emphasized className="v2-hide-mobile" onClick={() => setProjectForm({ defaultGroupId: newProjectDefaultGroup })}>
                {t('projects.newProject')}
              </Button>
              <Button variant="tonal" icon="unarchive" href="/projects/import">
                {t('projectImports.selectFile')}
              </Button>
              <Button variant="tonal" icon="monitor_heart" href="/projects/queues">
                {t('sidebar.queueMonitor')}
              </Button>
            </>
          )
        }
      />

      <TabGroup value={view}>
        {view === 'projects' ? (
          <ListPane
            variant="flush"
            label={t('projects.title')}
            top={tabs}
            panel={(content) => (
              <TabPanel value="projects" className="v2-list-pane__panel" tabIndex={-1}>
                {content}
              </TabPanel>
            )}
            lead={
              <SectionNav<StatusFilter>
                scope="projects"
                label={t('projects.title')}
                value={status}
                onChange={(next) => list.set({ status: next })}
                items={STATUSES.map((value) => ({ value, label: t(`projects.statusFilter.${value}`), icon: STATUS_ICONS[value], count: value === status ? total : 0 }))}
              />
            }
            fitKey={`${status}:${groupFilter ?? ''}`}
            tools={<ListSearch value={list.q} onChange={list.setQuery} label={t('projects.searchPlaceholder')} />}
            below={filterRow}
            loading={projects.loading}
            refreshing={projects.refreshing}
            error={projects.error}
            onRetry={() => void projects.reload()}
            count={items.length}
            filtered={list.q !== '' || Boolean(groupFilter)}
            onClearFilters={() => list.set({ q: undefined, group: undefined })}
            noMatches={
              groupFilter && groupFilter !== 'none' && list.q === ''
                ? {
                    icon: 'folder_open',
                    title: t('v2.projectGroups.emptyGroupTitle'),
                    description: t('v2.projectGroups.emptyGroupDesc'),
                    action: (
                      <div className="flex flex-wrap items-center justify-center gap-2">
                        <Button variant="filled" icon="add" onClick={() => setProjectForm({ defaultGroupId: groupFilter })}>
                          {t('v2.projectGroups.newProjectInGroup')}
                        </Button>
                        <Button variant="tonal" icon="edit" onClick={() => setGroupForm({ groupId: groupFilter })}>
                          {t('v2.projectGroups.editAndManage')}
                        </Button>
                      </div>
                    ),
                  }
                : undefined
            }
            empty={{
              icon: 'play_circle',
              shape: 'clover-8',
              title: t('projects.noProjects.title'),
              description: t('projects.noProjects.description'),
              action:
                status === 'active' ? (
                  <Button variant="filled" icon="add" onClick={() => setProjectForm({ defaultGroupId: newProjectDefaultGroup })}>
                    {t('projects.newProject')}
                  </Button>
                ) : undefined,
            }}
            paging={{ page: list.page, pageSize: size, total, pages: projects.data?.pages, onPageChange: list.setPage, onPageSizeChange: list.setPageSize, pageSizes: CARD_PAGE_SIZES }}
          >
            <CardGrid>
              {items.map((project) => (
                <ProjectCard
                  key={project.id}
                  project={project}
                  isToggling={action.isBusy(project.id)}
                  isExporting={action.isBusy(`export:${project.id}`)}
                  onStartAssistantChat={(p) => startChat({ id: p.id, name: p.name, type: 'project', subType: p.type || 'image' })}
                  onToggleArchive={toggleArchive}
                  onMoveToGroup={setMoveTarget}
                  onOpenGroup={openGroup}
                  onDuplicate={(item) => setProjectForm({ copyFromId: item.id, defaultGroupId: item.groupId ?? undefined })}
                  onExportBundle={setExportTarget}
                  onDelete={setDeleteTarget}
                />
              ))}
            </CardGrid>
          </ListPane>
        ) : (
          <ListPane
            variant="flush"
            label={t('v2.projectGroups.tabLabel')}
            top={tabs}
            panel={(content) => (
              <TabPanel value="groups" className="v2-list-pane__panel" tabIndex={-1}>
                {content}
              </TabPanel>
            )}
            tools={<ListSearch value={list.q} onChange={list.setQuery} label={t('v2.projectGroups.searchGroups')} />}
            loading={groups.loading}
            refreshing={groups.refreshing}
            error={groups.error}
            onRetry={() => void groups.reload()}
            count={groupItems.length}
            filtered={list.q !== ''}
            onClearFilters={() => list.setQuery('')}
            empty={{
              icon: 'folder',
              shape: 'cookie-7',
              title: t('v2.projectGroups.emptyTitle'),
              description: t('v2.projectGroups.emptyDesc'),
              action: (
                <Button variant="filled" icon="create_new_folder" onClick={() => setGroupForm({})}>
                  {t('v2.projectGroups.newGroup')}
                </Button>
              ),
            }}
            paging={{ page: list.page, pageSize: size, total: groupTotal, pages: groups.data?.pages, onPageChange: list.setPage, onPageSizeChange: list.setPageSize, pageSizes: CARD_PAGE_SIZES }}
          >
            <CardGrid>
              {groupItems.map((group) => (
                <GroupCard
                  key={group.id}
                  group={group}
                  onOpen={(g) => openGroup(g.id)}
                  onEdit={(g) => setGroupForm({ groupId: g.id })}
                  onDelete={setDisbandTarget}
                />
              ))}
            </CardGrid>
          </ListPane>
        )}
      </TabGroup>

      <MobileFab
        icon={view === 'groups' ? 'create_new_folder' : 'add'}
        label={view === 'groups' ? t('v2.projectGroups.newGroup') : t('projects.newProject')}
        onClick={() => (view === 'groups' ? setGroupForm({}) : setProjectForm({ defaultGroupId: newProjectDefaultGroup }))}
      />

      {projectForm && (
        <ProjectFormDialog
          copyFromId={projectForm.copyFromId}
          defaultGroupId={projectForm.defaultGroupId}
          onClose={() => setProjectForm(null)}
          onSaved={(saved) => {
            setProjectForm(null);
            navigate(`/project/${saved.id}`);
          }}
        />
      )}
      {groupForm && (
        <GroupFormDialog
          groupId={groupForm.groupId}
          onClose={() => setGroupForm(null)}
          onSaved={() => {
            setGroupForm(null);
            void groups.reload(true);
            void projects.reload(true);
          }}
        />
      )}
      {moveTarget && (
        <MoveToGroupDialog
          project={moveTarget}
          onClose={() => setMoveTarget(null)}
          onMoved={() => {
            void projects.reload(true);
          }}
        />
      )}
      <ConfirmDialog
        open={!!disbandTarget}
        tone="danger"
        icon="folder_off"
        title={t('v2.projectGroups.disbandTitle')}
        message={t('v2.projectGroups.disbandMessage', { name: disbandTarget?.name, count: disbandTarget?.projectCount ?? 0 })}
        confirmLabel={t('v2.projectGroups.disband')}
        cancelLabel={t('projectViewer.common.cancel', { defaultValue: 'Cancel' })}
        onConfirm={async () => {
          if (!disbandTarget) return;
          const target = disbandTarget;
          await action.run(
            async () => {
              await deleteProjectGroup(target.id);
              await groups.reload(true);
            },
            { key: `group:${target.id}`, success: t('v2.projectGroups.disbanded', { name: target.name }), error: t('v2.projectGroups.disbandFailed'), rethrow: true },
          );
        }}
        onClose={() => setDisbandTarget(null)}
      />
      <ConfirmDialog
        open={!!exportTarget}
        icon="archive"
        title={t('projects.exportBundle.confirmTitle')}
        message={t('projects.exportBundle.confirmMessage', { name: exportTarget?.name })}
        confirmLabel={t('projects.exportBundle.confirm')}
        cancelLabel={t('projectViewer.common.cancel', { defaultValue: 'Cancel' })}
        onConfirm={async () => {
          if (exportTarget) await exportBundle(exportTarget);
        }}
        onClose={() => setExportTarget(null)}
      />
      <ConfirmDialog
        open={!!deleteTarget}
        tone="danger"
        title={t('projectViewer.confirm.deleteProject.title', { defaultValue: 'Delete Project' })}
        message={t('projectViewer.confirm.deleteProject.message', { name: deleteTarget?.name })}
        confirmLabel={t('projectViewer.common.delete', { defaultValue: 'Delete' })}
        cancelLabel={t('projectViewer.common.cancel', { defaultValue: 'Cancel' })}
        onConfirm={async () => {
          if (!deleteTarget) return;
          const target = deleteTarget;
          const undo = () =>
            void action.run(
              async () => {
                await restoreTrashedProjects([target.id]);
                await projects.reload(true);
              },
              { key: target.id, success: t('v2.projectList.restoreSuccess', { name: target.name }), error: t('v2.projectList.restoreFailed') },
            );
          await action.run(
            async () => {
              await deleteProject(target.id);
              await projects.reload(true);
            },
            {
              key: target.id,
              success: t('v2.projectList.deleteSuccess', { name: target.name }),
              successOptions: { action: { label: t('v2.trash.undo'), onClick: undo } },
              error: t('v2.projectList.deleteFailed'),
              rethrow: true,
            },
          );
        }}
        onClose={() => setDeleteTarget(null)}
      />
    </Page>
  );
}
