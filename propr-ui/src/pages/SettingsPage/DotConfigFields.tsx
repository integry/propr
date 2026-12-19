import { DOT_MODEL_ID, type AgentType } from '@propr/shared';
import type { DotSubagentDefaults } from '../../api/proprTypes';
import { DotPrimaryModelSummary } from './DotPrimaryModelSummary';
import { DotSetupGuide } from './DotSetupGuide';
import { DotStatusRefresh } from './DotStatusRefresh';
import { DotSubagentFields } from './DotSubagentFields';
import type { AgentHealthState } from './useAgentHealth';

export function DotConfigFields({ type, alias, customLabels, defaults, modelError, health, onRecheck, onDefaultsChange, onTriggerChange }: {
  type: AgentType;
  alias: string;
  customLabels?: Record<string, string>;
  defaults?: DotSubagentDefaults;
  modelError?: string;
  health?: AgentHealthState;
  onRecheck?: () => void;
  onDefaultsChange: (defaults: DotSubagentDefaults) => void;
  onTriggerChange: (trigger: string) => void;
}) {
  if (type !== 'dot') return null;
  return (
    <section aria-label="Dot settings" className="min-w-0 space-y-3">
      <DotPrimaryModelSummary alias={alias} customTrigger={customLabels?.[DOT_MODEL_ID]} onChange={onTriggerChange} />
      <DotSubagentFields value={defaults} error={modelError} onChange={onDefaultsChange} />
      <div className="space-y-1">
        <DotSetupGuide health={health} />
        <DotStatusRefresh checking={health?.status === 'checking'} onRefresh={onRecheck} />
      </div>
    </section>
  );
}
