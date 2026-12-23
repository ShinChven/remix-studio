import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  createAssistantMemory,
  deleteAssistantMemory,
  fetchAssistantMemories,
  updateAssistantMemory,
  type AssistantMemory,
} from '../../../api';
import { loadAssistantSettings, saveAssistantSettings } from '../../../lib/assistant-provider-settings';
import { Button, Dialog, Icon, IconButton, LoadingIndicator, Switch, Text, TextField } from '../../../m3';
import { ConfirmDialog } from '../../ui/ConfirmDialog';
import { EmptyState } from '../../ui/Page';
import { useToast } from '../../ui/useToast';

/** Limits the server enforces. */
const MAX_INSTRUCTIONS_LENGTH = 8000;
const MAX_MEMORY_LENGTH = 500;

/**
 * The Instructions and Memory rows of the side panel. Both belong to the account and apply to
 * every chat. `isSending` reloads the memories after a turn, since the assistant can save some.
 */
export function PersonalizationSection({ isSending }: { isSending: boolean }) {
  const { t } = useTranslation();
  const [instructions, setInstructions] = useState<string | null>(null);
  const [memoryEnabled, setMemoryEnabled] = useState<boolean | null>(null);
  const [memories, setMemories] = useState<AssistantMemory[] | null>(null);
  const [openDialog, setOpenDialog] = useState<'instructions' | 'memory' | null>(null);

  const loadSettings = useCallback(async () => {
    const settings = await loadAssistantSettings({ throwOnError: true });
    setInstructions(settings.customInstructions);
    setMemoryEnabled(settings.memoryEnabled);
  }, []);
  const loadMemories = useCallback(async () => {
    setMemories((await fetchAssistantMemories()).items);
  }, []);

  useEffect(() => {
    loadSettings().catch(() => {});
  }, [loadSettings]);

  useEffect(() => {
    if (!isSending) loadMemories().catch(() => {});
  }, [isSending, loadMemories]);

  return (
    <section className="v2-ap__section">
      <button
        type="button"
        className="v2-ap__row v2-ap__row--interactive m3-focus-ring"
        aria-haspopup="dialog"
        onClick={() => setOpenDialog('instructions')}
      >
        <span className="v2-ap__lead"><Icon name="sticky_note_2" size={16} /></span>
        <span className="v2-ap__row-label v2-ellipsis">{t('v2.assistant.personalization.instructions')}</span>
        {instructions !== null && (
          <span className="v2-ap__row-sub">
            {instructions ? t('v2.assistant.personalization.edit') : t('v2.assistant.personalization.add')}
          </span>
        )}
      </button>
      <button
        type="button"
        className="v2-ap__row v2-ap__row--interactive m3-focus-ring"
        aria-haspopup="dialog"
        onClick={() => setOpenDialog('memory')}
      >
        <span className="v2-ap__lead"><Icon name="neurology" size={16} /></span>
        <span className="v2-ap__row-label v2-ellipsis">{t('v2.assistant.personalization.memory')}</span>
        {memoryEnabled === false ? (
          <span className="v2-ap__row-sub">{t('v2.assistant.personalization.off')}</span>
        ) : memories && memories.length > 0 ? (
          <span className="v2-ap__row-sub tabular-nums">{memories.length}</span>
        ) : null}
      </button>

      <InstructionsDialog
        open={openDialog === 'instructions'}
        value={instructions}
        onLoad={loadSettings}
        onSaved={setInstructions}
        onClose={() => setOpenDialog(null)}
      />
      <MemoryDialog
        open={openDialog === 'memory'}
        enabled={memoryEnabled}
        memories={memories}
        onLoad={async () => {
          await Promise.all([loadSettings(), loadMemories()]);
        }}
        onEnabledChange={setMemoryEnabled}
        onMemoriesChange={(update) => setMemories((prev) => update(prev ?? []))}
        onClose={() => setOpenDialog(null)}
      />
    </section>
  );
}

