import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { coalescePipelineHistory } from './pipelineHistory';
import type { HistoryItem } from './types';
import { useTaskRunLogs } from './useTaskRunLogs';

const timestamp = '2026-12-18T00:00:00Z';
const block: HistoryItem = {
  state: 'CLAUDE_EXECUTION',
  timestamp,
  metadata: { event: 'agent.mcp_policy', accountConnectors: 'blocked' },
};

function TaskLog({ taskId = 'known', history }: { taskId?: string; history: HistoryItem[] }) {
  const view = useTaskRunLogs({ taskId, history, closePrompt: () => {} });
  return <>{view.hasDiagnostics && <button onClick={() => view.open()}>Logs</button>}{view.modal}</>;
}

describe('task-run MCP policy diagnostics', () => {
  it('shows authentic policy evidence in selected task logs, not timeline steps', () => {
    const { rerender } = render(<TaskLog history={[block, block]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Logs' }));
    const heading = screen.getByText('Diagnostics · MCP access');
    fireEvent.click(heading);
    expect(screen.getByText('Blocked by launch policy')).toBeInTheDocument();
    expect(screen.getByText(/2 confirmed Claude launches/)).toBeInTheDocument();
    expect(screen.getByText(/not which connectors Claude exposed/)).toBeInTheDocument();
    expect(coalescePipelineHistory([block])).toEqual([]);
    rerender(<TaskLog taskId="older" history={[]} />);
    expect(screen.queryByText('Diagnostics · MCP access')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Logs' })).not.toBeInTheDocument();
  });

  it('does not infer policy from a Claude run or a generic processing event', () => {
    render(<TaskLog history={[{ state: 'PROCESSING', timestamp, reason: 'Claude.ai account connectors blocked by launch policy' }]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Logs' }));
    expect(screen.getByText('Progress events', { exact: false })).toBeInTheDocument();
    expect(screen.queryByText('Diagnostics · MCP access')).not.toBeInTheDocument();
  });
});
