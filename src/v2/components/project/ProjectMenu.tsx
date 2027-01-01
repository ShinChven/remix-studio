import { useTranslation } from 'react-i18next';
import { ActionMenu } from '../../ui/ActionMenu';
import type { Project } from '../../../types';
import { projectActionItems, type ProjectActionHandlers } from './projectActions';

export interface ProjectMenuProps extends ProjectActionHandlers {
  project: Pick<Project, 'status'>;
  disabledCount: number;
  showDisabledItems: boolean;
  onToggleShowDisabledItems: () => void;
  onImportWorkflow?: () => void;
  onOpenInfo: () => void;
  onOpenNotes?: () => void;
  noteCount?: number;
}

/** The open project's menu, rendered in WorkflowPanel and in the collapsed results bar: what needs the open project, then the actions every project menu shares. */
export function ProjectMenu({
  project,
  disabledCount,
  showDisabledItems,
  onToggleShowDisabledItems,
  onImportWorkflow,
  onOpenInfo,
  onOpenNotes,
  noteCount,
  ...actions
}: ProjectMenuProps) {
  const { t } = useTranslation();

  return (
    <ActionMenu
      openOnHover
      label={t('v2.project.projectMenu')}
      items={[
        {
          key: 'disabled-items',
          icon: showDisabledItems ? 'visibility_off' : 'visibility',
          label: t(showDisabledItems ? 'projectViewer.main.hideDisabledItems' : 'projectViewer.main.showDisabledItems'),
          trailingText: disabledCount > 0 ? `${disabledCount} · H` : 'H',
          disabled: disabledCount === 0,
          onSelect: onToggleShowDisabledItems,
        },
        { key: 'import-workflow', icon: 'download', label: t('projectViewer.main.importWorkflow'), onSelect: onImportWorkflow, hidden: !onImportWorkflow },
        { key: 'info', icon: 'info', label: t('v2.projectEditor.main.projectInfo', { defaultValue: 'Project info' }), trailingText: 'I', onSelect: onOpenInfo },
        { key: 'notes', icon: 'sticky_note_2', label: t('v2.projectNotes.menuItem'), trailingText: noteCount ? String(noteCount) : undefined, onSelect: onOpenNotes, hidden: !onOpenNotes },
        ...projectActionItems(t, project, { ...actions, archiveShortcut: 'A' }).map((item) => (item.key === 'assets' ? { ...item, divider: true } : item)),
      ]}
    />
  );
}
