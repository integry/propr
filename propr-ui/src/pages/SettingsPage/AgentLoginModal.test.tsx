import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AgentLoginModal from './AgentLoginModal';
import {
  AgentLoginActiveError,
  cancelAgentLogin,
  getAgentLogin,
  sendAgentLoginInput,
  startAgentLogin,
} from '../../api/agentLoginApi';

vi.mock('../../api/agentLoginApi', async importOriginal => ({
  AgentLoginActiveError: (await importOriginal<typeof import('../../api/agentLoginApi')>()).AgentLoginActiveError,
  startAgentLogin: vi.fn(),
  getAgentLogin: vi.fn(),
  sendAgentLoginInput: vi.fn(),
  cancelAgentLogin: vi.fn(),
}));

const agent = {
  id: 'codex-1',
  type: 'codex' as const,
  alias: 'codex',
  enabled: true,
  dockerImage: 'propr/agent:test',
  configPath: '/home/propr/.codex',
  supportedModels: ['gpt-test'],
};

const runningSession = {
  id: 'login-1',
  agentId: agent.id,
  agentType: agent.type,
  status: 'running' as const,
  output: 'Open https://example.test/device and enter the displayed code.\n',
  createdAt: '2026-07-29T00:00:00.000Z',
  updatedAt: '2026-07-29T00:00:00.000Z',
  expiresAt: '2026-07-29T00:10:00.000Z',
};

