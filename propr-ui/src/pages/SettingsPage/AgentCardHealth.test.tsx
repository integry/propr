import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { AgentConfig } from '../../api/proprApi';
import { AgentCardHealth } from './AgentCardHealth';
import { Pencil } from 'lucide-react';

const pi: AgentConfig = {
  id: 'pi-1', type: 'pi', alias: 'my-pi', enabled: true, configPath: '~/.pi', dockerImage: 'fixture', supportedModels: [],
};
const actions = { onLogin: vi.fn(), onRecheck: vi.fn(), modelActions: [{ label: 'Edit models', run: vi.fn(), icon: Pencil }] };

describe('compact health status', () => {
  it('treats the known no-models result as setup and keeps one action of each kind', () => {
    render(<AgentCardHealth {...actions} agent={pi} readOnly={false}
      health={{ agentId: pi.id, status: 'error', errorCode: 'unknown', error: 'No models configured. Edit this agent to add a model.' }} />);
    const row = screen.getByTestId('agent-health-notice');
    expect(within(row).getByRole('status')).toHaveTextContent('No models yet');
    expect(within(row).queryByRole('alert')).not.toBeInTheDocument();
    fireEvent.click(within(row).getByRole('button', { name: 'Log in' }));
    fireEvent.click(within(row).getByRole('button', { name: 'Edit models' }));
    fireEvent.click(within(row).getByRole('button', { name: 'Check again' }));
    expect(actions.onLogin).toHaveBeenCalledOnce();
    expect(actions.modelActions[0].run).toHaveBeenCalledOnce();
    expect(actions.onRecheck).toHaveBeenCalledOnce();
  });

  it('preserves useful runtime instructions and disables mutating actions for read-only access', () => {
    render(<AgentCardHealth {...actions} agent={pi} readOnly
      health={{ agentId: pi.id, status: 'error', errorCode: 'runtime_unavailable', error: 'Start the worker before checking again.' }} />);
    const row = screen.getByTestId('agent-health-notice');
    expect(within(row).getByRole('alert')).toHaveTextContent('Agent runtime unavailable');
    expect(within(row).getByRole('alert')).toHaveTextContent('Start the worker before checking again.');
    expect(within(row).getByRole('button', { name: 'Log in' })).toBeDisabled();
    expect(within(row).getByRole('button', { name: 'Edit models' })).toBeDisabled();
    expect(within(row).getByRole('button', { name: 'Check again' })).toBeDisabled();
  });

  it('does not insert a health panel beneath a ready provider that has models', () => {
    render(<AgentCardHealth {...actions} agent={{ ...pi, supportedModels: ['pi-openai-codex/gpt-6.3-astra'] }}
      readOnly={false} health={{ agentId: pi.id, status: 'ready' }} />);
    expect(screen.queryByTestId('agent-health-notice')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit models' })).toBeVisible();
  });
});
