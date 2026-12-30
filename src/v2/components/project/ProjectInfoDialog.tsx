import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { createProjectGroup, fetchAllProjectGroups, fetchProject, updateProject } from '../../../api';
import { resourceRef } from '../../../lib/resource-ref';
import { Button, Dialog, Icon, Select, Text, TextField } from '../../../m3';
import type { Project, ProjectGroup } from '../../../types';
import { formatBytes, uiLocale } from '../../lib/format';
import { ConfirmDialog } from '../../ui/ConfirmDialog';
import { CopyField } from '../../ui/CopyField';
import { kindMeta } from '../../ui/entityMeta';
import { KindBadge } from '../../ui/KindBadge';
import { LoadingState } from '../../ui/Page';
import { StatusPill } from '../../ui/Stat';
import { useToast } from '../../ui/useToast';
import { AgentAccessSwitches } from './AgentAccessSwitches';

export interface ProjectInfoPatch {
  name: string;
  description?: string;
  groupId: string | null;
  group: { id: string; name: string } | null;
  prefix: string;
  agentBlocked: boolean;
  albumAgentBlocked: boolean;
}

export interface ProjectInfoDialogProps {
  open: boolean;
  project: Project;
  providerLabel?: string;
  modelLabel?: string;
  albumCount: number;
  jobCount: number;
  noteCount?: number;
  onClose: () => void;
  onSaved: (patch: ProjectInfoPatch) => void;
  onOpenAssets: () => void;
  onOpenAlbum: () => void;
  onOpenJobs: () => void;
  onOpenNotes?: () => void;
}

/**
 * Unified Project Info dialog: identity, copyable Project ID and AI Ref,
 * inline editing of metadata/group/prefix, and clickable overview stats.
 */
