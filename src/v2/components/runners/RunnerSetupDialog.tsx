import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { RunnerCredential } from '../../../api';
import { copyText } from '../../../lib/resource-ref';
import { Button, ButtonGroup, Dialog, Icon, Text } from '../../../m3';
import { CopyField } from '../../ui/CopyField';
import { COLAB_SECRETS, COLAB_SECRETS_CELL, COLAB_URL, RUNNER_REPOSITORY, colabCell } from './colab';
import { GuideLink } from './GuideLink';

type Place = 'computer' | 'colab';

/** What the dialog explains. Without a credential, the runner shows a link to authorize it. */
export interface RunnerSetup {
  place: Place;
  isNew: boolean;
  credential?: RunnerCredential;
}

/** How to connect a machine: through a link, or with a credential that was just made and is never shown again. */
export function RunnerSetupDialog({ setup, onPlace, onUseSecret, onClose }: {
  setup: RunnerSetup | null;
  onPlace: (place: Place) => void;
  onUseSecret: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  if (!setup) return null;
  const { place, isNew, credential } = setup;
  const onColab = place === 'colab';
  const fields = credential ? [
    { key: 'server', value: window.location.origin },
    { key: 'clientId', value: credential.clientId },
    { key: 'secret', value: credential.clientSecret },
  ] as const : [];
  return (
    <Dialog
      open
      // The secret cannot be shown again, so a stray click must not close this.
      dismissible={!credential}
      onClose={onClose}
      icon={credential ? 'key' : 'memory'}
      headline={t(!credential ? 'v2.runners.add' : isNew ? 'v2.runners.setup.title' : 'v2.runners.setup.rotatedTitle')}
      maxWidth={640}
      actions={
        <>
          {!credential && <Button variant="text" onClick={onUseSecret}>{t('v2.runners.setup.useSecret')}</Button>}
          <Button variant="filled" onClick={onClose}>{t('v2.runners.setup.done')}</Button>
        </>
      }
    >
      <div className="flex flex-col gap-4 pt-1">
        <ButtonGroup variant="connected" selection="single" fullWidth className="v2-runner-places" value={place} onChange={(next) => next && onPlace(next as Place)} aria-label={t('v2.runners.setup.where')}>
          <Button value="computer" icon="computer">{t('v2.runners.setup.computer')}</Button>
          <Button value="colab" icon="cloud">Google Colab</Button>
        </ButtonGroup>
        {credential && (
          <div className="v2-notice" data-tone="warning">
            <Icon name="visibility_off" />
            <Text variant="body-medium">{t('v2.runners.setup.once')}</Text>
          </div>
        )}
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
        {onColab ? <ColabSteps withSecrets={!!credential} /> : <ComputerSteps clientId={credential?.clientId} isNew={isNew} />}
      </div>
    </Dialog>
  );
}

function ComputerSteps({ clientId, isNew }: { clientId?: string; isNew: boolean }) {
  const { t } = useTranslation();
  const register = `remix-runner register --server ${window.location.origin}`;
  const steps = [
    ...(isNew ? [{ text: t('v2.runners.setup.install'), command: undefined }] : []),
    clientId
      ? { text: t('v2.runners.setup.register'), command: `${register} --client-id ${clientId}` }
      : { text: t('v2.runners.setup.authorize'), command: register },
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
              : (
                <div className="flex flex-wrap">
                  <Button variant="text" size="xs" icon="open_in_new" href={RUNNER_REPOSITORY} target="_blank" rel="noopener noreferrer">Remix Runner</Button>
                  <GuideLink />
                </div>
              )}
          </li>
        ))}
      </ol>
      <Text variant="body-small" className="text-on-surface-variant">{t('v2.runners.setup.service')}</Text>
    </>
  );
}

function ColabSteps({ withSecrets }: { withSecrets: boolean }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const cell = withSecrets ? COLAB_SECRETS_CELL : colabCell(window.location.origin);
  const copy = async () => {
    try {
      await copyText(cell);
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
          <div className="flex flex-wrap">
            <Button variant="text" size="xs" icon="open_in_new" href={COLAB_URL} target="_blank" rel="noopener noreferrer">{t('v2.runners.setup.colab.open')}</Button>
            <GuideLink />
          </div>
        </li>
        {withSecrets && <li><Text as="div" variant="body-medium">{t('v2.runners.setup.colab.secrets')}</Text></li>}
        <li>
          <Text as="div" variant="body-medium">{t('v2.runners.setup.colab.run')}</Text>
          <pre className="v2-code-block mt-1 font-mono">{cell}</pre>
          <Button variant="tonal" size="xs" icon={copied ? 'check' : 'content_copy'} className="mt-2" onClick={() => void copy()}>{t('v2.runners.setup.colab.copy')}</Button>
        </li>
        {!withSecrets && <li><Text as="div" variant="body-medium">{t('v2.runners.setup.colab.authorize')}</Text></li>}
      </ol>
      <Text variant="body-small" className="text-on-surface-variant">{t('v2.runners.setup.colab.note')}</Text>
    </>
  );
}
