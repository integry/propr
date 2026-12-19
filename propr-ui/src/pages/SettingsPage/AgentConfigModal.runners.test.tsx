import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentExecutionCapabilities } from '@propr/shared';
import AgentConfigModal from './AgentConfigModal';
import { AuthProvider } from '../../contexts/AuthContext';
import type { CurrentUser } from '../../api/proprTypes';
import type { AgentConfig } from '../../api/proprApi';
import { getRunnersStatus } from '../../api/runnersApi';
import { agentRuntimeValue, runnerOptions } from './agentRunnerOptions';
import { statusFixture } from './runners/runnersFixtures.testUtils';

vi.mock('../../api/agentVersionApi', () => ({
  getAgentVersions: vi.fn().mockResolvedValue({ agentType: 'claude', defaultVersion: '2.0.0', availableTags: [], recentVersions: [] }),
}));
vi.mock('../../api/proprApi', () => ({ getOpenCodeModels: vi.fn().mockResolvedValue({ models: [] }) }));
vi.mock('../../api/runnersApi', async importOriginal => ({
  ...(await importOriginal<typeof import('../../api/runnersApi')>()),
  getRunnersStatus: vi.fn(),
}));

const capabilities = {
  defaultRuntime: 'docker', activeRuntimes: ['docker', 'sprites'],
  runtimes: [{ runtime: 'docker', agentTypes: ['claude', 'codex'] }, { runtime: 'sprites', agentTypes: ['claude', 'codex'] }],
  agents: [], flyBeta: false, flyBetaDismissed: false,
} as unknown as AgentExecutionCapabilities;
vi.mock('../../hooks/useAgentExecutionCapabilities', () => ({ useAgentExecutionCapabilities: () => capabilities }));

const admin = { id: 'admin', username: 'admin', role: 'admin', permissions: ['instance.manage_settings', 'instance.manage_members'] } as CurrentUser;
const agent: AgentConfig = {
  id: 'agent-1', type: 'claude', alias: 'claude', enabled: true, dockerImage: 'propr/agent:latest', configPath: '~/.claude',
  supportedModels: ['claude-opus-5-5'], defaultModel: 'claude-opus-5-5', runtime: ['mac-studio', 'docker'],
};
const items = () => screen.getAllByTestId('agent-runner-order-item').map(item => item.dataset.runnerId);

afterEach(() => { cleanup(); vi.mocked(getRunnersStatus).mockReset(); });

describe('agent runner ordering', () => {
  it('orders, adds and removes runners from the runners status and saves the ordered list', async () => {
    vi.mocked(getRunnersStatus).mockResolvedValue(statusFixture);
    const onSave = vi.fn();
    render(<AuthProvider user={admin}><AgentConfigModal agent={agent} existingAliases={[]} onClose={vi.fn()} onSave={onSave} /></AuthProvider>);
    expect(items()).toEqual(['mac-studio', 'docker']);
    await waitFor(() => expect(screen.getByText(/remote · darwin\/arm64 · Connected/)).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Move docker up' }));
    expect(items()).toEqual(['docker', 'mac-studio']);
    const picker = screen.getByTestId('agent-runner-order');
    fireEvent.change(within(picker).getByLabelText('Runner to add'), { target: { value: 'gpu-pool' } });
    fireEvent.click(within(picker).getByRole('button', { name: 'Add runner' }));
    expect(items()).toEqual(['docker', 'mac-studio', 'gpu-pool']);

    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(onSave.mock.calls[0][0].runtime).toEqual(['docker', 'mac-studio', 'gpu-pool']);

    fireEvent.click(screen.getByRole('button', { name: 'Remove mac-studio' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove gpu-pool' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(onSave.mock.calls[1][0].runtime).toBe('docker');
  });

  it('keeps active built-in runtimes the runners status omits choosable for an admin', async () => {
    vi.mocked(getRunnersStatus).mockResolvedValue(statusFixture);
    const onSave = vi.fn();
    render(<AuthProvider user={admin}><AgentConfigModal agent={agent} existingAliases={[]} onClose={vi.fn()} onSave={onSave} /></AuthProvider>);
    await waitFor(() => expect(screen.getByText(/remote · darwin\/arm64 · Connected/)).toBeInTheDocument());
    const picker = screen.getByTestId('agent-runner-order');
    const options = within(picker).getAllByRole('option').map(option => option.getAttribute('value'));
    expect(options).toEqual(expect.arrayContaining(['gpu-pool', 'sprites']));
    fireEvent.change(within(picker).getByLabelText('Runner to add'), { target: { value: 'sprites' } });
    fireEvent.click(within(picker).getByRole('button', { name: 'Add runner' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(onSave.mock.calls[0][0].runtime).toEqual(['mac-studio', 'docker', 'sprites']);
  });

  it('falls back to the execution capabilities without access to the runners status, keeping listed ids', () => {
    render(<AuthProvider user={{ ...admin, permissions: ['instance.manage_agents'] }}>
      <AgentConfigModal agent={agent} existingAliases={[]} onClose={vi.fn()} onSave={vi.fn()} />
    </AuthProvider>);
    expect(getRunnersStatus).not.toHaveBeenCalled();
    const options = within(screen.getByTestId('agent-runner-order')).getAllByRole('option').map(option => option.getAttribute('value'));
    expect(options).toEqual(['sprites']);
    expect(screen.getByText('not currently known')).toBeInTheDocument();
  });

  it('saves nothing, one id or the list', () => {
    expect(agentRuntimeValue([])).toBeUndefined();
    expect(agentRuntimeValue(['docker'])).toBe('docker');
    expect(agentRuntimeValue(['a', 'b'])).toEqual(['a', 'b']);
    expect(runnerOptions(null, capabilities, ['legacy']).map(option => option.id)).toEqual(['docker', 'sprites', 'legacy']);
    expect(runnerOptions(statusFixture.runners, capabilities, []).map(option => option.id)).toEqual(['mac-studio', 'gpu-pool', 'docker', 'sprites']);
  });
});
