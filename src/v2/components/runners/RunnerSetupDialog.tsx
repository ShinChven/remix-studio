import { useTranslation } from 'react-i18next';
import type { RunnerCredential } from '../../../api';
import { Button, Dialog, Icon, Text } from '../../../m3';
import { CopyField } from '../../ui/CopyField';

/** How to connect a machine with a credential that was just made. The secret is never shown again. */
export function RunnerSetupDialog({ credential, isNew, onClose }: { credential: RunnerCredential | null; isNew: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  if (!credential) return null;
  const steps = [
    ...(isNew ? [{ text: t('v2.runners.setup.install') }] : []),
    { text: t('v2.runners.setup.register'), command: `remix-runner register --server ${window.location.origin} --client-id ${credential.clientId}` },
    ...(isNew ? [{ text: t('v2.runners.setup.deploy'), command: 'remix-runner models deploy minimax-h3-image@int8' }] : []),
    { text: t('v2.runners.setup.start'), command: 'remix-runner start' },
  ];
  return (
    <Dialog
      open
      // The secret cannot be shown again, so a stray click must not close this.
      dismissible={false}
      onClose={onClose}
      icon="key"
      headline={t(isNew ? 'v2.runners.setup.title' : 'v2.runners.setup.rotatedTitle')}
      maxWidth={640}
      actions={<Button variant="filled" onClick={onClose}>{t('v2.runners.setup.done')}</Button>}
    >
      <div className="flex flex-col gap-4">
        <div className="v2-notice" data-tone="warning">
          <Icon name="visibility_off" />
          <Text variant="body-medium">{t('v2.runners.setup.once')}</Text>
        </div>
        <CopyField label={t('v2.runners.setup.server')} value={window.location.origin} />
        <CopyField label={t('v2.runners.setup.clientId')} value={credential.clientId} />
        <CopyField label={t('v2.runners.setup.secret')} value={credential.clientSecret} />
        <ol className="flex list-decimal flex-col gap-3 ps-5">
          {steps.map((step) => (
            <li key={step.text}>
              <Text as="div" variant="body-medium">{step.text}</Text>
              {step.command && <CopyField value={step.command} className="mt-1" />}
            </li>
          ))}
        </ol>
        <Text variant="body-small" className="text-on-surface-variant">{t('v2.runners.setup.service')}</Text>
      </div>
    </Dialog>
  );
}
