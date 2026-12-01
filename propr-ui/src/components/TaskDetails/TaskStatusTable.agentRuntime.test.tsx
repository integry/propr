import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import TaskStatusTable from './TaskStatusTable';
import type { HistoryItem } from './types';

const at = (second: number) => new Date(Date.UTC(2026, 10, 20, 18, 10, second)).toISOString();

describe.each(['rail', 'branch'] as const)('%s agent runtime event', (variant) => {
  const runtime = (configuredCliVersion?: string): HistoryItem => ({
    state: 'claude_execution', timestamp: at(2), reason: 'Agent codex ran codex CLI 0.171.0',
    metadata: { event: 'agent.runtime', agentRuntime: { agentAlias: 'codex', agentType: 'codex', cliVersion: '0.171.0', image: 'propr/runtime-agent:old', ...(configuredCliVersion ? { configuredCliVersion } : {}) } },
  });

  it('shows the CLI version under the run step instead of as its own step', () => {
    render(<TaskStatusTable variant={variant} history={[
      { state: 'claude_execution', timestamp: at(1), reason: 'Execution started' },
      runtime(),
      { state: 'post_processing', timestamp: at(30) },
    ]} />);
    if (variant === 'branch') {
      screen.getAllByRole('button', { name: /Implementing Changes/ }).forEach(button => fireEvent.click(button));
    }
    expect(screen.getAllByText('Implementing Changes').length).toBeGreaterThan(0);
    expect(screen.queryByText('Agent CLI')).not.toBeInTheDocument();
    expect(screen.queryByText(/Retry/)).not.toBeInTheDocument();
    expect(screen.getByTestId('agent-runtime-detail')).toHaveTextContent('codex · codex CLI 0.171.0');
  });

  it('says when a run used a previous version while the configured one was being prepared', () => {
    render(<TaskStatusTable variant={variant} history={[
      { state: 'claude_execution', timestamp: at(1), reason: 'Execution started' },
      runtime('0.170.0'),
    ]} />);
    if (variant === 'branch') {
      screen.getAllByRole('button', { name: /Implementing Changes/ }).forEach(button => fireEvent.click(button));
    }
    expect(screen.getByTestId('agent-runtime-detail')).toHaveTextContent('configured 0.170.0 was still being prepared');
  });
});

it.each(['sprites', 'fly-machines', 'docker'])('counts only execution starts after a %s run publishes its digest', (runtime) => {
  const history: HistoryItem[] = [
    { state: 'PENDING', timestamp: at(0) },
    { state: 'PROCESSING', timestamp: at(4) },
    { state: 'PROCESSING', timestamp: at(10), metadata: { event: 'agent.runtime', agentRuntime: {
      agentAlias: 'pi', agentType: 'pi', cliVersion: '1.6.1', image: 'test-image', executionRuntime: runtime,
    } } },
    { state: 'CLAUDE_EXECUTION', timestamp: at(59), reason: 'Claude execution started' },
    { state: 'CLAUDE_EXECUTION', timestamp: at(59), reason: 'pi agent execution completed' },
    { state: 'CLAUDE_EXECUTION', timestamp: at(60), reason: 'Review digest: 1 file', metadata: { event: 'review.digest' } },
  ];
  const { rerender } = render(<TaskStatusTable variant="branch" history={[...history, { state: 'COMPLETED', timestamp: at(61) }]} />);
  const steps = screen.getByRole('list', { name: 'Run steps' });
  expect(within(steps).getByText('Implementing Changes')).toBeVisible();
  expect(within(steps).getByText('Implementation Completed')).toBeVisible();
  expect(within(steps).getByText('Review Digest Prepared').closest('li')).toHaveTextContent('1s');
  expect(within(steps).queryByText(/Retry Implementing Changes/)).not.toBeInTheDocument();

  rerender(<TaskStatusTable variant="branch" history={[
    ...history, { state: 'CLAUDE_EXECUTION_STARTED', timestamp: at(61) }, { state: 'COMPLETED', timestamp: at(63) },
  ]} />);
  expect(within(steps).getByText('Retry Implementing Changes 2')).toBeVisible();
});
