import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '../../ui/ConfirmDialog';

/**
 * Turning auto mode on asks first; turning it off is immediate. Returns the
 * request handler for the composer's mode picker and the dialog to render.
 */
export function useAutoModeConfirm(apply: (enabled: boolean) => void | Promise<void>) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);

  const requestAutoMode = useCallback((enabled: boolean) => {
    if (enabled) setOpen(true);
    else void apply(false);
  }, [apply]);

  const confirmDialog = (
    <ConfirmDialog
      open={open}
      title={t('v2.assistant.autoMode.confirmTitle', 'Turn on auto mode?')}
      message={t(
        'v2.assistant.autoMode.confirmMessage',
        'The assistant and its agents will run every write action in this chat without asking, including starting generation jobs. Deletes still ask first. You can turn it off any time.',
      )}
      confirmLabel={t('v2.assistant.autoMode.confirmAction', 'Turn on')}
      icon="bolt"
      onConfirm={() => apply(true)}
      onClose={() => setOpen(false)}
    />
  );

  return { requestAutoMode, confirmDialog };
}
