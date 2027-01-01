import type { TFunction } from 'i18next';
import type { Project } from '../../../types';
import type { ActionMenuItem } from '../../ui/ActionMenu';

export interface ProjectActionHandlers {
  onOpenAssets: () => void;
  onCopyReference: () => void;
  onMoveToGroup: () => void;
  onDuplicate: () => void;
  /** Only offered inside the project, where its results are loaded. */
  onMerge?: () => void;
  onExport: () => void;
  isExporting?: boolean;
  onToggleArchive: () => void;
  isTogglingArchive?: boolean;
  archiveShortcut?: string;
  onDelete: () => void;
}

/** The actions every project menu offers, in the one order and wording they share. */
export function projectActionItems(t: TFunction, project: Pick<Project, 'status'>, handlers: ProjectActionHandlers): ActionMenuItem[] {
  const isArchived = project.status === 'archived';
  return [
    { key: 'assets', icon: 'perm_media', label: t('v2.projectAssets.menuItem'), onSelect: handlers.onOpenAssets },
    { key: 'ref', icon: 'tag', label: t('resourceRef.copy'), onSelect: handlers.onCopyReference, divider: true },
    { key: 'move-group', icon: 'drive_file_move', label: t('v2.projectGroups.moveAction'), onSelect: handlers.onMoveToGroup },
    { key: 'duplicate', icon: 'content_copy', label: t('v2.project.duplicateProject'), onSelect: handlers.onDuplicate },
    { key: 'merge', icon: 'merge', label: t('v2.project.mergeProject'), onSelect: handlers.onMerge, hidden: !handlers.onMerge },
    { key: 'export', icon: 'package_2', label: t('projects.exportBundle.action'), onSelect: handlers.onExport, disabled: handlers.isExporting },
    {
      key: 'archive',
      icon: isArchived ? 'unarchive' : 'archive',
      label: t(isArchived ? 'v2.project.unarchiveProject' : 'v2.project.archiveProject'),
      trailingText: handlers.archiveShortcut,
      onSelect: handlers.onToggleArchive,
      disabled: handlers.isTogglingArchive,
    },
    { key: 'delete', icon: 'delete', label: t('v2.project.deleteProject'), onSelect: handlers.onDelete, danger: true, divider: true },
  ];
}
