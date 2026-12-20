import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { createProjectGroup, fetchProjectGroup, fetchProjects, updateProjectGroup } from '../../../api';
import { Button, Checkbox, Dialog, Text, TextField } from '../../../m3';
import type { Project, ProjectGroup } from '../../../types';
import { KindBadge } from '../../ui/KindBadge';
import { LoadingState, Section } from '../../ui/Page';
import { SearchField } from '../../ui/SearchField';
import { StatusPill } from '../../ui/Stat';
import { useToast } from '../../ui/useToast';

export interface GroupFormDialogProps {
  /** Omit to create a new group. */
  groupId?: string;
  /** Preselected project IDs when creating a group. */
  initialProjectIds?: string[];
  onClose: () => void;
  onSaved: (group: ProjectGroup) => void;
}

const PROJECT_PAGE_SIZE = 500;

async function fetchAllProjectOptions(): Promise<Project[]> {
  const first = await fetchProjects(1, PROJECT_PAGE_SIZE, undefined, 'all', false, true);
  if (first.pages <= 1) return first.items;
  const rest = await Promise.all(
    Array.from({ length: first.pages - 1 }, (_, i) => fetchProjects(i + 2, PROJECT_PAGE_SIZE, undefined, 'all', false, true)),
  );
  return [first, ...rest].flatMap((page) => page.items);
}

/** Creates or edits a project group and manages its member projects in one dialog. */
export function GroupFormDialog({ groupId, initialProjectIds, onClose, onSaved }: GroupFormDialogProps) {
  const { t } = useTranslation();
  const toast = useToast();
  const isNew = !groupId;
  const nameRef = useRef<HTMLInputElement | HTMLTextAreaElement>(null);

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>(initialProjectIds ?? []);
  // Members when the dialog loaded: saving sends only the changes, so projects moved in meanwhile stay put.
  const [loadedMemberIds, setLoadedMemberIds] = useState<string[]>([]);
  const [allProjects, setAllProjects] = useState<Project[] | null>(null);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [projects, group] = await Promise.all([
          fetchAllProjectOptions(),
          groupId ? fetchProjectGroup(groupId) : Promise.resolve(null),
        ]);
        if (cancelled) return;
        setAllProjects(projects);
        if (group) {
          setName(group.name);
          setDescription(group.description ?? '');
          setSelectedIds(group.projectIds ?? []);
          setLoadedMemberIds(group.projectIds ?? []);
        }
      } catch (error) {
        console.error('Failed to load group dialog:', error);
        if (!cancelled) {
          toast.error(t('v2.projectGroups.loadFailed'));
          onClose();
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groupId]);

  useEffect(() => {
    if (!loading && window.matchMedia('(min-width: 640px)').matches) {
      nameRef.current?.focus();
    }
  }, [loading]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = allProjects ?? [];
    if (!q) return list;
    return list.filter((p) => p.name.toLowerCase().includes(q) || p.id.toLowerCase().includes(q) || (p.group?.name.toLowerCase().includes(q) ?? false));
  }, [allProjects, query]);

  const toggle = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  };

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName || loading || submitting) return;
    setSubmitting(true);
    try {
      const addProjectIds = selectedIds.filter((id) => !loadedMemberIds.includes(id));
      const removeProjectIds = loadedMemberIds.filter((id) => !selectedIds.includes(id));
      const saved = isNew
        ? await createProjectGroup({ name: trimmedName, description: description.trim() || undefined, projectIds: selectedIds })
        : await updateProjectGroup(groupId!, {
            name: trimmedName,
            description: description.trim() || null,
            ...(addProjectIds.length > 0 ? { addProjectIds } : {}),
            ...(removeProjectIds.length > 0 ? { removeProjectIds } : {}),
          });
      toast.success(isNew ? t('v2.projectGroups.created', { name: saved.name }) : t('v2.projectGroups.updated', { name: saved.name }));
      onSaved(saved);
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === 'group_name_conflict' || /already exists/i.test((error as Error)?.message ?? '')) {
        toast.error(t('v2.projectGroups.nameConflict'));
      } else {
        toast.error(t('v2.projectGroups.saveFailed'));
      }
    } finally {
      setSubmitting(false);
    }
  };

  const submitButton = (
    <Button variant="filled" icon={isNew ? 'create_new_folder' : 'save'} loading={submitting} disabled={loading || !name.trim()} onClick={() => void submit()} emphasized>
      {isNew ? t('v2.projectGroups.create') : t('projectForm.submitSave')}
    </Button>
  );

  return (
    <Dialog
      open
      onClose={() => !submitting && onClose()}
      dismissible={!submitting}
      fullScreen="compact"
      icon="folder"
      headline={isNew ? t('v2.projectGroups.newTitle') : t('v2.projectGroups.editTitle')}
      maxWidth={600}
      confirmAction={submitButton}
      actions={
        <>
          <Button variant="text" onClick={onClose} disabled={submitting}>
            {t('projectForm.cancel')}
          </Button>
          {submitButton}
        </>
      }
    >
      {loading ? (
        <LoadingState minHeight={200} />
      ) : (
        <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-5">
          <TextField
            ref={nameRef}
            variant="outlined"
            label={t('v2.projectGroups.nameLabel')}
            value={name}
            onValueChange={setName}
            maxLength={80}
            required
            fullWidth
          />
          <TextField
            variant="outlined"
            label={t('v2.projectGroups.descriptionLabel')}
            value={description}
            onValueChange={setDescription}
            maxLength={2000}
            multiline
            rows={2}
            maxRows={6}
            fullWidth
          />
          <Section
            variant="tonal"
            title={t('v2.projectGroups.membersTitle')}
            description={t('v2.projectGroups.membersHint', { count: selectedIds.length })}
          >
            <div className="flex flex-col gap-3" data-density="compact">
              <SearchField shape="field" value={query} onChange={setQuery} placeholder={t('v2.projectGroups.searchProjects')} />
              <div className="max-h-64 overflow-y-auto flex flex-col gap-1">
                {filtered.length === 0 ? (
                  <Text variant="body-medium" className="px-3 py-4 text-on-surface-variant">
                    {t('v2.projectGroups.noProjects')}
                  </Text>
                ) : (
                  filtered.map((project) => {
                    const inOtherGroup = Boolean(project.groupId && project.groupId !== groupId && project.group?.name);
                    return (
                      <div key={project.id} className="flex items-center justify-between gap-2 px-1">
                        <div className="flex min-w-0 flex-1 items-center gap-2">
                          <Checkbox checked={selectedIds.includes(project.id)} onChange={() => toggle(project.id)} label={project.name} className="min-w-0 flex-1" />
                        </div>
                        <span className="flex items-center gap-1.5 shrink-0">
                          <KindBadge kind={project.type || 'image'} size={20} />
                          {inOtherGroup && <StatusPill>{project.group!.name}</StatusPill>}
                          {project.status === 'archived' && <StatusPill tone="warning">{t('projects.archivedBadge')}</StatusPill>}
                        </span>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </Section>
          <button type="submit" hidden />
        </form>
      )}
    </Dialog>
  );
}
