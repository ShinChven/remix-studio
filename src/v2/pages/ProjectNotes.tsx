import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  createProjectNote,
  deleteProjectNote,
  fetchProject,
  fetchProjectNote,
  fetchProjectNotes,
  updateProjectNote,
} from '../../api';
import { resourceRef, startResourceChat } from '../../lib/resource-ref';
import { Button, Icon, IconButton, Ripple, Text, TextField } from '../../m3';
import type { ProjectNote, ProjectNoteSource } from '../../types';
import { uiLocale } from '../lib/format';
import { useAssistantChat } from '../lib/useAssistantChat';
import { useAsyncData } from '../lib/useAsyncData';
import { useCopy } from '../lib/useCopy';
import { useProjectLive } from '../lib/useProjectLive';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { ListSearch } from '../ui/ListSearch';
import { Markdown } from '../ui/Markdown';
import { EmptyState, LoadingState, Page, PageHeader } from '../ui/Page';
import { StatusPill } from '../ui/Stat';
import { Segmented } from '../ui/Toolbar';
import { useToast } from '../ui/useToast';

function displayTitle(note: Pick<ProjectNote, 'title' | 'content'>, fallback: string): string {
  if (note.title?.trim()) return note.title.trim();
  const firstLine = note.content.split(/\r?\n/).find((line) => line.trim())?.replace(/^#+\s*/, '').trim();
  return firstLine ? firstLine.slice(0, 80) : fallback;
}

function sourceIcon(source: ProjectNoteSource): string {
  if (source === 'assistant') return 'auto_awesome';
  if (source === 'mcp') return 'cable';
  return 'edit_note';
}

/** Standalone Issue-style multi-entry Markdown notes page for a project (`/project/:id/notes`). */
export function ProjectNotes() {
  const { t } = useTranslation();
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const toast = useToast();
  const copy = useCopy();
  const startChat = useAssistantChat();
  const [searchParams, setSearchParams] = useSearchParams();

  const selectedId = searchParams.get('note');
  const isNewMode = searchParams.get('new') === '1';

  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<'updated' | 'created'>('updated');
  const [editing, setEditing] = useState(false);
  const [editTitle, setEditTitle] = useState('');
  const [editContent, setEditContent] = useState('');
  const [editPinned, setEditPinned] = useState(false);
  const [editorMode, setEditorMode] = useState<'write' | 'preview'>('write');
  const [saving, setSaving] = useState(false);
  const [staleConflict, setStaleConflict] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<ProjectNote | null>(null);
  const [pendingNav, setPendingNav] = useState<(() => void) | null>(null);
  const [baseline, setBaseline] = useState({ title: '', content: '', pinned: false });

  const project = useAsyncData(() => fetchProject(id!), [id], { enabled: Boolean(id) });
  const notes = useAsyncData(
    () => fetchProjectNotes(id!, { q: query.trim() || undefined, sort, limit: 100 }),
    [id, query, sort],
    { enabled: Boolean(id) },
  );

  const items = notes.data?.items ?? [];
  const listedNote = selectedId ? items.find((n) => n.id === selectedId) ?? null : null;

  // A note the loaded list leaves out (filtered by the search, or past its first page) is fetched by itself.
  const [directNote, setDirectNote] = useState<ProjectNote | null>(null);
  const [directMissingId, setDirectMissingId] = useState<string | null>(null);
  const listSettled = notes.data !== undefined || notes.error !== null;
  const needsDirect = Boolean(id && selectedId && !isNewMode && listSettled && !listedNote);
  useEffect(() => {
    if (!needsDirect || !id || !selectedId) return;
    let cancelled = false;
    fetchProjectNote(id, selectedId)
      .then((note) => {
        if (cancelled) return;
        setDirectNote(note);
        setDirectMissingId(null);
      })
      .catch(() => {
        if (cancelled) return;
        setDirectNote(null);
        setDirectMissingId(selectedId);
      });
    return () => {
      cancelled = true;
    };
  }, [needsDirect, id, selectedId, notes.data]);

  const activeNote = listedNote ?? (directNote && directNote.id === selectedId ? directNote : null);
  const activeNoteLoading = Boolean(selectedId) && !activeNote && directMissingId !== selectedId;

  const isDirty = editing && (editTitle !== baseline.title || editContent !== baseline.content || editPinned !== baseline.pinned);

  const runOrConfirmDiscard = useCallback(
    (action: () => void) => {
      if (isDirty) setPendingNav(() => action);
      else action();
    },
    [isDirty],
  );

  // Sync editor when switching between New / Selected notes.
  useEffect(() => {
    setStaleConflict(false);
    if (isNewMode) {
      setEditing(true);
      setEditorMode('write');
      setEditTitle('');
      setEditContent('');
      setEditPinned(false);
      setBaseline({ title: '', content: '', pinned: false });
    } else {
      // Also on Back/Forward: the open editor holds the previous note, and saving it would write into this one.
      setEditing(false);
    }
  }, [isNewMode, selectedId]);

  const startEdit = (note: ProjectNote) => {
    setStaleConflict(false);
    setEditTitle(note.title ?? '');
    setEditContent(note.content);
    setEditPinned(note.pinned);
    setBaseline({ title: note.title ?? '', content: note.content, pinned: note.pinned });
    setEditorMode('write');
    setEditing(true);
  };

  // Live refresh when Assistant or MCP creates/appends/edits notes in the background.
  useProjectLive(id, (change) => {
    if (change.reason !== 'notes.changed') return;
    void notes.reload(true);
    if (editing && !isNewMode && selectedId && (!change.itemId || change.itemId === selectedId)) {
      setStaleConflict(true);
    }
  });

  const selectNote = (noteId: string) => {
    runOrConfirmDiscard(() => {
      setEditing(false);
      setSearchParams({ note: noteId });
    });
  };

  const openNew = () => {
    runOrConfirmDiscard(() => {
      setSearchParams({ new: '1' });
    });
  };

  const backToList = () => {
    runOrConfirmDiscard(() => {
      setEditing(false);
      setSearchParams({});
    });
  };

  const reloadCurrentNote = async () => {
    if (!id || !selectedId) return;
    try {
      const fresh = await fetchProjectNote(id, selectedId);
      startEdit(fresh);
      void notes.reload(true);
    } catch {
      toast.error(t('v2.projectNotes.loadFailed'));
    }
  };

  const handleSave = async () => {
    if (!id || !editContent.trim() || saving) return;
    setSaving(true);
    try {
      if (isNewMode) {
        const created = await createProjectNote(id, {
          title: editTitle.trim() || undefined,
          content: editContent,
          pinned: editPinned,
        });
        toast.success(t('v2.projectNotes.created'));
        setEditing(false);
        await notes.reload(true);
        setSearchParams({ note: created.id }, { replace: true });
      } else if (selectedId) {
        await updateProjectNote(id, selectedId, {
          title: editTitle.trim() || null,
          content: editContent,
          pinned: editPinned,
        });
        toast.success(t('v2.projectNotes.saved'));
        setEditing(false);
        setStaleConflict(false);
        await notes.reload(true);
      }
    } catch {
      toast.error(t('v2.projectNotes.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const togglePin = async (note: ProjectNote) => {
    if (!id) return;
    try {
      await updateProjectNote(id, note.id, { pinned: !note.pinned });
      await notes.reload(true);
    } catch {
      toast.error(t('v2.projectNotes.saveFailed'));
    }
  };

  const showDetail = isNewMode || Boolean(selectedId);

  return (
    <Page className="v2-notes-page" density="compact">
      <PageHeader
        backLink={{ to: `/project/${id}`, label: project.data?.name || t('projectOrphans.backToProject') }}
        title={t('v2.projectNotes.title')}
        description={t('v2.projectNotes.description')}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {project.data && (
              <Button
                variant="tonal"
                icon="auto_awesome"
                onClick={() => startChat({ id: project.data!.id, name: project.data!.name, type: 'project', subType: project.data!.type || 'image' })}
              >
                {t('v2.projectNotes.askAssistant')}
              </Button>
            )}
            <Button variant="filled" icon="add" onClick={openNew} emphasized>
              {t('v2.projectNotes.newNote')}
            </Button>
          </div>
        }
      />

      <div className="v2-notes-layout" data-detail={showDetail ? '' : undefined}>
        <aside className="v2-notes-list">
          <div className="v2-notes-list__bar">
            <ListSearch value={query} onChange={setQuery} label={t('v2.projectNotes.searchPlaceholder')} />
            <Segmented
              value={sort}
              onChange={(next) => setSort(next as 'updated' | 'created')}
              options={[
                { value: 'updated', label: t('v2.projectNotes.sortUpdated') },
                { value: 'created', label: t('v2.projectNotes.sortCreated') },
              ]}
            />
          </div>
          <div className="v2-notes-list__items">
            {notes.loading && items.length === 0 ? (
              <LoadingState minHeight={180} />
            ) : items.length === 0 ? (
              <EmptyState
                size="inline"
                icon="sticky_note_2"
                title={query.trim() ? t('v2.common.noMatches') : t('v2.projectNotes.emptyTitle')}
                description={query.trim() ? t('v2.common.noMatchesHint') : t('v2.projectNotes.emptyDesc')}
              />
            ) : (
              items.map((note) => {
                const selected = !isNewMode && note.id === selectedId;
                return (
                  <button
                    key={note.id}
                    type="button"
                    className="v2-note-row m3-focus-ring"
                    data-selected={selected ? '' : undefined}
                    onClick={() => selectNote(note.id)}
                  >
                    <Ripple />
                    <div className="flex items-center gap-1.5 min-w-0 w-full">
                      {note.pinned && <Icon name="push_pin" size={14} filled className="text-primary shrink-0" />}
                      <Text as="span" variant="title-small" emphasized className="truncate flex-1 text-start">
                        {displayTitle(note, t('v2.projectNotes.untitled'))}
                      </Text>
                    </div>
                    <Text as="p" variant="body-small" className="line-clamp-2 text-on-surface-variant text-start w-full">
                      {note.content}
                    </Text>
                    <div className="flex items-center gap-2 text-on-surface-variant w-full">
                      <span className="inline-flex items-center gap-1 m3-typescale-label-small">
                        <Icon name={sourceIcon(note.source)} size={14} />
                        {t(`v2.projectNotes.source.${note.source}`)}
                      </span>
                      <span className="m3-typescale-label-small ms-auto tabular-nums" title={new Date(note.updatedAt).toLocaleString(uiLocale())}>
                        {new Date(note.updatedAt).toLocaleDateString(uiLocale())}
                      </span>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </aside>

        <section className="v2-notes-detail">
          {!showDetail ? (
            <EmptyState
              icon="menu_book"
              shape="cookie-7"
              title={t('v2.projectNotes.selectTitle')}
              description={t('v2.projectNotes.selectDesc')}
              action={
                <Button variant="tonal" icon="add" onClick={openNew}>
                  {t('v2.projectNotes.newNote')}
                </Button>
              }
            />
          ) : editing ? (
            <div className="flex flex-col gap-4 h-full min-h-0">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <IconButton icon="arrow_back" size="sm" className="v2-notes-back" label={t('v2.projectNotes.backToList')} onClick={backToList} />
                  <Text as="h2" variant="title-medium" emphasized>
                    {isNewMode ? t('v2.projectNotes.newNote') : t('v2.projectNotes.editNote')}
                  </Text>
                </div>
                <div className="flex items-center gap-2">
                  <Segmented
                    value={editorMode}
                    onChange={(next) => setEditorMode(next as 'write' | 'preview')}
                    options={[
                      { value: 'write', label: t('v2.projectNotes.modeWrite') },
                      { value: 'preview', label: t('v2.projectNotes.modePreview') },
                    ]}
                  />
                  <IconButton
                    icon="push_pin"
                    size="sm"
                    selected={editPinned}
                    label={editPinned ? t('v2.projectNotes.unpin') : t('v2.projectNotes.pin')}
                    tooltip
                    onClick={() => setEditPinned((prev) => !prev)}
                  />
                </div>
              </div>

              {staleConflict && (
                <div className="v2-notes-conflict">
                  <Icon name="sync_problem" size={18} />
                  <Text variant="body-small" className="flex-1">
                    {t('v2.projectNotes.conflictBanner')}
                  </Text>
                  <Button variant="text" onClick={() => void reloadCurrentNote()}>
                    {t('v2.projectNotes.reload')}
                  </Button>
                </div>
              )}

              <TextField
                variant="outlined"
                label={t('v2.projectNotes.titleLabel')}
                value={editTitle}
                onValueChange={setEditTitle}
                maxLength={200}
                fullWidth
              />

              {editorMode === 'write' ? (
                <TextField
                  variant="outlined"
                  label={t('v2.projectNotes.contentLabel')}
                  value={editContent}
                  onValueChange={setEditContent}
                  multiline
                  rows={14}
                  maxRows={28}
                  maxLength={100000}
                  fullWidth
                />
              ) : (
                <div className="v2-notes-preview">
                  <Markdown>{editContent || ''}</Markdown>
                </div>
              )}

              <div className="flex items-center justify-end gap-2 mt-auto pt-2">
                <Button variant="text" disabled={saving} onClick={() => runOrConfirmDiscard(() => { if (isNewMode) backToList(); else setEditing(false); })}>
                  {t('projectForm.cancel')}
                </Button>
                <Button variant="filled" icon="save" loading={saving} disabled={!editContent.trim()} onClick={() => void handleSave()} emphasized>
                  {t('projectForm.submitSave')}
                </Button>
              </div>
            </div>
          ) : activeNote ? (
            <div className="flex flex-col gap-4">
              <div className="flex flex-wrap items-start justify-between gap-2 border-b border-outline-variant/50 pb-3">
                <div className="flex min-w-0 flex-1 items-start gap-2">
                  <IconButton icon="arrow_back" size="sm" className="v2-notes-back shrink-0" label={t('v2.projectNotes.backToList')} onClick={backToList} />
                  <div className="min-w-0">
                    <Text as="h2" variant="headline-small" emphasized className="break-words">
                      {displayTitle(activeNote, t('v2.projectNotes.untitled'))}
                    </Text>
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-on-surface-variant">
                      <StatusPill icon={sourceIcon(activeNote.source)}>
                        {t(`v2.projectNotes.source.${activeNote.source}`)}
                      </StatusPill>
                      {activeNote.updatedBySource && activeNote.updatedBySource !== activeNote.source && (
                        <StatusPill icon={sourceIcon(activeNote.updatedBySource)}>
                          {t('v2.projectNotes.updatedBy', { source: t(`v2.projectNotes.source.${activeNote.updatedBySource}`) })}
                        </StatusPill>
                      )}
                      <Text as="span" variant="label-small">
                        {new Date(activeNote.updatedAt).toLocaleString(uiLocale())}
                      </Text>
                    </div>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  <IconButton
                    icon="push_pin"
                    size="sm"
                    selected={activeNote.pinned}
                    label={activeNote.pinned ? t('v2.projectNotes.unpin') : t('v2.projectNotes.pin')}
                    tooltip
                    onClick={() => void togglePin(activeNote)}
                  />
                  <IconButton
                    icon="tag"
                    size="sm"
                    label={t('resourceRef.copy')}
                    tooltip
                    onClick={() => {
                      const ref = resourceRef.projectNote(activeNote.projectId, activeNote.id);
                      void copy(ref, `${t('resourceRef.copied')} · ${ref}`);
                    }}
                  />
                  <IconButton
                    icon="auto_awesome"
                    size="sm"
                    label={t('v2.projectNotes.askAssistant')}
                    tooltip
                    onClick={() => startResourceChat(navigate, resourceRef.projectNote(activeNote.projectId, activeNote.id))}
                  />
                  <IconButton icon="edit" size="sm" label={t('v2.projectNotes.editNote')} tooltip onClick={() => startEdit(activeNote)} />
                  <IconButton icon="delete" size="sm" label={t('projectViewer.common.delete')} tooltip onClick={() => setDeleteTarget(activeNote)} />
                </div>
              </div>
              <Markdown>{activeNote.content}</Markdown>
            </div>
          ) : activeNoteLoading ? (
            <LoadingState minHeight={180} />
          ) : (
            <EmptyState
              size="inline"
              icon="search_off"
              title={t('v2.projectNotes.notFound')}
            />
          )}
        </section>
      </div>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        tone="danger"
        title={t('v2.projectNotes.deleteTitle')}
        message={t('v2.projectNotes.deleteMessage', { title: deleteTarget ? displayTitle(deleteTarget, t('v2.projectNotes.untitled')) : '' })}
        confirmLabel={t('projectViewer.common.delete')}
        onClose={() => setDeleteTarget(null)}
        onConfirm={async () => {
          if (!id || !deleteTarget) return;
          const targetId = deleteTarget.id;
          await deleteProjectNote(id, targetId);
          toast.success(t('v2.projectNotes.deleted'));
          setDeleteTarget(null);
          if (selectedId === targetId) setSearchParams({});
          await notes.reload(true);
        }}
      />

      <ConfirmDialog
        open={pendingNav !== null}
        icon="edit_off"
        title={t('v2.projectInfo.discardTitle')}
        message={t('v2.projectNotes.discardMessage')}
        confirmLabel={t('v2.projectInfo.discard')}
        cancelLabel={t('projectForm.cancel')}
        onClose={() => setPendingNav(null)}
        onConfirm={() => {
          const fn = pendingNav;
          setPendingNav(null);
          setEditing(false);
          fn?.();
        }}
      />
    </Page>
  );
}