describe('AgentLoginModal', () => {
  beforeEach(() => {
    vi.mocked(startAgentLogin).mockReset().mockResolvedValue(runningSession);
    vi.mocked(getAgentLogin).mockReset().mockResolvedValue(runningSession);
    vi.mocked(sendAgentLoginInput).mockReset().mockResolvedValue(runningSession);
    vi.mocked(cancelAgentLogin).mockReset().mockResolvedValue({
      ...runningSession,
      status: 'cancelled',
    });
  });

  it('shows OAuth links and sends confirmation input to the active session', async () => {
    render(<AgentLoginModal agent={agent} onClose={vi.fn()} />);

    const link = await screen.findByRole('link', { name: 'https://example.test/device' });
    expect(link).toHaveAttribute('target', '_blank');
    await waitFor(() => {
      expect(screen.getByLabelText('Login response or confirmation code')).toHaveFocus();
    });

    fireEvent.change(screen.getByLabelText('Login response or confirmation code'), {
      target: { value: 'ABCD-1234' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => {
      expect(sendAgentLoginInput).toHaveBeenCalledWith(agent.id, runningSession.id, 'ABCD-1234\n');
    });
  });

  it('offers to take over a login open elsewhere instead of only failing', async () => {
    vi.mocked(startAgentLogin)
      .mockRejectedValueOnce(new AgentLoginActiveError('A login for this agent is already open, in another window or tab.', undefined, 'attempt-a'))
      .mockResolvedValueOnce(runningSession);
    render(<AgentLoginModal agent={agent} onClose={vi.fn()} />);

    expect(await screen.findByText(/already open, in another window or tab/)).toBeInTheDocument();
    expect(screen.getByText('This login is open elsewhere.')).toBeInTheDocument();
    expect(screen.queryByText(/container/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Take over' }));

    expect(await screen.findByRole('link', { name: 'https://example.test/device' })).toBeInTheDocument();
    expect(startAgentLogin).toHaveBeenLastCalledWith(agent.id, { takeoverToken: 'attempt-a' });
    expect(screen.queryByRole('button', { name: 'Take over' })).not.toBeInTheDocument();
  });

  it.each(['dismiss', 'switch'])('cancels a pending takeover on %s without changing another login', async action => {
    let finish!: (session: typeof runningSession) => void;
    const replacement = new Promise<typeof runningSession>(resolve => { finish = resolve; });
    const another = { ...agent, id: 'another-agent' };
    vi.mocked(startAgentLogin)
      .mockRejectedValueOnce(new AgentLoginActiveError('Login active', undefined, 'attempt-a'))
      .mockReturnValueOnce(replacement)
      .mockResolvedValueOnce({ ...runningSession, agentId: another.id, id: 'another', output: 'Other login' });
    const view = render(<AgentLoginModal agent={agent} onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Take over' }));
    if (action === 'dismiss') view.unmount();
    else {
      view.rerender(<AgentLoginModal agent={another} onClose={vi.fn()} />);
      await screen.findByText('Other login');
    }
    finish({ ...runningSession, id: 'replacement' });
    await waitFor(() => expect(cancelAgentLogin).toHaveBeenCalledWith(agent.id, 'replacement'));
    if (action === 'switch') expect(screen.getByText('Other login')).toBeInTheDocument();
  });

  it('guides a recognized Claude sign-in without exposing terminal output or the URL as text', async () => {
    const claude = { ...agent, type: 'claude' as const, alias: 'claude', configPath: '/opaque/synthetic-isolated-path' };
    const url = 'https://claude.com/cai/oauth/authorize?code=true&client_id=synthetic-client&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&code_challenge=test-challenge&code_challenge_method=S256&state=synthetic-state';
    vi.mocked(startAgentLogin).mockResolvedValue({
      ...runningSession,
      output: `Warning: GH_TOKEN environment variable not set\nOpening browser to sign in…\nIf the browser didn’t open, visit:\n${url}\nPaste code here if prompted > `,
    });
    render(<AgentLoginModal agent={claude} onClose={vi.fn()} />);
    const link = await screen.findByRole('link', { name: /Open Claude sign-in/ });
    expect(link).toHaveAttribute('href', url);
    expect(link).toHaveAttribute('rel', 'noreferrer noopener');
    expect(screen.queryByText(/synthetic-state|synthetic-isolated-path|GH_TOKEN/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Agent login output')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Submit code' })).toBeDisabled();

    fireEvent.change(screen.getByLabelText('Confirmation code'), { target: { value: 'sample-code' } });
    vi.mocked(sendAgentLoginInput).mockResolvedValue({ ...runningSession, status: 'succeeded' });
    fireEvent.click(screen.getByRole('button', { name: 'Submit code' }));
    expect(await screen.findByRole('button', { name: 'Done' })).toBeInTheDocument();
    expect(sendAgentLoginInput).toHaveBeenCalledWith(claude.id, runningSession.id, 'sample-code\n');
    expect(screen.queryByLabelText('Confirmation code')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Agent login output')).not.toBeInTheDocument();
  });

  it('shows the Codex device code and does not ask users to paste it into ProPR', async () => {
    vi.mocked(startAgentLogin).mockResolvedValue({
      ...runningSession,
      output: [
        'Follow these steps to sign in with ChatGPT using device code authorization:',
        '1. Open this link in your browser and sign in to your account',
        'https://auth.openai.com/codex/device',
        '2. Enter this one-time code (expires in 15 minutes)',
        'ABCD-EFGH',
        'Continue only if you started this login in Codex. If a website',
        'or another person gave you this code, cancel.',
      ].join('\n'),
    });
    render(<AgentLoginModal agent={agent} onClose={vi.fn()} />);
    expect(await screen.findByRole('link', { name: /Open ChatGPT sign-in/ })).toHaveAttribute('href', 'https://auth.openai.com/codex/device');
    expect(screen.getByText('ABCD-EFGH')).toBeInTheDocument();
    const previousClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeText = vi.fn().mockResolvedValue(undefined);
    try {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
      fireEvent.click(screen.getByRole('button', { name: 'Copy code' }));
      expect(await screen.findByText('Copied')).toBeInTheDocument();
      expect(writeText).toHaveBeenCalledWith('ABCD-EFGH');
    } finally {
      if (previousClipboard) Object.defineProperty(navigator, 'clipboard', previousClipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Agent login output')).not.toBeInTheDocument();
  });

  it('only continues an Antigravity menu choice after the provider confirms the new selection', async () => {
    const antigravity = { ...agent, type: 'antigravity' as const, alias: 'antigravity' };
    const menu = (method: 'google' | 'sso') => [
      'Welcome to the Antigravity CLI. You are currently not signed in.',
      'Select login method:',
      `${method === 'google' ? '> ' : '  '}1. Continue with Google`,
      `${method === 'sso' ? '> ' : '  '}2. Use enterprise SSO`,
      '↑/↓ Navigate · enter Select',
    ].join('\n');
    const initial = { ...runningSession, output: menu('google') };
    vi.mocked(startAgentLogin).mockResolvedValue(initial);
    vi.mocked(sendAgentLoginInput).mockResolvedValueOnce(initial).mockResolvedValueOnce({
      ...initial, output: 'Enter the enterprise directory information.',
    });
    vi.mocked(getAgentLogin).mockResolvedValue({ ...initial, output: `${menu('google')}\n${menu('sso')}` });
    render(<AgentLoginModal agent={antigravity} onClose={vi.fn()} />);
    expect(await screen.findByRole('radio', { name: 'Continue with Google' })).toBeChecked();
    expect(screen.queryByLabelText('Agent login output')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: 'Use enterprise SSO' }));
    expect(sendAgentLoginInput).toHaveBeenNthCalledWith(1, antigravity.id, runningSession.id, '\u001b[B');
    expect(screen.getByRole('button', { name: 'Updating selection…' })).toBeDisabled();
    const continueButton = await screen.findByRole('button', { name: 'Continue' });
    expect(screen.getByRole('radio', { name: 'Use enterprise SSO' })).toBeChecked();
    fireEvent.click(continueButton);
    expect(sendAgentLoginInput).toHaveBeenNthCalledWith(2, antigravity.id, runningSession.id, '\r');
    expect(await screen.findByLabelText('Agent login output')).toHaveTextContent('Enter the enterprise directory information.');
  });

  it('does not replace a confirmed menu selection with a GET that started before the input', async () => {
    const antigravity = { ...agent, type: 'antigravity' as const, alias: 'antigravity' };
    const first = {
      ...runningSession,
      output: 'Select login method:\n> 1. Continue with Google\n2. Use enterprise SSO\n↑/↓ Navigate · enter Select',
    };
    vi.mocked(startAgentLogin).mockResolvedValue(first);
    let resolveOldPoll!: (snapshot: typeof first) => void;
    vi.mocked(getAgentLogin).mockReturnValueOnce(new Promise(resolve => { resolveOldPoll = resolve; }));
    vi.mocked(sendAgentLoginInput).mockResolvedValue({
      ...first, output: 'Select login method:\n1. Continue with Google\n> 2. Use enterprise SSO\n↑/↓ Navigate · enter Select',
    });

    render(<AgentLoginModal agent={antigravity} onClose={vi.fn()} />);
    await waitFor(() => expect(getAgentLogin).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole('radio', { name: 'Use enterprise SSO' }));
    await screen.findByRole('button', { name: 'Continue' });
    await act(() => { resolveOldPoll(first); });
    expect(screen.getByRole('radio', { name: 'Use enterprise SSO' })).toBeChecked();
  });

  it('renders Grok’s known sign-in choices and sends carriage return for the selected method', async () => {
    const grok = { ...agent, type: 'grok' as const, alias: 'grok' };
    vi.mocked(startAgentLogin).mockResolvedValue({
      ...runningSession,
      output: 'Choose a sign-in method\nSign in with Cursor\n▸ Sign in with Grok\nSelect ↑/↓ | Continue Enter | Cancel Esc',
    });
    vi.mocked(sendAgentLoginInput).mockResolvedValue({
      ...runningSession, output: 'An unexpected provider prompt.',
    });
    render(<AgentLoginModal agent={grok} onClose={vi.fn()} />);
    expect(await screen.findByRole('radio', { name: 'Sign in with Grok' })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'Sign in with Cursor' })).not.toBeChecked();
    expect(screen.queryByLabelText('Agent login output')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(sendAgentLoginInput).toHaveBeenCalledWith(grok.id, runningSession.id, '\r');
    expect(await screen.findByLabelText('Agent login output')).toHaveTextContent('An unexpected provider prompt.');
  });

  it('does not present a guided Antigravity menu when the selected option is ambiguous', async () => {
    const antigravity = { ...agent, type: 'antigravity' as const, alias: 'antigravity' };
    vi.mocked(startAgentLogin).mockResolvedValue({
      ...runningSession,
      output: 'Select login method:\n> 1. Continue with Google\n> 2. Use enterprise SSO\n↑/↓ Navigate · enter Select',
    });
    render(<AgentLoginModal agent={antigravity} onClose={vi.fn()} />);
    expect(await screen.findByLabelText('Agent login output')).toBeInTheDocument();
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
  });

  it.each([
    'https://claude.com.example.test/cai/oauth/authorize?state=synthetic',
    'https://claude.com@elsewhere.example/cai/oauth/authorize?state=synthetic',
    'https://claude.com/cai/oauth/authorize?redirect_uri=https%3A%2F%2Felsewhere.example',
  ])('does not promote an unexpected authorization target: %s', async target => {
    const claude = { ...agent, type: 'claude' as const, alias: 'claude' };
    vi.mocked(startAgentLogin).mockResolvedValue({
      ...runningSession,
      output: `Opening browser to sign in…\nIf the browser didn't open, visit:\n${target}\nPaste code here if prompted > `,
    });
    render(<AgentLoginModal agent={claude} onClose={vi.fn()} />);
    expect(await screen.findByLabelText('Agent login output')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Open Claude sign-in/ })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: target })).toHaveAttribute('href', target);
  });

  it('shows IPv4-mapped loopback callback URLs as unlinked terminal text', async () => {
    const callback = 'http://[::ffff:7f00:1]:19876/oauth/callback';
    vi.mocked(startAgentLogin).mockResolvedValue({ ...runningSession, output: `Provider callback: ${callback}` });
    render(<AgentLoginModal agent={agent} onClose={vi.fn()} />);
    expect(await screen.findByLabelText('Agent login output')).toHaveTextContent(callback);
    expect(screen.queryByRole('link', { name: callback })).not.toBeInTheDocument();
  });

  it('keeps known startup-only output out of the default sign-in view', async () => {
    vi.mocked(startAgentLogin).mockResolvedValue({ ...runningSession, output: 'Warning: GH_TOKEN environment variable not set\nGitHub operations may fail\nClaude config directory mounted at /synthetic/path\nContents of /synthetic/path:\ntotal 12\ndrwxr-xr-x 2 node users 64 Dec 16 12:00 .\nCreating missing directory: /synthetic/path/cache\nSwitching to node user...' });
    render(<AgentLoginModal agent={agent} onClose={vi.fn()} />);
    expect(await screen.findByText('Waiting for the provider’s next step…')).toBeInTheDocument();
    expect(screen.queryByLabelText('Agent login output')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show terminal details' }));
    expect(screen.getByLabelText('Agent login output')).toBeInTheDocument();
  });

  it('gives a start failure a clear status and keeps technical detail on demand', async () => {
    vi.mocked(startAgentLogin).mockRejectedValue(new Error('synthetic technical detail'));
    render(<AgentLoginModal agent={agent} onClose={vi.fn()} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t start sign-in.');
    expect(screen.getByRole('status')).toHaveTextContent('Failed');
    expect(screen.queryByText('synthetic technical detail')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show terminal details' }));
    expect(screen.getByText('synthetic technical detail')).toBeInTheDocument();
  });

  it('keeps the status badge on one line when the subtitle is long', async () => {
    render(<AgentLoginModal agent={agent} onClose={vi.fn()} />);

    const badge = await screen.findByText('Waiting for login');
    expect(badge).toHaveClass('shrink-0', 'whitespace-nowrap');
  });

  it('cancels an active login when the dialog is closed', async () => {
    const onClose = vi.fn();
    render(<AgentLoginModal agent={agent} onClose={onClose} />);
    await screen.findByText('Waiting for login');

    fireEvent.click(screen.getByRole('button', { name: 'Cancel login' }));

    await waitFor(() => {
      expect(cancelAgentLogin).toHaveBeenCalledWith(agent.id, runningSession.id);
      expect(onClose).toHaveBeenCalledOnce();
    });
  });

  it('cancels and closes on Escape or a backdrop click', async () => {
    const onClose = vi.fn();
    const first = render(<AgentLoginModal agent={agent} onClose={onClose} />);
    await screen.findByText('Waiting for login');

    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    first.unmount();

    onClose.mockClear();
    vi.mocked(cancelAgentLogin).mockClear();
    render(<AgentLoginModal agent={agent} onClose={onClose} />);
    await screen.findByText('Waiting for login');
    fireEvent.mouseDown(screen.getByTestId('agent-login-backdrop'));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it('starts only one remote login session under React StrictMode', async () => {
    render(
      <React.StrictMode>
        <AgentLoginModal agent={agent} onClose={vi.fn()} />
      </React.StrictMode>,
    );

    await screen.findByText('Waiting for login');
    expect(startAgentLogin).toHaveBeenCalledOnce();
  });

  it('sends a bare Enter for a default terminal choice', async () => {
    render(<AgentLoginModal agent={agent} onClose={vi.fn()} />);
    await screen.findByText('Waiting for login');

    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => {
      expect(sendAgentLoginInput).toHaveBeenCalledWith(agent.id, runningSession.id, '\n');
    });
  });

  it('sends terminal arrow keys for interactive provider menus', async () => {
    render(<AgentLoginModal agent={agent} onClose={vi.fn()} />);
    await screen.findByText('Waiting for login');

    fireEvent.click(screen.getByRole('button', { name: 'Down arrow' }));

    await waitFor(() => {
      expect(sendAgentLoginInput).toHaveBeenCalledWith(agent.id, runningSession.id, '\u001b[B');
    });
  });

  it('sends carriage return for Antigravity menu selections and authorization codes', async () => {
    const antigravity = { ...agent, id: 'antigravity-1', type: 'antigravity' as const, alias: 'Antigravity' };
    const menu = 'Select login method:\n > 1. Google OAuth\n   2. Use a Google Cloud project';
    vi.mocked(startAgentLogin).mockResolvedValue({ ...runningSession, output: menu });
    vi.mocked(sendAgentLoginInput).mockResolvedValue({
      ...runningSession,
      output: menu + '\nOpen https://accounts.google.com/ and enter the authorization code.',
    });
    render(<AgentLoginModal agent={antigravity} onClose={vi.fn()} />);
    expect(await screen.findByRole('radio', { name: 'Google OAuth' })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'Use a Google Cloud project' })).not.toBeChecked();
    expect(screen.queryByRole('radio', { name: 'Use enterprise SSO' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => {
      expect(sendAgentLoginInput).toHaveBeenNthCalledWith(1, antigravity.id, runningSession.id, '\r');
    });

    await screen.findByRole('link', { name: 'https://accounts.google.com/' });
    expect(screen.queryByRole('radio', { name: 'Google OAuth' })).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Login response or confirmation code'), {
      target: { value: 'example-code' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => {
      expect(sendAgentLoginInput).toHaveBeenNthCalledWith(2, antigravity.id, runningSession.id, 'example-code\r');
    });
  });

  it('cancels a session that finishes starting after the dialog unmounts', async () => {
    let resolveStart!: (session: typeof runningSession) => void;
    vi.mocked(startAgentLogin).mockReturnValue(new Promise(resolve => {
      resolveStart = resolve;
    }));
    const { unmount } = render(<AgentLoginModal agent={agent} onClose={vi.fn()} />);

    unmount();
    resolveStart(runningSession);

    await waitFor(() => {
      expect(cancelAgentLogin).toHaveBeenCalledWith(agent.id, runningSession.id);
    });
  });

  it('cancels a session that finishes starting after the user dismisses the dialog', async () => {
    let resolveStart!: (session: typeof runningSession) => void;
    vi.mocked(startAgentLogin).mockReturnValue(new Promise(resolve => {
      resolveStart = resolve;
    }));
    const Harness = () => {
      const [open, setOpen] = React.useState(true);
      return open ? <AgentLoginModal agent={agent} onClose={() => setOpen(false)} /> : null;
    };
    render(<Harness />);

    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    resolveStart(runningSession);

    await waitFor(() => {
      expect(cancelAgentLogin).toHaveBeenCalledWith(agent.id, runningSession.id);
    });
  });

  it('cancels the old session and starts a new one when the agent changes in place', async () => {
    const nextAgent = {
      ...agent,
      id: 'codex-2',
      alias: 'codex-second',
      configPath: '/home/propr/.codex-second',
    };
    const nextSession = {
      ...runningSession,
      id: 'login-2',
      agentId: nextAgent.id,
    };
    vi.mocked(startAgentLogin)
      .mockResolvedValueOnce(runningSession)
      .mockResolvedValueOnce(nextSession);

    const { rerender } = render(<AgentLoginModal agent={agent} onClose={vi.fn()} />);
    await screen.findByText('Waiting for login');
    rerender(<AgentLoginModal agent={nextAgent} onClose={vi.fn()} />);

    await waitFor(() => {
      expect(startAgentLogin).toHaveBeenNthCalledWith(2, nextAgent.id);
      expect(cancelAgentLogin).toHaveBeenCalledWith(agent.id, runningSession.id);
    });
    expect(screen.getByRole('heading', { name: 'Log in to codex-second' })).toBeInTheDocument();
  });
});
