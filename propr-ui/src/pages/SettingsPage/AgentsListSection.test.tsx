import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { checkAgentHealth } from '../../api/agentHealthApi';
import AgentsListSection from './AgentsListSection';

vi.mock('../../api/agentHealthApi', () => ({ checkAgentHealth: vi.fn() }));
const credentialApi = vi.hoisted(() => ({
  getAgentCredentials: vi.fn(),
  clearAgentCredential: vi.fn(),
  setAgentCredential: vi.fn(),
}));
vi.mock('../../api/agentCredentialApi', () => credentialApi);
vi.mock('../../api/proprApi', () => ({ getOpenCodeModels: vi.fn().mockResolvedValue({ models: [] }) }));

beforeEach(() => {
  vi.mocked(checkAgentHealth).mockReset().mockImplementation(async agentId => ({ agentId, status: 'ready', model: 'test' }));
});

vi.mock('./AgentLoginModal', () => ({
  default: ({ agent, onClose }: { agent: { alias: string }; onClose: () => void }) => (
    <div role="dialog">Login dialog for {agent.alias}<button onClick={onClose}>Close login</button></div>
  ),
}));

vi.mock('../../api/agentVersionApi', () => ({
  getAgentVersions: vi.fn().mockResolvedValue({
    agentType: 'claude',
    defaultVersion: 'default',
    availableTags: [],
    recentVersions: [],
  }),
}));

const agents = [
  {
    id: 'codex-1',
    type: 'codex' as const,
    alias: 'codex',
    enabled: true,
    dockerImage: 'propr/agent:test',
    configPath: '/home/propr/.codex',
    supportedModels: ['gpt-test'],
  },
  {
    id: 'vibe-1',
    type: 'vibe' as const,
    alias: 'vibe',
    enabled: true,
    dockerImage: 'propr/agent:test',
    configPath: '/home/propr/.vibe',
    supportedModels: ['vibe-test'],
  },
];

function renderList(readOnly = false) {
  return render(
    <AgentsListSection
      agents={agents}
      loading={false}
      saving={false}
      error={null}
      success={null}
      warning={null}
      onSaveAgents={vi.fn()}
      readOnly={readOnly}
    />,
  );
}

