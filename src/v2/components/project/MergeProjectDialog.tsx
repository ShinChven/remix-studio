import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchProjects, mergeProjectInto, type MergeProjectResult } from '../../../api';
import { Button, Checkbox, Dialog, Icon, LoadingIndicator, Ripple, Text } from '../../../m3';
import type { Project, ProjectType } from '../../../types';
import { SearchField } from '../../ui/SearchField';
import { useToast } from '../../ui/useToast';

const PROJECT_PAGE_SIZE = 500;

/** Load every project summary across all pages so older projects remain searchable. */
async function fetchAllProjectSummaries(): Promise<Project[]> {
  const firstPage = await fetchProjects(1, PROJECT_PAGE_SIZE, undefined, 'all', false, true);
  if (firstPage.pages <= 1) return firstPage.items;
  const rest = await Promise.all(
    Array.from({ length: firstPage.pages - 1 }, (_, index) =>
      fetchProjects(index + 2, PROJECT_PAGE_SIZE, undefined, 'all', false, true)
    )
  );
  return [firstPage, ...rest].flatMap((page) => page.items);
}

export interface MergeProjectDialogProps {
  projectId: string;
  projectName: string;
  /** The destination has to share this type. */
  projectType: ProjectType;
  albumCount: number;
  jobCount: number;
  /** Queued or running jobs; while there are any the merge is refused. */
  activeJobCount: number;
  onClose: () => void;
  onMerged: (result: MergeProjectResult) => void;
}

/** Moves this project's album, jobs and trash into another project, optionally deleting this one after. */
export function MergeProjectDialog({ projectId, projectName, projectType, albumCount, jobCount, activeJobCount, onClose, onMerged }: MergeProjectDialogProps) {
  const { t } = useTranslation();
  const toast = useToast();
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [destinationId, setDestinationId] = useState('');
  const [query, setQuery] = useState('');
  const [deleteSource, setDeleteSource] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const allProjects = await fetchAllProjectSummaries();
        if (cancelled) return;
        const candidates = allProjects.filter((candidate) => candidate.id !== projectId && (candidate.type || 'image') === projectType);
        // No preselected destination: merging into the wrong project is not one click away.
        setProjects(candidates);
      } catch (error) {
        if (cancelled) return;
        toast.error(t('v2.project.merge.loadFailed', { message: (error as Error)?.message || '' }));
        setProjects([]);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, projectType]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const list = projects || [];
    return needle
      ? list.filter((p) =>
          p.name.toLowerCase().includes(needle)
          || p.id.toLowerCase().includes(needle)
          || (p.description?.toLowerCase().includes(needle) ?? false)
        )
      : list;
  }, [projects, query]);

  const destination = projects?.find((p) => p.id === destinationId);
  const blocked = activeJobCount > 0;
  const canSubmit = Boolean(destination) && !blocked && !submitting;

  const confirm = async () => {
    if (!canSubmit || !destination) return;
    setSubmitting(true);
    try {
      const result = await mergeProjectInto(projectId, { targetProjectId: destination.id, deleteSource });
      const href = `/project/${encodeURIComponent(result.projectId)}?tab=album`;
      toast.success(t('v2.project.merge.merged', { items: result.mergedItems, jobs: result.mergedJobs, name: result.projectName }), {
        action: result.sourceDeleted ? undefined : { label: t('projectViewer.transfer.openProject'), onClick: () => window.open(href, '_blank', 'noopener') },
      });
      onMerged(result);
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === 'merge_blocked') toast.error(t('v2.project.merge.blocked'));
      else if (code === 'merge_conflict') toast.error(t('v2.project.merge.conflict'));
      else toast.error(t('v2.project.merge.failed', { message: (error as Error)?.message || '' }));
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open
      onClose={() => !submitting && onClose()}
      dismissible={!submitting}
      icon="merge"
      headline={t('v2.project.merge.title')}
      fullScreen="compact"
      maxWidth={560}
      actions={
        <>
          <Button variant="text" disabled={submitting} onClick={onClose}>
            {t('projectViewer.common.cancel')}
          </Button>
          <Button variant="filled" loading={submitting} disabled={!canSubmit} onClick={() => void confirm()}>
            {submitting ? t('v2.project.merge.merging') : t('v2.project.merge.confirm')}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4" data-density="compact">
        <Text variant="label-medium" className="uppercase tracking-widest text-on-surface-variant">
          {t('v2.project.merge.counts', { items: albumCount, jobs: jobCount })}
        </Text>
        <Text variant="body-medium">{t('v2.project.merge.summary', { name: projectName })}</Text>

        {blocked && (
          <div className="v2-notice" data-tone="warning">
            <Icon name="hourglass_top" />
            <Text variant="body-small">{t('v2.project.merge.activeJobs', { count: activeJobCount })}</Text>
          </div>
        )}

        <Text as="h4" variant="title-small" emphasized>
          {t('v2.project.merge.destination')}
        </Text>
        {projects === null ? (
          <div className="flex justify-center py-6">
            <LoadingIndicator />
          </div>
        ) : projects.length === 0 ? (
          <Text variant="body-medium" className="v2-dashed-note">
            {t('v2.project.merge.noProjects')}
          </Text>
        ) : (
          <div className="flex flex-col gap-2">
            <SearchField shape="field" value={query} onChange={setQuery} placeholder={t('projectViewer.transfer.searchProjects')} />
            <div role="radiogroup" aria-label={t('v2.project.merge.destination')} className="v2-destination-list">
              {filtered.map((option) => {
                const selected = option.id === destinationId;
                return (
                  <button key={option.id} type="button" role="radio" aria-checked={selected} data-selected={selected ? '' : undefined} disabled={submitting} className="v2-destination m3-focus-ring" onClick={() => setDestinationId(option.id)}>
                    <Ripple />
                    <Icon name={selected ? 'radio_button_checked' : 'radio_button_unchecked'} className={selected ? 'text-primary' : 'text-on-surface-variant'} />
                    <span className="flex min-w-0 flex-col text-start">
                      <Text as="span" variant="label-large" className="truncate">
                        {option.name}
                      </Text>
                      <Text as="span" variant="label-small" className="text-on-surface-variant">
                        {t('projectViewer.transfer.projectAlbumCount', { count: option.albumCount || 0 })}
                      </Text>
                    </span>
                  </button>
                );
              })}
              {filtered.length === 0 && (
                <Text variant="body-small" className="py-4 text-center text-on-surface-variant">
                  {t('projectViewer.transfer.noMatches')}
                </Text>
              )}
            </div>
          </div>
        )}

        <Checkbox label={t('v2.project.merge.deleteSource')} checked={deleteSource} disabled={submitting} onChange={(e) => setDeleteSource(e.target.checked)} />

        <div className="v2-notice">
          <Icon name="info" />
          <Text variant="body-small">{t(deleteSource ? 'v2.project.merge.effectDelete' : 'v2.project.merge.effectKeep')}</Text>
        </div>
      </div>
    </Dialog>
  );
}
