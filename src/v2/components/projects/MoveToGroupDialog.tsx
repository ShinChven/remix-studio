import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { createProjectGroup, fetchAllProjectGroups, updateProject } from '../../../api';
import { Button, Dialog, Icon, Ripple, Text, TextField } from '../../../m3';
import type { Project, ProjectGroup } from '../../../types';
import { LoadingState } from '../../ui/Page';
import { SearchField } from '../../ui/SearchField';
import { useToast } from '../../ui/useToast';

export interface MoveToGroupDialogProps {
  project: Project;
  onClose: () => void;
  onMoved: (group: { id: string; name: string } | null) => void;
}

/** Quick single-project group picker with inline group creation. */
export function MoveToGroupDialog({ project, onClose, onMoved }: MoveToGroupDialogProps) {
  const { t } = useTranslation();
  const toast = useToast();
  const [groups, setGroups] = useState<ProjectGroup[] | null>(null);
  const [query, setQuery] = useState('');
  const [newGroupName, setNewGroupName] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetchAllProjectGroups()
      .then((items) => !cancelled && setGroups(items))
      .catch(() => !cancelled && setGroups([]));
    return () => {
      cancelled = true;
    };
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (groups ?? []).filter((g) => !q || g.name.toLowerCase().includes(q));
  }, [groups, query]);

  const move = async (target: { id: string; name: string } | null) => {
    if (busy) return;
    setBusy(true);
    try {
      await updateProject(project.id, { groupId: target ? target.id : null });
      toast.success(
        target
          ? t('v2.projectGroups.movedTo', { project: project.name, group: target.name })
          : t('v2.projectGroups.removedFromGroup', { project: project.name }),
      );
      onMoved(target);
      onClose();
    } catch {
      toast.error(t('v2.projectGroups.saveFailed'));
    } finally {
      setBusy(false);
    }
  };

  const createAndMove = async () => {
    const trimmed = newGroupName.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      const created = await createProjectGroup({ name: trimmed, projectIds: [project.id] });
      toast.success(t('v2.projectGroups.movedTo', { project: project.name, group: created.name }));
      onMoved({ id: created.id, name: created.name });
      onClose();
    } catch (error) {
      if (/already exists/i.test((error as Error)?.message ?? '')) toast.error(t('v2.projectGroups.nameConflict'));
      else toast.error(t('v2.projectGroups.saveFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={() => !busy && onClose()}
      dismissible={!busy}
      icon="folder"
      headline={t('v2.projectGroups.moveTitle')}
      maxWidth={480}
      actions={
        <Button variant="text" onClick={onClose} disabled={busy}>
          {t('projectForm.cancel')}
        </Button>
      }
    >
      <div className="flex flex-col gap-4" data-density="compact">
        <Text variant="body-small" className="text-on-surface-variant">
          {project.name}
        </Text>
        <SearchField shape="field" value={query} onChange={setQuery} placeholder={t('v2.projectGroups.searchGroups')} />
        {groups === null ? (
          <LoadingState minHeight={120} />
        ) : (
          <div className="max-h-60 overflow-y-auto flex flex-col gap-1">
            <button
              type="button"
              disabled={busy}
              className="v2-group-pick-row m3-focus-ring"
              data-selected={!project.groupId ? '' : undefined}
              onClick={() => void move(null)}
            >
              <Ripple />
              <Icon name="folder_off" size={18} />
              <span className="min-w-0 flex-1 truncate text-start">{t('v2.projectGroups.ungrouped')}</span>
              {!project.groupId && <Icon name="check" size={18} className="text-primary" />}
            </button>
            {filtered.map((group) => {
              const selected = project.groupId === group.id;
              return (
                <button
                  key={group.id}
                  type="button"
                  disabled={busy}
                  className="v2-group-pick-row m3-focus-ring"
                  data-selected={selected ? '' : undefined}
                  onClick={() => void move({ id: group.id, name: group.name })}
                >
                  <Ripple />
                  <Icon name="folder" size={18} />
                  <span className="min-w-0 flex-1 truncate text-start">{group.name}</span>
                  <Text as="span" variant="label-small" className="text-on-surface-variant">
                    {group.projectCount}
                  </Text>
                  {selected && <Icon name="check" size={18} className="text-primary" />}
                </button>
              );
            })}
          </div>
        )}
        <div className="flex items-start gap-2 pt-2 border-t border-outline-variant/50 max-sm:flex-col max-sm:items-stretch max-sm:py-4">
          <TextField
            variant="outlined"
            label={t('v2.projectGroups.quickCreateLabel')}
            value={newGroupName}
            onValueChange={setNewGroupName}
            maxLength={80}
            fullWidth
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void createAndMove();
              }
            }}
          />
          <div className="v2-field-action">
            <Button variant="tonal" icon="add" disabled={!newGroupName.trim() || busy} onClick={() => void createAndMove()}>
              {t('v2.projectGroups.create')}
            </Button>
          </div>
        </div>
      </div>
    </Dialog>
  );
}