export function ProjectInfoDialog({
  open,
  project,
  providerLabel,
  modelLabel,
  albumCount,
  jobCount,
  noteCount,
  onClose,
  onSaved,
  onOpenAssets,
  onOpenAlbum,
  onOpenJobs,
  onOpenNotes,
}: ProjectInfoDialogProps) {
  const { t } = useTranslation();
  const toast = useToast();

  const [fresh, setFresh] = useState<Project | null>(null);
  const [groups, setGroups] = useState<ProjectGroup[]>([]);
  const [loading, setLoading] = useState(false);

  const [name, setName] = useState(project.name);
  const [description, setDescription] = useState(project.description ?? '');
  const [groupId, setGroupId] = useState(project.groupId ?? '');
  const [prefix, setPrefix] = useState(project.prefix ?? '');
  const [agentBlocked, setAgentBlocked] = useState(Boolean(project.agentBlocked));
  const [albumAgentBlocked, setAlbumAgentBlocked] = useState(Boolean(project.albumAgentBlocked));
  const [showAdvanced, setShowAdvanced] = useState(Boolean(project.prefix));
  const [newGroupName, setNewGroupName] = useState('');
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  const base = fresh ?? project;
  const baseline = {
    name: base.name,
    description: base.description ?? '',
    groupId: base.groupId ?? '',
    prefix: base.prefix ?? '',
    agentBlocked: Boolean(base.agentBlocked),
    albumAgentBlocked: Boolean(base.albumAgentBlocked),
  };

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setConfirmDiscard(false);
    setNewGroupName('');
    Promise.all([fetchProject(project.id), fetchAllProjectGroups().catch(() => [] as ProjectGroup[])])
      .then(([proj, groupItems]) => {
        if (cancelled) return;
        setFresh(proj);
        setGroups(groupItems);
        setName(proj.name);
        setDescription(proj.description ?? '');
        setGroupId(proj.groupId ?? '');
        setPrefix(proj.prefix ?? '');
        setAgentBlocked(Boolean(proj.agentBlocked));
        setAlbumAgentBlocked(Boolean(proj.albumAgentBlocked));
        setShowAdvanced(Boolean(proj.prefix));
      })
      .catch(() => {
        if (cancelled) return;
        setFresh(null);
        setName(project.name);
        setDescription(project.description ?? '');
        setGroupId(project.groupId ?? '');
        setPrefix(project.prefix ?? '');
        setAgentBlocked(Boolean(project.agentBlocked));
        setAlbumAgentBlocked(Boolean(project.albumAgentBlocked));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, project.id]);

  const isDirty =
    name.trim() !== baseline.name.trim() ||
    description.trim() !== baseline.description.trim() ||
    groupId !== baseline.groupId ||
    prefix.trim() !== baseline.prefix.trim() ||
    agentBlocked !== baseline.agentBlocked ||
    albumAgentBlocked !== baseline.albumAgentBlocked;

  const requestClose = () => {
    if (saving) return;
    if (isDirty) setConfirmDiscard(true);
    else onClose();
  };
  const requestCloseRef = useRef(requestClose);
  requestCloseRef.current = requestClose;

  // I toggles this dialog from the project page; here it closes through the same unsaved-changes check.
  useEffect(() => {
    if (!open || confirmDiscard) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== 'i' || e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
      const target = e.target as HTMLElement | null;
      if (target) {
        const tagName = target.tagName.toLowerCase();
        if (tagName === 'input' || tagName === 'textarea' || tagName === 'select' || target.isContentEditable) return;
        // Pickers use letters to jump between their options.
        if (target.closest('[role="combobox"], [role="listbox"], [role="menu"]')) return;
      }
      e.preventDefault();
      requestCloseRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, confirmDiscard]);

  const handleSave = async (e?: FormEvent) => {
    e?.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName || saving || loading || !isDirty) return;
    setSaving(true);
    const trimmedDescription = description.trim();
    const trimmedPrefix = prefix.trim();
    const nextGroupId = groupId || null;
    try {
      // Send only metadata fields; never include workflow/hdrEnabled/comfyWorkflow.
      await updateProject(project.id, {
        name: trimmedName,
        description: trimmedDescription,
        groupId: nextGroupId,
        prefix: trimmedPrefix,
        agentBlocked,
        albumAgentBlocked,
      });
      const matched = nextGroupId ? groups.find((g) => g.id === nextGroupId) : undefined;
      onSaved({
        name: trimmedName,
        description: trimmedDescription || undefined,
        groupId: nextGroupId,
        group: nextGroupId && matched ? { id: matched.id, name: matched.name } : nextGroupId && base.group?.id === nextGroupId ? base.group : null,
        prefix: trimmedPrefix,
        agentBlocked,
        albumAgentBlocked,
      });
      toast.success(t('v2.projectInfo.saved'));
      onClose();
    } catch {
      toast.error(t('projectForm.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const handleQuickCreateGroup = async () => {
    const trimmed = newGroupName.trim();
    if (!trimmed || creatingGroup) return;
    setCreatingGroup(true);
    try {
      const created = await createProjectGroup({ name: trimmed });
      setGroups((prev) => [created, ...prev]);
      setGroupId(created.id);
      setNewGroupName('');
      toast.success(t('v2.projectGroups.created', { name: created.name }));
    } catch (error) {
      if (/already exists/i.test((error as Error)?.message ?? '')) toast.error(t('v2.projectGroups.nameConflict'));
      else toast.error(t('v2.projectGroups.saveFailed'));
    } finally {
      setCreatingGroup(false);
    }
  };

  const resetForm = () => {
    setName(baseline.name);
    setDescription(baseline.description);
    setGroupId(baseline.groupId);
    setPrefix(baseline.prefix);
    setAgentBlocked(baseline.agentBlocked);
    setAlbumAgentBlocked(baseline.albumAgentBlocked);
  };

  const storageBytes = fresh?.totalSize ?? project.totalSize ?? 0;
  const effectiveNotes = fresh?.noteCount ?? noteCount;
  const createdText = base.createdAt ? new Date(base.createdAt).toLocaleDateString(uiLocale()) : '';
  const modelSummary = [providerLabel, modelLabel].filter(Boolean).join(' · ');
  const aiRef = resourceRef.project(project.id);

  return (
    <>
      <Dialog
        open={open}
        onClose={requestClose}
        dismissible={!saving}
        fullScreen="compact"
        icon="info"
        headline={t('v2.projectEditor.main.projectInfo', { defaultValue: 'Project info' })}
        maxWidth={600}
        actions={
          isDirty ? (
            <>
              <Button variant="text" onClick={resetForm} disabled={saving}>
                {t('v2.projectInfo.discard')}
              </Button>
              <Button variant="filled" icon="save" loading={saving} disabled={!name.trim()} onClick={() => void handleSave()} emphasized>
                {t('projectForm.submitSave')}
              </Button>
            </>
          ) : (
            <Button variant="filled" onClick={onClose}>
              {t('projectViewer.common.close')}
            </Button>
          )
        }
      >
        {loading && !fresh ? (
          <LoadingState minHeight={220} />
        ) : (
          <form onSubmit={(e) => void handleSave(e)} className="flex flex-col gap-5">
            {/* Identity & Copy ID / AI Ref */}
            <div className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <KindBadge kind={base.type || 'image'} size={28} />
                <StatusPill tone="primary">{(base.type || 'image').toUpperCase()}</StatusPill>
                {base.status === 'archived' && <StatusPill tone="warning">{t('projects.archivedBadge')}</StatusPill>}
                {createdText && (
                  <Text as="span" variant="label-small" className="text-on-surface-variant ms-auto">
                    {t('v2.projectInfo.created', { date: createdText })}
                  </Text>
                )}
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <CopyField
                  label={t('v2.projectInfo.projectId')}
                  value={project.id}
                  copiedMessage={t('v2.projectInfo.idCopied')}
                />
                <CopyField
                  label={t('v2.projectInfo.aiRef')}
                  value={aiRef}
                  copiedMessage={`${t('resourceRef.copied')} · ${aiRef}`}
                />
              </div>
            </div>

            {/* Editable Metadata */}
            <div className="flex flex-col gap-4 border-t border-outline-variant/50 pt-4">
              <TextField
                variant="outlined"
                label={t('projectForm.nameLabel')}
                value={name}
                onValueChange={setName}
                maxLength={256}
                required
                fullWidth
              />
              <TextField
                variant="outlined"
                label={t('projectForm.descriptionLabel')}
                value={description}
                onValueChange={setDescription}
                maxLength={2000}
                multiline
                rows={3}
                maxRows={8}
                fullWidth
              />
              <div className="flex flex-col gap-2">
                <Select
                  variant="outlined"
                  label={t('v2.projectGroups.groupLabel')}
                  value={groupId}
                  onChange={setGroupId}
                  options={[
                    { value: '', label: t('v2.projectGroups.ungrouped'), icon: 'folder_off' },
                    ...groups.map((g) => ({ value: g.id, label: g.name, icon: 'folder' })),
                  ]}
                  fullWidth
                />
                <div className="flex items-start gap-2 max-sm:flex-col max-sm:items-stretch">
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
                        void handleQuickCreateGroup();
                      }
                    }}
                  />
                  <div className="v2-field-action">
                    <Button variant="tonal" icon="add" disabled={!newGroupName.trim() || creatingGroup} loading={creatingGroup} onClick={() => void handleQuickCreateGroup()}>
                      {t('v2.projectGroups.create')}
                    </Button>
                  </div>
                </div>
              </div>

              <AgentAccessSwitches agentBlocked={agentBlocked} albumAgentBlocked={albumAgentBlocked} onAgentBlockedChange={setAgentBlocked} onAlbumAgentBlockedChange={setAlbumAgentBlocked} />

              <div>
                <button
                  type="button"
                  className="v2-info-collapse m3-focus-ring"
                  onClick={() => setShowAdvanced((prev) => !prev)}
                  aria-expanded={showAdvanced}
                >
                  <Icon name={showAdvanced ? 'expand_more' : 'chevron_right'} size={18} />
                  <Text as="span" variant="label-large">
                    {t('v2.projectInfo.advancedTitle')}
                  </Text>
                </button>
                {showAdvanced && (
                  <div className="mt-3">
                    <TextField
                      variant="outlined"
                      label={t('projectForm.prefixLabel')}
                      value={prefix}
                      onValueChange={setPrefix}
                      placeholder={t('projectForm.prefixPlaceholder')}
                      fullWidth
                    />
                  </div>
                )}
              </div>
            </div>

            {/* Overview & Quick Jump */}
            <div className="flex flex-col gap-3 border-t border-outline-variant/50 pt-4">
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <button type="button" className="v2-info-stat m3-focus-ring" onClick={() => { onClose(); onOpenAssets(); }}>
                  <Icon name="hard_drive" size={18} className="text-primary" />
                  <Text as="span" variant="label-small" className="text-on-surface-variant">
                    {t('v2.projectInfo.statStorage')}
                  </Text>
                  <Text as="span" variant="title-small" emphasized>
                    {formatBytes(storageBytes)}
                  </Text>
                </button>
                <button type="button" className="v2-info-stat m3-focus-ring" onClick={() => { onClose(); onOpenAlbum(); }}>
                  <Icon name={kindMeta(base.type || 'image').icon} size={18} className="text-tertiary" />
                  <Text as="span" variant="label-small" className="text-on-surface-variant">
                    {t('v2.projectInfo.statAlbum')}
                  </Text>
                  <Text as="span" variant="title-small" emphasized>
                    {albumCount.toLocaleString(uiLocale())}
                  </Text>
                </button>
                <button type="button" className="v2-info-stat m3-focus-ring" onClick={() => { onClose(); onOpenJobs(); }}>
                  <Icon name="task_alt" size={18} className="text-secondary" />
                  <Text as="span" variant="label-small" className="text-on-surface-variant">
                    {t('v2.projectInfo.statJobs')}
                  </Text>
                  <Text as="span" variant="title-small" emphasized>
                    {jobCount.toLocaleString(uiLocale())}
                  </Text>
                </button>
                {onOpenNotes && (
                  <button type="button" className="v2-info-stat m3-focus-ring" onClick={() => { onClose(); onOpenNotes(); }}>
                    <Icon name="sticky_note_2" size={18} className="text-success" />
                    <Text as="span" variant="label-small" className="text-on-surface-variant">
                      {t('v2.projectInfo.statNotes')}
                    </Text>
                    <Text as="span" variant="title-small" emphasized>
                      {(effectiveNotes ?? 0).toLocaleString(uiLocale())}
                    </Text>
                  </button>
                )}
              </div>
              {modelSummary && (
                <Text variant="body-small" className="flex items-center gap-1.5 text-on-surface-variant">
                  <Icon name="smart_toy" size={16} />
                  <span className="truncate">{modelSummary}</span>
                </Text>
              )}
            </div>
            <button type="submit" hidden />
          </form>
        )}
      </Dialog>

      <ConfirmDialog
        open={confirmDiscard}
        icon="edit_off"
        title={t('v2.projectInfo.discardTitle')}
        message={t('v2.projectInfo.discardMessage')}
        confirmLabel={t('v2.projectInfo.discard')}
        cancelLabel={t('projectForm.cancel')}
        onClose={() => setConfirmDiscard(false)}
        onConfirm={() => {
          setConfirmDiscard(false);
          resetForm();
          onClose();
        }}
      />
    </>
  );
}
