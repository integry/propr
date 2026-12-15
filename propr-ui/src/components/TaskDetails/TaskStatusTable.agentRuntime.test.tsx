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

describe.each(['rail', 'branch'] as const)('%s timeline with GitHub grant receipts', variant => {
  const grant = (state: string, second: number): HistoryItem => ({
    state, timestamp: at(second), reason: 'Agent token: read-only, 214 granted repositories',
    metadata: { event: 'github.token_scope' },
  });

  it.each([['fix', 'Analyzing Request'], ['review', 'Preparing Review']])('groups %s preparation without splitting elapsed time', (commandMode, label) => {
    const history: HistoryItem[] = [
      { state: 'processing', timestamp: at(1), metadata: { model: 'opus' } },
      grant('processing', 16),
      { state: 'processing', timestamp: at(20), metadata: { event: 'agent.runtime', agentRuntime: {
        agentAlias: 'claude', agentType: 'claude', cliVersion: '2.1.345', image: 'agent',
      } } },
      grant('processing', 22),
      { state: 'PROCESSING', timestamp: at(24) },
      { state: 'claude_execution', timestamp: at(26), reason: 'Execution started' },
      grant('claude_execution', 32),
      grant('claude_execution', 37),
      { state: 'completed', timestamp: at(43) },
    ];
    const original = structuredClone(history);
    render(<TaskStatusTable history={history} commandMode={commandMode} variant={variant} />);
    if (variant === 'branch') {
      const steps = within(screen.getByRole('list', { name: 'Run steps' })).getAllByRole('listitem');
      expect(steps).toHaveLength(3);
      expect(steps[0]).toHaveTextContent(label);
      fireEvent.click(within(steps[0]).getByRole('button', { name: new RegExp(label) }));
    } else {
      expect(screen.getAllByText(label)).toHaveLength(1);
    }
    expect(screen.getByTestId('agent-runtime-detail')).toHaveTextContent('claude · claude CLI 2.1.345');
    expect(screen.getByText('25s')).toBeInTheDocument();
    expect(screen.getByText('17s')).toBeInTheDocument();
    expect(screen.queryByText(/Agent token/)).not.toBeInTheDocument();
    expect(history).toEqual(original);
  });

  it('does not render a phantom phase while only grant metadata has arrived', () => {
    const { container } = render(<TaskStatusTable history={[grant('processing', 1)]} variant={variant} />);
    expect(container).toBeEmptyDOMElement();
  });
});

it('keeps processing attempts, capacity waits and changed models separate', () => {
  render(<TaskStatusTable variant="branch" history={[
    { state: 'processing', timestamp: at(1), metadata: { attemptNumber: 1 } },
    { state: 'processing', timestamp: at(3), metadata: { attemptNumber: 2, model: 'opus' } },
    { state: 'processing', timestamp: at(6), metadata: { attemptNumber: 2, model: 'sonnet' } },
    { state: 'processing', timestamp: at(8), metadata: { attemptNumber: 2, agentCapacityDeferrals: 1 } },
    { state: 'processing', timestamp: at(10), metadata: { attemptNumber: 2 } },
  ]} />);
  expect(screen.getAllByRole('listitem')).toHaveLength(5);
  expect(screen.getByText('Waiting for Agent Capacity')).toBeInTheDocument();
});
