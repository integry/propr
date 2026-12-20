import { runtimeLabel } from '@propr/shared';
import { RuntimeBetaBadge } from '../AgentExecutionRuntime';
import React from 'react';
import type { HistoryItem } from './types';
import { describeAgentRunner, isAgentRunnerEvent } from './agentRunner';

/** Which agent CLI version the run used, and whether that was a previous version. */
export const AgentRuntimeDetail: React.FC<{ metadata?: HistoryItem['metadata']; inline?: boolean }> = ({ metadata, inline = false }) => {
  const runtime = metadata?.agentRuntime;
  if (!runtime) return null;
  const version = `${runtime.agentType} CLI ${runtime.cliVersion ?? 'unknown'}`;
  const Tag = inline ? 'span' : 'div';
  return (
    <Tag
      className={`${inline ? 'block text-[11px]' : 'mt-1 text-xs'} break-words ${runtime.configuredCliVersion ? 'text-amber-700' : 'text-slate-500'}`}
      title={runtime.image}
      data-testid="agent-runtime-detail"
    >
      {runtime.agentAlias} · {version}
      {runtime.executionRuntime && <> · {runtimeLabel(runtime.executionRuntime)}<RuntimeBetaBadge runtime={runtime.executionRuntime} /></>}
      {runtime.configuredCliVersion && ` (configured ${runtime.configuredCliVersion} was still being prepared)`}
    </Tag>
  );
};

/**
 * Where a run executed: `Ran on runner gpu-box · spilled from local after 1m 30s`.
 * On the placement event's own step (nothing before it to fold into) the label
 * already names the runner, so only the spill and skipped runners are shown.
 */
export const AgentRunnerDetail: React.FC<{ metadata?: HistoryItem['metadata']; inline?: boolean }> = ({ metadata, inline = false }) => {
  const placement = metadata?.agentRunner;
  if (!placement?.runner) return null;
  const ownStep = isAgentRunnerEvent({ metadata });
  const text = describeAgentRunner(placement, !ownStep);
  if (!text) return null;
  const Tag = inline ? 'span' : 'div';
  return (
    <Tag className={`${inline ? 'block text-[11px]' : 'mt-1 text-xs'} break-words text-slate-500`} data-testid="agent-runner-detail">
      {text}
    </Tag>
  );
};
