import React from 'react';
import type { AutomationRunState } from '@propr/shared';
import { ListStatus, type ListStatusKind } from '../ui/ListStatus';
import { RUN_STATE_LABELS } from './agentPresentation';

interface AgentRunStateBadgeProps {
  state: AutomationRunState;
  /**
   * Calls a run awaiting approval "Needs review", so preview-mode work stands
   * out in the Agents list; the run views keep the state's own name.
   */
  attention?: boolean;
  'data-testid'?: string;
}

const runKinds: Record<AutomationRunState, ListStatusKind> = {
  queued: 'pending',
  deferred: 'paused',
  running: 'running',
  report_ready: 'neutral',
  awaiting_approval: 'attention',
  acting: 'running',
  completed: 'completed',
  failed: 'failed',
  skipped: 'neutral',
  rejected: 'neutral',
  cancelled: 'cancelled',
};

export const AgentRunStateBadge: React.FC<AgentRunStateBadgeProps> = ({ state, attention = false, 'data-testid': testId }) => (
  <ListStatus
    data-testid={testId}
    data-state={state}
    kind={runKinds[state]}
    label={attention && state === 'awaiting_approval' ? 'Needs review' : RUN_STATE_LABELS[state]}
  />
);

export default AgentRunStateBadge;