describe('AgentsListSection web login', () => {
  it('folds legacy models within each provider until requested', () => {
    render(
      <AgentsListSection
        agents={[{
          ...agents[0],
          supportedModels: ['gpt-6.3-astra', 'gpt-5.6-sol', 'gpt-5.2', 'gpt-5-nano'],
        }]}
        loading={false}
        saving={false}
        error={null}
        success={null}
        warning={null}
        onSaveAgents={vi.fn()}
        onSelectModel={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: 'Select GPT-6.3 Astra from codex in Playground' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Select GPT-5.2 from codex in Playground' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show 2 legacy models' }));

    expect(screen.getByRole('button', { name: 'Select GPT-5.2 from codex in Playground' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Hide legacy models' }));
    expect(screen.queryByRole('button', { name: 'Select GPT-5.2 from codex in Playground' })).not.toBeInTheDocument();
  });

  it('shows Sonnet 5.6 as current and folds older Sonnet models', () => {
    render(
      <AgentsListSection
        agents={[{
          ...agents[0],
          type: 'claude',
          alias: 'claude',
          supportedModels: ['claude-sonnet-5-6', 'claude-sonnet-5-5', 'claude-sonnet-5', 'claude-sonnet-4-6'],
        }]}
        loading={false}
        saving={false}
        error={null}
        success={null}
        warning={null}
        onSaveAgents={vi.fn()}
        onSelectModel={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: 'Select Claude Sonnet 5.6 from claude in Playground' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Select Claude Sonnet 5.5 from claude in Playground' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Select Claude Sonnet 5 from claude in Playground' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show 3 legacy models' }));

    expect(screen.getByRole('button', { name: 'Select Claude Sonnet 5.5 from claude in Playground' })).toBeInTheDocument();

    expect(screen.getByRole('button', { name: 'Select Claude Sonnet 5 from claude in Playground' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Select Claude Sonnet 4.6 from claude in Playground' })).toBeInTheDocument();
  });

  it('shows Fable 5.2 as current and folds Fable 5.1 with the legacy models', () => {
    render(
      <AgentsListSection
        agents={[{
          ...agents[0],
          type: 'claude',
          alias: 'claude',
          supportedModels: ['claude-fable-5-2', 'claude-fable-5-1'],
        }]}
        loading={false}
        saving={false}
        error={null}
        success={null}
        warning={null}
        onSaveAgents={vi.fn()}
        onSelectModel={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: 'Select Claude Fable 5.2 from claude in Playground' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Select Claude Fable 5.1 from claude in Playground' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show 1 legacy model' }));

    expect(screen.getByRole('button', { name: 'Select Claude Fable 5.1 from claude in Playground' })).toBeInTheDocument();
  });

  it('shows GPT-6.3 Astra and GPT-6.2 Sol as current and folds GPT-6.2 Astra, GPT-6 Astra and GPT-6.1 Sol with the legacy models', () => {
    render(
      <AgentsListSection
        agents={[{
          ...agents[0],
          supportedModels: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6.2-astra', 'gpt-6-astra', 'gpt-6.1-sol'],
        }]}
        loading={false}
        saving={false}
        error={null}
        success={null}
        warning={null}
        onSaveAgents={vi.fn()}
        onSelectModel={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: 'Select GPT-6.3 Astra from codex in Playground' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Select GPT-6.2 Sol from codex in Playground' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Select GPT-6.1 Terra from codex in Playground' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Select GPT-6.2 Astra from codex in Playground' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Select GPT-6 Astra from codex in Playground' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Select GPT-6.1 Sol from codex in Playground' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show 3 legacy models' }));

    expect(screen.getByRole('button', { name: 'Select GPT-6.2 Astra from codex in Playground' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Select GPT-6 Astra from codex in Playground' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Select GPT-6.1 Sol from codex in Playground' })).toBeInTheDocument();
  });

  it('offers login for supported agents and opens their dialog', () => {
    renderList();

    expect(screen.queryByRole('menuitem', { name: 'Log in' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'More actions for codex' }));
    const loginButtons = screen.getAllByRole('menuitem', { name: 'Log in' });
    expect(loginButtons).toHaveLength(1);
    fireEvent.click(loginButtons[0]);
    expect(screen.getByRole('dialog')).toHaveTextContent('Login dialog for codex');
  });

  it('disables login in demo mode', () => {
    renderList(true);
    fireEvent.click(screen.getByRole('button', { name: 'More actions for codex' }));
    expect(screen.getByRole('menuitem', { name: 'Log in' })).toBeDisabled();
  });

  it('saves a newly managed agent before opening its login dialog', async () => {
    const onSaveAgents = vi.fn(async updatedAgents => updatedAgents);
    render(
      <AgentsListSection
        agents={[]}
        loading={false}
        saving={false}
        error={null}
        success={null}
        warning={null}
        onSaveAgents={onSaveAgents}
        showAddModal
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Add Agent & Log In' }));

    await waitFor(() => expect(onSaveAgents).toHaveBeenCalledOnce());
    expect(await screen.findByRole('dialog')).toHaveTextContent('Login dialog for claude');
    expect(onSaveAgents.mock.calls[0][0][0].configPath).toMatch(
      /^~\/\.propr\/agent-credentials\/.+\/\.claude$/,
    );
  });
});


describe('agent health checks', () => {
  const props = {
    agents, loading: false, saving: false, error: null, success: null, warning: null, onSaveAgents: vi.fn(),
  };

  it('checks only enabled agents once, including in StrictMode and after unrelated renders', async () => {
    const configured = [agents[0], { ...agents[1], enabled: false }];
    const view = render(<StrictMode><AgentsListSection {...props} agents={configured} /></StrictMode>);
    await screen.findByText('Ready');
    expect(checkAgentHealth).toHaveBeenCalledTimes(1);
    expect(checkAgentHealth).toHaveBeenCalledWith('codex-1', expect.any(String), false);
    view.rerender(<StrictMode><AgentsListSection {...props} agents={[...configured]} saving /></StrictMode>);
    expect(checkAgentHealth).toHaveBeenCalledTimes(1);
    view.rerender(<StrictMode><AgentsListSection {...props} /></StrictMode>);
    await waitFor(() => expect(checkAgentHealth).toHaveBeenCalledTimes(2));
    expect(checkAgentHealth).toHaveBeenLastCalledWith('vibe-1', expect.any(String), false);
  });

  it('does not probe while loading or in demo mode', () => {
    const view = render(<AgentsListSection {...props} loading />);
    expect(checkAgentHealth).not.toHaveBeenCalled();
    view.rerender(<AgentsListSection {...props} readOnly />);
    expect(checkAgentHealth).not.toHaveBeenCalled();
  });

  it('displays checking, errors inside a collapsed card, and refreshes after login', async () => {
    let finish!: (result: Awaited<ReturnType<typeof checkAgentHealth>>) => void;
    vi.mocked(checkAgentHealth).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    render(<AgentsListSection {...props} agents={[agents[0]]} />);
    expect(screen.getByText('Checking agent…')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Collapse codex models' }));
    finish({ agentId: 'codex-1', status: 'error', errorCode: 'auth_required', error: 'Login expired' });
    expect(await screen.findByRole('alert')).toHaveTextContent('Login expired');
    fireEvent.click(screen.getByRole('button', { name: 'Log in' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('Login dialog for codex');
    fireEvent.click(screen.getByRole('button', { name: 'Close login' }));
    expect(await screen.findByText('Ready')).toBeVisible();
    expect(checkAgentHealth).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Log in' })).not.toBeInTheDocument();
  });

  it('requests a fresh probe when login closes while the initial check is pending', async () => {
    let finishInitial!: (result: Awaited<ReturnType<typeof checkAgentHealth>>) => void;
    let finishRefresh!: (result: Awaited<ReturnType<typeof checkAgentHealth>>) => void;
    vi.mocked(checkAgentHealth)
      .mockImplementationOnce(() => new Promise(resolve => { finishInitial = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { finishRefresh = resolve; }));
    render(<AgentsListSection {...props} agents={[agents[0]]} />);
    expect(screen.getByText('Checking agent…')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'More actions for codex' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Log in' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close login' }));
    expect(checkAgentHealth).toHaveBeenLastCalledWith('codex-1', expect.any(String), true);
    finishInitial({ agentId: 'codex-1', status: 'error', errorCode: 'auth_required', error: 'Login expired' });
    await waitFor(() => expect(screen.getByText('Checking agent…')).toBeVisible());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    finishRefresh({ agentId: 'codex-1', status: 'ready' });
    expect(await screen.findByText('Ready')).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(checkAgentHealth).toHaveBeenCalledTimes(2);
  });

  it('refreshes Pi readiness after login and only requests a probe on Check again', async () => {
    const pi = { ...agents[0], id: 'pi-1', type: 'pi' as const, alias: 'pi', supportedModels: ['pi-anthropic/claude-sonnet-5-5'] };
    const missing = { agentId: pi.id, status: 'error', errorCode: 'auth_required', error: 'No login is stored for this agent.' } as const;
    vi.mocked(checkAgentHealth).mockResolvedValueOnce(missing).mockResolvedValueOnce(missing);
    const { rerender } = render(<AgentsListSection {...props} agents={[pi]} />);
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: 'Log in' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close login' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(missing.error);
    expect(checkAgentHealth).toHaveBeenLastCalledWith(pi.id, expect.any(String), false);

    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(await screen.findByText('Ready')).toBeVisible();
    expect(checkAgentHealth).toHaveBeenLastCalledWith(pi.id, expect.any(String), true);

    rerender(<AgentsListSection {...props} agents={[{ ...pi, alias: 'renamed-pi' }]} />);
    expect(await screen.findByText('Ready')).toBeVisible();
    expect(checkAgentHealth).toHaveBeenLastCalledWith(pi.id, expect.any(String), false);
  });

  it('surfaces request failures and can retry agents without interactive login', async () => {
    vi.mocked(checkAgentHealth).mockRejectedValueOnce(new Error('Check timed out'));
    render(<AgentsListSection {...props} agents={[agents[1]]} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Check timed out');
    expect(screen.queryByRole('button', { name: 'Log in' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await screen.findByText('Ready');
    expect(checkAgentHealth).toHaveBeenCalledTimes(2);
    expect(checkAgentHealth).toHaveBeenLastCalledWith('vibe-1', expect.any(String), true);
  });

  it('rechecks a Ready agent after its only stored credential is removed', async () => {
    credentialApi.getAgentCredentials.mockResolvedValue({
      agentId: 'codex-1', loginPresent: false,
      credentials: [{ kind: 'openai-api-key', set: true, last4: 'WXYZ' }, { kind: 'codex-auth-json', set: false }],
    });
    credentialApi.clearAgentCredential.mockResolvedValue({
      agentId: 'codex-1', loginPresent: false,
      credentials: [{ kind: 'openai-api-key', set: false }, { kind: 'codex-auth-json', set: false }],
    });
    render(<AgentsListSection {...props} agents={[agents[0]]} />);
    expect(await screen.findByText('Ready')).toBeVisible();
    expect(checkAgentHealth).toHaveBeenCalledTimes(1);

    vi.mocked(checkAgentHealth).mockResolvedValueOnce({
      agentId: 'codex-1', status: 'error', errorCode: 'auth_required', error: 'No credential stored for this agent',
    });
    fireEvent.click(screen.getByRole('button', { name: 'More actions for codex' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Edit/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(credentialApi.clearAgentCredential).toHaveBeenCalledWith('codex-1', 'openai-api-key'));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(checkAgentHealth).toHaveBeenCalledTimes(2));
    expect(checkAgentHealth).toHaveBeenLastCalledWith('codex-1', expect.any(String), true);
    expect(await screen.findByRole('alert')).toHaveTextContent('No credential stored for this agent');
    expect(screen.queryByText('Ready')).not.toBeInTheDocument();
  });

  it('ignores a stale result after an agent is disabled or edited', async () => {
    let finish!: (result: Awaited<ReturnType<typeof checkAgentHealth>>) => void;
    vi.mocked(checkAgentHealth).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const view = render(<AgentsListSection {...props} agents={[agents[0]]} />);
    view.rerender(<AgentsListSection {...props} agents={[{ ...agents[0], enabled: false }]} />);
    finish({ agentId: 'codex-1', status: 'error', error: 'Old credentials' });
    expect(screen.queryByText('Old credentials')).not.toBeInTheDocument();
    view.rerender(<AgentsListSection {...props} agents={[{ ...agents[0], configPath: '/new/path' }]} />);
    await screen.findByText('Ready');
    expect(checkAgentHealth).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('Old credentials')).not.toBeInTheDocument();
  });
});


it('automatically refreshes preparation and displays worker failures separately', async () => {
  vi.mocked(checkAgentHealth)
    .mockResolvedValueOnce({ agentId: agents[0].id, status: 'preparing' })
    .mockResolvedValueOnce({ agentId: agents[0].id, status: 'ready' });
  const view = render(<AgentsListSection agents={[agents[0]]} loading={false} saving={false} error={null} success={null} warning={null} onSaveAgents={vi.fn()} />);
  expect(await screen.findByText('Preparing agent image…')).toBeVisible();
  expect(screen.queryByText('Agent unavailable')).not.toBeInTheDocument();
  expect(await screen.findByText('Ready', {}, { timeout: 4000 })).toBeVisible();
  expect(checkAgentHealth).toHaveBeenLastCalledWith(agents[0].id, expect.any(String), false);
  view.unmount();
  vi.mocked(checkAgentHealth).mockResolvedValueOnce({ agentId: agents[0].id, status: 'error', errorCode: 'preparation_failed', error: 'Check worker status. ' + 'diagnostic'.repeat(100) });
  render(<AgentsListSection agents={[agents[0]]} loading={false} saving={false} error={null} success={null} warning={null} onSaveAgents={vi.fn()} />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Agent image preparation failed');
  expect(screen.queryByRole('button', { name: 'Log in' })).not.toBeInTheDocument();
});