function InstructionsDialog({
  open,
  value,
  onLoad,
  onSaved,
  onClose,
}: {
  open: boolean;
  /** Null until loaded; saving waits for it so a failed load cannot overwrite what is stored. */
  value: string | null;
  onLoad: () => Promise<void>;
  onSaved: (value: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open) setDraft(value ?? '');
  }, [open, value]);

  useEffect(() => {
    if (open && value === null) onLoad().catch(() => toast.error(t('v2.assistant.personalization.loadFailed')));
  }, [open, value, onLoad, t, toast]);

  const save = async () => {
    setSaving(true);
    try {
      onSaved((await saveAssistantSettings({ customInstructions: draft })).customInstructions);
      onClose();
    } catch {
      toast.error(t('v2.assistant.personalization.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      icon="sticky_note_2"
      headline={t('v2.assistant.personalization.instructions')}
      describeContent={false}
      maxWidth={600}
      fullScreen="compact"
      actions={
        <>
          <Button variant="text" onClick={onClose}>{t('v2.assistant.personalization.cancel')}</Button>
          <Button onClick={() => void save()} disabled={saving || value === null || draft.trim() === value}>
            {t('v2.assistant.personalization.save')}
          </Button>
        </>
      }
    >
      <div className="v2-personalization">
        <Text variant="body-medium" className="text-on-surface-variant">
          {t('v2.assistant.personalization.instructionsHint')}
        </Text>
        <TextField
          variant="outlined"
          multiline
          rows={8}
          maxRows={16}
          fullWidth
          data-autofocus
          label={t('v2.assistant.personalization.instructions')}
          placeholder={t('v2.assistant.personalization.instructionsPlaceholder')}
          value={draft}
          onValueChange={setDraft}
          maxLength={MAX_INSTRUCTIONS_LENGTH}
          showCounter
          disabled={value === null}
        />
      </div>
    </Dialog>
  );
}

function MemoryDialog({
  open,
  enabled,
  memories,
  onLoad,
  onEnabledChange,
  onMemoriesChange,
  onClose,
}: {
  open: boolean;
  enabled: boolean | null;
  memories: AssistantMemory[] | null;
  onLoad: () => Promise<void>;
  onEnabledChange: (enabled: boolean) => void;
  onMemoriesChange: (update: (prev: AssistantMemory[]) => AssistantMemory[]) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const [newContent, setNewContent] = useState('');
  const [editing, setEditing] = useState<{ id: string; content: string } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<AssistantMemory | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setNewContent('');
    setEditing(null);
    onLoad().catch(() => toast.error(t('v2.assistant.personalization.loadFailed')));
    // Load once per opening; `onLoad` is a new function on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
    } catch (e) {
      toast.error((e as Error)?.message || t('v2.assistant.personalization.saveFailed'));
    } finally {
      setBusy(false);
    }
  };

  const toggle = (next: boolean) => run(async () => {
    onEnabledChange((await saveAssistantSettings({ memoryEnabled: next })).memoryEnabled);
  });
  const add = () => run(async () => {
    const memory = await createAssistantMemory(newContent.trim());
    onMemoriesChange((prev) => [...prev, memory]);
    setNewContent('');
  });
  const saveEdit = () => editing && run(async () => {
    const memory = await updateAssistantMemory(editing.id, editing.content.trim());
    onMemoriesChange((prev) => prev.map((m) => (m.id === memory.id ? memory : m)));
    setEditing(null);
  });

  return (
    <>
      <Dialog
        open={open}
        onClose={onClose}
        icon="neurology"
        headline={t('v2.assistant.personalization.memory')}
        describeContent={false}
        maxWidth={600}
        fullScreen="compact"
        actions={<Button variant="text" onClick={onClose}>{t('v2.assistant.usage.close')}</Button>}
      >
        <div className="v2-personalization">
          <Switch
            label={t('v2.assistant.personalization.useMemory')}
            supportingText={t('v2.assistant.personalization.memoryHint')}
            checked={enabled ?? false}
            disabled={busy || enabled === null}
            onChange={(event) => void toggle(event.target.checked)}
          />

          <form
            className="v2-personalization__add"
            onSubmit={(event) => {
              event.preventDefault();
              if (newContent.trim() && !busy) void add();
            }}
          >
            <TextField
              variant="outlined"
              fullWidth
              label={t('v2.assistant.personalization.newMemory')}
              value={newContent}
              onValueChange={setNewContent}
              maxLength={MAX_MEMORY_LENGTH}
            />
            <Button type="submit" variant="tonal" disabled={busy || !newContent.trim()}>
              {t('v2.assistant.personalization.add')}
            </Button>
          </form>

          {memories === null ? (
            <div className="v2-center-pad">
              <LoadingIndicator size={40} aria-label={t('v2.assistant.usage.loading')} />
            </div>
          ) : memories.length === 0 ? (
            <EmptyState size="inline" icon="neurology" title={t('v2.assistant.personalization.empty')} />
          ) : (
            <ul className="v2-personalization__list">
              {memories.map((memory) => (
                <li key={memory.id} className="v2-personalization__item">
                  {editing?.id === memory.id ? (
                    <form
                      className="v2-personalization__edit"
                      onSubmit={(event) => {
                        event.preventDefault();
                        if (editing.content.trim() && !busy) void saveEdit();
                      }}
                    >
                      <TextField
                        variant="outlined"
                        multiline
                        rows={2}
                        maxRows={6}
                        fullWidth
                        autoFocus
                        aria-label={t('v2.assistant.personalization.editMemory')}
                        value={editing.content}
                        onValueChange={(content) => setEditing({ id: memory.id, content })}
                        maxLength={MAX_MEMORY_LENGTH}
                      />
                      <div className="v2-personalization__edit-actions">
                        <Button type="button" variant="text" onClick={() => setEditing(null)}>
                          {t('v2.assistant.personalization.cancel')}
                        </Button>
                        <Button type="submit" variant="tonal" disabled={busy || !editing.content.trim()}>
                          {t('v2.assistant.personalization.save')}
                        </Button>
                      </div>
                    </form>
                  ) : (
                    <>
                      <Text variant="body-medium" className="v2-personalization__content">{memory.content}</Text>
                      <IconButton
                        size="xs"
                        icon="edit"
                        label={t('v2.assistant.personalization.editMemory')}
                        tooltip
                        onClick={() => setEditing({ id: memory.id, content: memory.content })}
                      />
                      <IconButton
                        size="xs"
                        icon="delete"
                        label={t('v2.assistant.personalization.deleteMemory')}
                        tooltip
                        onClick={() => setDeleteTarget(memory)}
                      />
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </Dialog>
      <ConfirmDialog
        open={deleteTarget !== null}
        tone="danger"
        title={t('v2.assistant.personalization.deleteTitle')}
        message={deleteTarget?.content}
        confirmLabel={t('v2.assistant.personalization.deleteMemory')}
        onConfirm={async () => {
          if (!deleteTarget) return;
          try {
            await deleteAssistantMemory(deleteTarget.id);
            onMemoriesChange((prev) => prev.filter((m) => m.id !== deleteTarget.id));
          } catch (e) {
            toast.error((e as Error)?.message || t('v2.assistant.personalization.saveFailed'));
          }
        }}
        onClose={() => setDeleteTarget(null)}
      />
    </>
  );
}
