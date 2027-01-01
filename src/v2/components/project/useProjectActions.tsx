import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { startProjectBundleExport, updateProject } from '../../../api';
import { copyText, resourceRef } from '../../../lib/resource-ref';
import type { Project } from '../../../types';
import { useAction } from '../../lib/useAction';
import { ConfirmDialog } from '../../ui/ConfirmDialog';
import { useToast } from '../../ui/useToast';
import { MoveToGroupDialog } from '../projects/MoveToGroupDialog';

export type ProjectPatch = Partial<Pick<Project, 'status' | 'groupId' | 'group'>>;

export interface ProjectActions {
  openAssets: (project: Project) => void;
  copyReference: (project: Project) => Promise<void>;
  moveToGroup: (project: Project) => void;
  exportBundle: (project: Project) => void;
  toggleArchive: (project: Project) => Promise<void>;
  isToggling: (projectId: string) => boolean;
  isExporting: (projectId: string) => boolean;
  /** The dialogs these actions open. Render once on the page. */
  dialogs: ReactNode;
}

/** Project actions that work the same from any page. `onChanged` runs after a change is saved, Undo included. */
export function useProjectActions(onChanged: (projectId: string, patch: ProjectPatch) => void | Promise<void>): ProjectActions {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const toast = useToast();
  const action = useAction();
  const [moveTarget, setMoveTarget] = useState<Project | null>(null);
  const [exportTarget, setExportTarget] = useState<Project | null>(null);

  const setStatus = async (project: Project, status: 'active' | 'archived', undoable: boolean) => {
    await action.run(
      async () => {
        // Only the status: re-sending the project could wipe a workflow that has not loaded yet.
        await updateProject(project.id, { status });
        await onChanged(project.id, { status });
      },
      {
        key: project.id,
        success: t(status === 'archived' ? 'projects.archivedToast' : 'projects.unarchivedToast', { name: project.name }),
        successOptions: undoable
          ? { action: { label: t('v2.trash.undo'), onClick: () => void setStatus(project, status === 'archived' ? 'active' : 'archived', false) } }
          : undefined,
        error: t('projects.archiveFailed'),
      },
    );
  };

  const copyReference = async (project: Project) => {
    const reference = resourceRef.project(project.id);
    try {
      await copyText(reference);
      toast.success(`${t('resourceRef.copied')} · ${reference}`);
    } catch {
      toast.error(`${t('resourceRef.copyFailed')} · ${reference}`);
    }
  };

  const startExport = (project: Project) =>
    action.run(() => startProjectBundleExport(project.id, `${project.name}_Project`), {
      key: `export:${project.id}`,
      success: t('projects.exportBundle.queued', { name: project.name }),
      successOptions: { action: { label: t('sidebar.exports'), onClick: () => navigate('/exports') } },
      error: t('projects.exportBundle.failed'),
    });

  return {
    openAssets: (project) => navigate(`/project/${project.id}/assets`),
    copyReference,
    moveToGroup: setMoveTarget,
    exportBundle: setExportTarget,
    toggleArchive: (project) => setStatus(project, project.status === 'archived' ? 'active' : 'archived', true),
    isToggling: (projectId) => action.isBusy(projectId),
    isExporting: (projectId) => action.isBusy(`export:${projectId}`),
    dialogs: (
      <>
        {moveTarget && (
          <MoveToGroupDialog
            project={moveTarget}
            onClose={() => setMoveTarget(null)}
            onMoved={(group) => void onChanged(moveTarget.id, { groupId: group?.id ?? null, group })}
          />
        )}
        <ConfirmDialog
          open={!!exportTarget}
          icon="archive"
          title={t('projects.exportBundle.confirmTitle')}
          message={t('projects.exportBundle.confirmMessage', { name: exportTarget?.name })}
          confirmLabel={t('projects.exportBundle.confirm')}
          cancelLabel={t('projectViewer.common.cancel', { defaultValue: 'Cancel' })}
          onConfirm={async () => {
            if (exportTarget) await startExport(exportTarget);
          }}
          onClose={() => setExportTarget(null)}
        />
      </>
    ),
  };
}
