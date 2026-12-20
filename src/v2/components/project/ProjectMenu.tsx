import { useTranslation } from 'react-i18next';
import { IconButton, MenuDivider, MenuItem } from '../../../m3';
import { HoverMenuButton } from '../../ui/HoverMenuButton';

export interface ProjectMenuProps {
  projectId: string;
  disabledCount: number;
  showDisabledItems: boolean;
  onToggleShowDisabledItems: () => void;
  onImportWorkflow?: () => void;
  onOpenInfo: () => void;
  /** Shown on image projects; relocated from the Album toolbar into the overflow menu. */
  onOpenUltraHdr?: () => void;
  onOpenNotes?: () => void;
  noteCount?: number;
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
  disabledCount,
  showDisabledItems,
  onToggleShowDisabledItems,
  onImportWorkflow,
  onOpenInfo,
  onOpenNotes,
  noteCount,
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
      <MenuDivider />
      {onOpenNotes && (
        <MenuItem icon="sticky_note_2" trailingText={noteCount && noteCount > 0 ? String(noteCount) : undefined} onSelect={onOpenNotes}>
          {t('v2.projectNotes.menuItem')}
        </MenuItem>
      )}
      {onOpenUltraHdr && (
        <MenuItem icon="hdr_on" onSelect={onOpenUltraHdr}>
          {t('ultraHdr.openStudio')}
        </MenuItem>
      )}
      <MenuItem icon="perm_media" onSelect={onNavigateToAssets}>
        {t('v2.projectAssets.menuItem')}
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
