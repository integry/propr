import { LogIn, type LucideIcon } from 'lucide-react';
import type { AgentConfig } from '../../api/proprApi';
import AgentHealthFeedback from './AgentHealthFeedback';
import { AgentHealthAction, AgentHealthNotice } from './AgentHealthNotice';
import { DotPendingWork } from './DotPendingWork';
import { DotSetupGuide } from './DotSetupGuide';
import { DotWakeEmail } from './DotWakeEmail';
import { DotStatusRefresh } from './DotStatusRefresh';
import type { AgentHealthState } from './useAgentHealth';

interface ModelAction { label: string; run: () => void; icon: LucideIcon }

type CardHealthProps = {
  agent: AgentConfig;
  health?: AgentHealthState;
  onLogin: () => void;
  onRecheck?: () => void;
  readOnly: boolean;
};

function DotCardHealth({ agent, health, onLogin, onRecheck, readOnly }: CardHealthProps) {
  if (!agent.enabled) return null;
  return (
    <>
      <div className="mt-2 min-w-0 space-y-1">
        <DotSetupGuide health={health} readOnly={readOnly} />
        {!readOnly && <DotPendingWork health={health} />}
        <DotStatusRefresh checking={health?.status === 'checking'} onRefresh={onRecheck} readOnly={readOnly} includesPendingWork={!readOnly} />
        {!readOnly && <DotWakeEmail />}
      </div>
      {health?.status === 'error' && health.errorCode !== 'runtime_unavailable' &&
        <AgentHealthFeedback agent={agent} health={health} onLogin={onLogin} readOnly={readOnly} />}
    </>
  );
}

export function AgentCardHealth({ agent, health, onLogin, onRecheck, readOnly, modelActions }: CardHealthProps & {
  modelActions: ModelAction[];
}) {
  if (agent.type === 'dot') return <DotCardHealth {...{ agent, health, onLogin, onRecheck, readOnly }} />;
  const needsModels = agent.type === 'pi' && !agent.supportedModels.length && modelActions.length > 0;
  const modelButtons = modelActions.map(({ label, run, icon: Icon }) => (
    <AgentHealthAction key={label} onClick={run} disabled={readOnly}><Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />{label}</AgentHealthAction>
  ));
  const quickActions = !needsModels && modelButtons.length > 0
    ? <div className="mt-2 flex flex-wrap gap-1.5">{modelButtons}</div> : null;
  const noModelsError = needsModels && health?.status === 'error' && health.errorCode === 'unknown'
    && health.error === 'No models configured. Edit this agent to add a model.';
  if (agent.enabled && !noModelsError && (health?.status === 'error' || health?.status === 'preparing')) {
    return (
      <>
        <AgentHealthFeedback agent={agent} health={health} onLogin={onLogin} onRecheck={onRecheck}
          readOnly={readOnly} setupActions={needsModels ? modelButtons : undefined} />
        {quickActions}
      </>
    );
  }
  if (!needsModels) return quickActions;
  return <AgentHealthNotice tone="neutral" title="No models yet" summary="Log in to discover models, or add one in Edit models."
    actions={<><AgentHealthAction onClick={onLogin} disabled={readOnly}>
      <LogIn className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />Log in
    </AgentHealthAction>{modelButtons}
    {noModelsError && onRecheck && <AgentHealthAction onClick={onRecheck} disabled={readOnly}>Check again</AgentHealthAction>}</>} />;
}
