import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import TaskStatusTable from './TaskStatusTable';
import { RunnerChip } from './ComputeUsageChip';
import { describeAgentRunner, formatSpillDelay, pickTaskRunner } from './agentRunner';
import type { HistoryItem } from './types';

const at = (second: number) => new Date(Date.UTC(2026, 11, 13, 18, 10, second)).toISOString();
const placement = (agentRunner: Record<string, unknown>, timestamp = at(2)): HistoryItem => ({
  state: 'claude_execution', timestamp, reason: `Agent run placed on runner ${agentRunner.runner}`,
  metadata: { event: 'agent.runner', agentRunner: agentRunner as never },
});

describe.each(['rail', 'branch'] as const)('%s agent runner event', variant => {
  it('says which runner the run executed on, and that it spilled, under the run step', () => {
    render(<TaskStatusTable variant={variant} history={[
      { state: 'claude_execution', timestamp: at(1), reason: 'Execution started' },
      placement({ runner: 'gpu-box', spilled: { from: 'mac-studio', afterMs: 90_000 } }),
      { state: 'post_processing', timestamp: at(30) },
    ]} />);
    if (variant === 'branch') screen.getAllByRole('button', { name: /Implementing Changes/ }).forEach(button => fireEvent.click(button));
    expect(screen.getByTestId('agent-runner-detail')).toHaveTextContent('Ran on runner gpu-box · spilled from mac-studio after 1m 30s');
    expect(screen.queryByText(/Retry/)).not.toBeInTheDocument();
  });

  it('labels a placement with no step before it by its runner', () => {
    render(<TaskStatusTable variant={variant} history={[placement({ runner: 'gpu-box', skipped: [{ runner: 'mac-studio', reason: 'disabled' }] }, at(1))]} />);
    expect(screen.getAllByText('Ran on runner gpu-box').length).toBeGreaterThan(0);
    if (variant === 'branch') fireEvent.click(screen.getAllByRole('button', { name: /Ran on runner gpu-box/ })[0]);
    expect(screen.getByTestId('agent-runner-detail')).toHaveTextContent('skipped mac-studio (disabled)');
  });
});

describe('task runner', () => {
  it('names the runner of the latest run from its placement or compute usage', () => {
    const usage = (runner: string): HistoryItem => ({ state: 'completed', timestamp: at(40), metadata: { computeUsage: { runtime: 'remote', runner, wallTimeMs: 1000, cpuSeconds: null, peakMemoryBytes: null, avgMemoryBytes: null, costUsd: null, costSource: null } } });
    expect(pickTaskRunner([placement({ runner: 'gpu-box' })])).toBe('gpu-box');
    expect(pickTaskRunner([placement({ runner: 'gpu-box' }), usage('mac-studio')])).toBe('mac-studio');
    expect(pickTaskRunner([{ state: 'completed' }])).toBeUndefined();
    expect(pickTaskRunner(null)).toBeUndefined();
  });

  it('names the runner from its remote-runner steps while the run goes and when it failed before reporting usage', () => {
    const step = (state: string, reason: string, runner: string): HistoryItem => ({
      state: 'processing', timestamp: at(5), reason,
      metadata: { event: 'agent.runner.connection', remoteRunner: { event: 'agent.runner.connection', runner, state } },
    });
    const revoked = step('revoked', 'Runner mac-box was revoked; the run failed and the runner removes it.', 'mac-box');
    expect(pickTaskRunner([revoked, { state: 'failed', timestamp: at(9), reason: 'Task failed' }])).toBe('mac-box');
    render(<TaskStatusTable history={[{ state: 'pending', timestamp: at(0) }, revoked, { state: 'failed', timestamp: at(9) }]} />);
    expect(screen.getAllByText('Runner mac-box was revoked; the run failed and the runner removes it.').length).toBeGreaterThan(0);
    expect(screen.queryByText('Analyzing Request')).not.toBeInTheDocument();
  });

  it('formats spills and the runner chip', () => {
    expect(formatSpillDelay(90_000)).toBe('1m 30s');
    expect(formatSpillDelay(60_000)).toBe('1m');
    expect(formatSpillDelay(450)).toBe('450ms');
    expect(describeAgentRunner({ runner: 'a', spilled: { from: 'b', afterMs: 5000 } }, false)).toBe('spilled from b after 5s');
    render(<RunnerChip runner="gpu-box" />);
    expect(screen.getByTestId('task-runner-chip')).toHaveTextContent('Runnergpu-box');
  });
});
