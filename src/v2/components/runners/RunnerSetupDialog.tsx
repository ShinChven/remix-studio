import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { RunnerCredential } from '../../../api';
import { copyText } from '../../../lib/resource-ref';
import { Button, ButtonGroup, Dialog, Icon, Text } from '../../../m3';
import { CopyField } from '../../ui/CopyField';
import { COLAB_CELL, COLAB_SECRETS, COLAB_URL, RUNNER_REPOSITORY } from './colab';

type Place = 'computer' | 'colab';

/** How to connect a machine with a credential that was just made. The secret is never shown again. */
export function RunnerSetupDialog({ credential, isNew, onClose }: { credential: RunnerCredential | null; isNew: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  const [place, setPlace] = useState<Place>('computer');
  useEffect(() => setPlace('computer'), [credential]);
  if (!credential) return null;
  const onColab = place === 'colab';
  const fields = [
    { key: 'server', value: window.location.origin },
    { key: 'clientId', value: credential.clientId },
    { key: 'secret', value: credential.clientSecret },
  ] as const;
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
      <div className="flex flex-col gap-4 pt-1">
        <ButtonGroup variant="connected" selection="single" value={place} onChange={(next) => next && setPlace(next as Place)} aria-label={t('v2.runners.setup.where')}>
          <Button value="computer" icon="computer">{t('v2.runners.setup.computer')}</Button>
          <Button value="colab" icon="cloud">Google Colab</Button>
        </ButtonGroup>
        <div className="v2-notice" data-tone="warning">
          <Icon name="visibility_off" />
          <Text variant="body-medium">{t('v2.runners.setup.once')}</Text>
        </div>
        {onColab && window.location.protocol !== 'https:' && (
          <div className="v2-notice" data-tone="warning">
            <Icon name="public_off" />
            <Text variant="body-medium">{t('v2.runners.setup.colab.needsHttps')}</Text>
          </div>
        )}
        {fields.map(({ key, value }) => (
          <CopyField
            key={key}
            label={onColab ? <code className="font-mono select-all">{COLAB_SECRETS[key]}</code> : t(`v2.runners.setup.${key}`)}
            value={value}
          />
        ))}
        {onColab ? <ColabSteps /> : <ComputerSteps clientId={credential.clientId} isNew={isNew} />}
      </div>
    </Dialog>
  );
}

function ComputerSteps({ clientId, isNew }: { clientId: string; isNew: boolean }) {
  const { t } = useTranslation();
  const steps = [
    ...(isNew ? [{ text: t('v2.runners.setup.install'), command: undefined }] : []),
    { text: t('v2.runners.setup.register'), command: `remix-runner register --server ${window.location.origin} --client-id ${clientId}` },
    ...(isNew ? [{ text: t('v2.runners.setup.deploy'), command: 'remix-runner models deploy minimax-h3-image@int8' }] : []),
    { text: t('v2.runners.setup.start'), command: 'remix-runner start' },
  ];
  return (
    <>
      <ol className="flex list-decimal flex-col gap-3 ps-5">
        {steps.map((step) => (
          <li key={step.text}>
            <Text as="div" variant="body-medium">{step.text}</Text>
            {step.command
              ? <CopyField value={step.command} className="mt-1" />
              : <Button variant="text" size="xs" icon="open_in_new" href={RUNNER_REPOSITORY} target="_blank" rel="noopener noreferrer">Remix Runner</Button>}
          </li>
        ))}
      </ol>
      <Text variant="body-small" className="text-on-surface-variant">{t('v2.runners.setup.service')}</Text>
    </>
  );
}

function ColabSteps() {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await copyText(COLAB_CELL);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // The clipboard can be blocked; the code stays selectable.
    }
  };
  return (
    <>
      <ol className="flex list-decimal flex-col gap-3 ps-5">
        <li>
          <Text as="div" variant="body-medium">{t('v2.runners.setup.colab.gpu')}</Text>
          <Button variant="text" size="xs" icon="open_in_new" href={COLAB_URL} target="_blank" rel="noopener noreferrer">{t('v2.runners.setup.colab.open')}</Button>
        </li>
        <li><Text as="div" variant="body-medium">{t('v2.runners.setup.colab.secrets')}</Text></li>
        <li>
          <Text as="div" variant="body-medium">{t('v2.runners.setup.colab.run')}</Text>
          <pre className="v2-code-block mt-1 font-mono">{COLAB_CELL}</pre>
          <Button variant="tonal" size="xs" icon={copied ? 'check' : 'content_copy'} className="mt-2" onClick={() => void copy()}>{t('v2.runners.setup.colab.copy')}</Button>
        </li>
      </ol>
      <Text variant="body-small" className="text-on-surface-variant">{t('v2.runners.setup.colab.note')}</Text>
    </>
  );
}
