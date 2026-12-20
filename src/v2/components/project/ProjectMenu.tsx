import { useTranslation } from 'react-i18next';
import { IconButton, MenuDivider, MenuItem } from '../../../m3';
import { copyText, resourceRef } from '../../../lib/resource-ref';
import { HoverMenuButton } from '../../ui/HoverMenuButton';
import { useToast } from '../../ui/useToast';

export interface ProjectMenuProps {
  projectId: string;
  disabledCount: number;
  showDisabledItems: boolean;
  onToggleShowDisabledItems: () => void;
  onImportWorkflow?: () => void;
  onOpenInfo: () => void;
  onOpenEdit?: () => void;
  /** Shown on image projects; relocated from the Album toolbar into the overflow menu. */
  onOpenUltraHdr?: () => void;
  onNavigateToDuplicate: () => void;
  onNavigateToAssets: () => void;
  onShowMergeProject: () => void;
  onToggleArchive: () => Promise<void>;
  isTogglingArchive: boolean;
  isArchived: boolean;
  onShowDeleteProject: () => void;
}

/** Shared project overflow menu rendered in WorkflowPanel and in the collapsed results bar. */
export function ProjectMenu({
  projectId,
  disabledCount,
  showDisabledItems,
  onToggleShowDisabledItems,
  onImportWorkflow,
  onOpenInfo,
  onOpenEdit,
  onOpenUltraHdr,
  onNavigateToDuplicate,
  onNavigateToAssets,
  onShowMergeProject,
  onToggleArchive,
  isTogglingArchive,
  isArchived,
  onShowDeleteProject,
}: ProjectMenuProps) {
  const { t } = useTranslation();
  const toast = useToast();

  const copyReference = async () => {
    const reference = resourceRef.project(projectId);
    try {
      await copyText(reference);
      toast.success(`${t('resourceRef.copied')} · ${reference}`);
    } catch {
      toast.error(`${t('resourceRef.copyFailed')} · ${reference}`);
    }
  };

  return (
    <HoverMenuButton
      placement="bottom-end"
      aria-label={t('v2.project.projectMenu')}
      trigger={(p) => <IconButton {...p} icon="more_vert" size="sm" label={t('v2.project.projectMenu')} />}
    >
      <MenuItem
        icon={showDisabledItems ? 'visibility_off' : 'visibility'}
        disabled={disabledCount === 0}
        trailingText={disabledCount > 0 ? `${disabledCount} · H` : 'H'}
        onSelect={onToggleShowDisabledItems}
      >
        {t(showDisabledItems ? 'projectViewer.main.hideDisabledItems' : 'projectViewer.main.showDisabledItems')}
      </MenuItem>
      {onImportWorkflow && (
        <MenuItem icon="download" onSelect={onImportWorkflow}>
          {t('projectViewer.main.importWorkflow')}
        </MenuItem>
      )}
      <MenuDivider />
      <MenuItem icon="info" trailingText="I" onSelect={onOpenInfo}>
        {t('v2.projectEditor.main.projectInfo', { defaultValue: 'Project info' })}
      </MenuItem>
      <MenuItem icon="tag" disabled={!projectId} onSelect={() => void copyReference()}>
        {t('resourceRef.copy')}
      </MenuItem>
      {onOpenEdit && (
        <MenuItem icon="edit" onSelect={onOpenEdit}>
          {t('v2.project.editProject')}
        </MenuItem>
      )}
      <MenuDivider />
      {onOpenUltraHdr && (
        <MenuItem icon="hdr_on" onSelect={onOpenUltraHdr}>
          {t('ultraHdr.openStudio')}
        </MenuItem>
      )}
      <MenuItem icon="ink_eraser" onSelect={onNavigateToAssets}>
        {t('v2.project.manageOrphans')}
      </MenuItem>
      <MenuDivider />
      <MenuItem icon="content_copy" onSelect={onNavigateToDuplicate}>
        {t('v2.project.duplicateProject')}
      </MenuItem>
      <MenuItem icon="merge" onSelect={onShowMergeProject}>
        {t('v2.project.mergeProject')}
      </MenuItem>
      <MenuItem icon={isArchived ? 'unarchive' : 'archive'} trailingText="A" disabled={isTogglingArchive} onSelect={() => void onToggleArchive()}>
        {t(isArchived ? 'v2.project.unarchiveProject' : 'v2.project.archiveProject')}
      </MenuItem>
      <MenuDivider />
      <MenuItem icon="delete" className="v2-menu-danger" onSelect={onShowDeleteProject}>
        {t('v2.project.deleteProject')}
      </MenuItem>
    </HoverMenuButton>
  );
}
