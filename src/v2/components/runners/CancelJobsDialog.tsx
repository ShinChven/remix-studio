import { useTranslation } from 'react-i18next';
import { cancelRunnerJobs } from '../../../api';
import { useAction } from '../../lib/useAction';
import { ConfirmDialog } from '../../ui/ConfirmDialog';

/** Asks before stopping jobs on the user's own runners. Open while `jobIds` is set. */
export function CancelJobsDialog({ jobIds, onClose, onCancelled }: { jobIds: string[] | null; onClose: () => void; onCancelled: () => unknown }) {
  const { t } = useTranslation();
  const action = useAction();
  const count = jobIds?.length ?? 0;

  return (
    <ConfirmDialog
      open={jobIds !== null}
      icon="stop_circle"
      title={t('v2.runners.cancel.title', { count })}
      message={t('v2.runners.cancel.message', { count })}
      confirmLabel={t('v2.runners.cancel.confirm', { count })}
      cancelLabel={t('v2.runners.cancel.keep')}
      onClose={onClose}
      onConfirm={async () => {
        await action.run(async () => {
          const cancelled = await cancelRunnerJobs(jobIds ?? []);
          await onCancelled();
          return cancelled.length;
        }, {
          success: (stopped) => (stopped > 0 ? t('v2.runners.cancel.done', { count: stopped }) : t('v2.runners.cancel.tooLate')),
          rethrow: true,
        });
      }}
    />
  );
}
