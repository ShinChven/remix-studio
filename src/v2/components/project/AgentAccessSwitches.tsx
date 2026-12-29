import { useTranslation } from 'react-i18next';
import { Switch } from '../../../m3';

export interface AgentAccessSwitchesProps {
  agentBlocked: boolean;
  albumAgentBlocked: boolean;
  onAgentBlockedChange: (blocked: boolean) => void;
  onAlbumAgentBlockedChange: (blocked: boolean) => void;
}

/** Hides a whole project, or only its album, from AI agents. */
export function AgentAccessSwitches({ agentBlocked, albumAgentBlocked, onAgentBlockedChange, onAlbumAgentBlockedChange }: AgentAccessSwitchesProps) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-4">
      <Switch
        label={t('v2.agentAccess.hideProject')}
        supportingText={t('v2.agentAccess.projectHint')}
        checked={agentBlocked}
        onChange={(e) => onAgentBlockedChange(e.target.checked)}
      />
      {/* A hidden project takes its album with it; the album's own choice is kept for when the project is shown again. */}
      <Switch
        label={t('v2.agentAccess.hideAlbum')}
        supportingText={t(agentBlocked ? 'v2.agentAccess.albumWithProject' : 'v2.agentAccess.albumHint')}
        checked={agentBlocked || albumAgentBlocked}
        disabled={agentBlocked}
        onChange={(e) => onAlbumAgentBlockedChange(e.target.checked)}
      />
    </div>
  );
}
