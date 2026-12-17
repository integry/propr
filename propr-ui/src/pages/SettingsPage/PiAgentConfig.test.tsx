import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getManagedAgentConfigPath } from '@propr/shared';
import AgentConfigModal from './AgentConfigModal';
import AgentLoginModal from './AgentLoginModal';
import { sendAgentLoginInput, startAgentLogin } from '../../api/agentLoginApi';
import { getAgentCredentials } from '../../api/agentCredentialApi';
import { buildPiModelId, describePiModel, piApiKeyEnvNames, piLoginProviderChoices } from './piAgentFieldsUtils';
import { AGENT_DEFAULTS } from '../../config/modelDefinitions';

vi.mock('../../api/agentVersionApi', () => ({
  getAgentVersions: vi.fn().mockResolvedValue({
    agentType: 'pi', defaultVersion: '1.6.1', availableTags: [], recentVersions: [],
  }),
}));

vi.mock('../../api/proprApi', () => ({
  getOpenCodeModels: vi.fn().mockResolvedValue({ models: [] }),
}));

vi.mock('../../api/agentLoginApi', () => ({
  startAgentLogin: vi.fn(),
  getAgentLogin: vi.fn(),
  sendAgentLoginInput: vi.fn(),
  cancelAgentLogin: vi.fn(),
}));

vi.mock('../../api/agentCredentialApi', () => ({ getAgentCredentials: vi.fn() }));
vi.mock('../../api/piModelDiscoveryApi', () => ({ discoverPiModels: vi.fn().mockRejectedValue(new Error('Unavailable')) }));

const piAgent = {
  id: 'pi-1', type: 'pi' as const, alias: 'pi', enabled: true, dockerImage: 'propr/agent:test',
  configPath: getManagedAgentConfigPath('pi-1', 'pi'),
  supportedModels: ['pi-openrouter/mistralai/mistral-medium-3-5', 'pi-anthropic/claude-sonnet-5-5'],
  defaultModel: 'pi-openrouter/mistralai/mistral-medium-3-5',
};

describe('Pi agent settings helpers', () => {
  it('builds Pi model ids and lists key variables for the selected providers', () => {
    expect(buildPiModelId('OpenRouter', ' qwen/qwen3-coder ')).toBe('pi-openrouter/qwen/qwen3-coder');
    expect(buildPiModelId('anthropic', '')).toBeUndefined();
    expect(buildPiModelId('bad provider', 'x')).toBeUndefined();
    expect(piApiKeyEnvNames(piAgent.supportedModels, piAgent.defaultModel, { HF_TOKEN: 'x', OTHER: 'y' }))
      .toEqual(['OPENROUTER_API_KEY', 'ANTHROPIC_API_KEY', 'HF_TOKEN']);
    expect(piLoginProviderChoices(piAgent).slice(0, 3)).toEqual(['openrouter', 'anthropic', 'openai-codex']);
  });

  it('describes Pi models by display name and provider label, never the raw id', () => {
    expect(describePiModel('pi-openrouter/qwen/qwen3-coder')).toBe('Qwen3 Coder via OpenRouter');
    expect(describePiModel('pi-anthropic/claude-sonnet-5-5')).toBe('Claude Sonnet 5.5 via Anthropic');
    expect(describePiModel('pi-some-new-host/foo-model-2')).toBe('Foo Model 2 via Some New Host');
  });
});

describe('AgentConfigModal for Pi', () => {
  it.each([
    ['Log in to a provider', true],
    ['Use existing config', false],
  ] as const)('saves a Pi agent with no models when choosing %s', (method, loginAfterSave) => {
    const onSave = vi.fn();
    render(<AgentConfigModal agent={null} existingAliases={[]} onClose={vi.fn()} onSave={onSave} />);

    fireEvent.click(screen.getByRole('button', { name: 'pi' }));
    expect(screen.getByLabelText('ID / Alias')).toHaveValue(AGENT_DEFAULTS.pi.defaultAlias);
    expect(screen.getByRole('button', { name: 'Log in to a provider' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: method }));
    expect(screen.queryByText('Pi Claude Opus 5.5')).not.toBeInTheDocument();
    expect(screen.queryByText('Add a Pi model')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Add Agent/ }));

    const [saved, options] = onSave.mock.calls[0];
    expect(saved).toMatchObject({
      type: 'pi',
      configPath: loginAfterSave ? getManagedAgentConfigPath(saved.id, 'pi') : '~/.pi/agent',
      supportedModels: [],
    });
    expect(saved.defaultModel).toBeUndefined();
    expect(options).toEqual({ loginAfterSave });
  });
});

describe('AgentConfigModal type changes drop hidden provider keys', () => {
  it('a Pi agent switched to Claude does not keep its provider API keys', () => {
    const onSave = vi.fn();
    const agent = { ...piAgent, envVars: { ANTHROPIC_API_KEY: 'sk-ant-test', OPENROUTER_API_KEY: 'sk-or-test', HTTPS_PROXY: 'http://proxy.test' } };
    render(<AgentConfigModal agent={agent} existingAliases={[]} onClose={vi.fn()} onSave={onSave} />);
    expect(screen.getByLabelText(/^ANTHROPIC_API_KEY/)).toHaveValue('sk-ant-test');

    fireEvent.click(screen.getByRole('button', { name: 'claude' }));
    expect(screen.queryByLabelText(/^ANTHROPIC_API_KEY/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    expect(onSave).toHaveBeenCalledTimes(1);
    const [saved] = onSave.mock.calls[0];
    expect(saved.type).toBe('claude');
    // Only the variable that is not a Pi provider key stays.
    expect(saved.envVars).toEqual({ HTTPS_PROXY: 'http://proxy.test' });
  });

  it('a Vibe agent switched to Pi does not keep its hidden Mistral key, and back again', () => {
    const onSave = vi.fn();
    const vibeAgent = {
      id: 'vibe-1', type: 'vibe' as const, alias: 'vibe', enabled: true, dockerImage: 'propr/agent:test', configPath: '~/.vibe',
      supportedModels: AGENT_DEFAULTS.vibe.defaultModels, defaultModel: AGENT_DEFAULTS.vibe.defaultModels[0],
      envVars: { MISTRAL_API_KEY: 'mistral-test' },
    };
    render(<AgentConfigModal agent={vibeAgent} existingAliases={[]} onClose={vi.fn()} onSave={onSave} />);
    expect(screen.getByLabelText('Mistral API Key')).toHaveValue('mistral-test');

    fireEvent.click(screen.getByRole('button', { name: 'pi' }));
    expect(screen.queryByLabelText(/MISTRAL_API_KEY/)).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Pi model provider'), { target: { value: 'openrouter' } });
    fireEvent.change(screen.getByLabelText('Pi model'), { target: { value: 'Pi Mistral Medium 3.5 (OpenRouter)' } });
    fireEvent.click(screen.getByRole('button', { name: /^Add$/ }));
    fireEvent.change(screen.getByLabelText(/^OPENROUTER_API_KEY/), { target: { value: 'sk-or-test' } });

    fireEvent.click(screen.getByRole('button', { name: 'vibe' }));
    expect(screen.getByLabelText('Mistral API Key')).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: 'pi' }));
    expect(screen.queryByLabelText(/^OPENROUTER_API_KEY/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    const [saved] = onSave.mock.calls[0];
    expect(saved.type).toBe('pi');
    expect(saved.envVars).toBeUndefined();
  });
});

describe('AgentLoginModal for Pi', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.mocked(sendAgentLoginInput).mockReset();
    vi.mocked(getAgentCredentials).mockResolvedValue({ agentId: piAgent.id, credentials: [], loginPresent: false });
    vi.mocked(startAgentLogin).mockReset().mockResolvedValue({
      id: 'login-1', agentId: piAgent.id, agentType: 'pi', provider: 'anthropic', apiKey: false, status: 'running',
      output: 'Open https://example.test/oauth to sign in\n',
      createdAt: '2026-11-27T00:00:00.000Z', updatedAt: '2026-11-27T00:00:00.000Z', expiresAt: '2026-11-27T00:10:00.000Z',
    });
  });

  it('chooses the provider and method before starting the login container', async () => {
    render(<AgentLoginModal agent={piAgent} onClose={vi.fn()} />);
    expect(startAgentLogin).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Provider')).toHaveValue('openrouter');

    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'anthropic' } });
    fireEvent.click(screen.getByRole('button', { name: /Sign in with an account/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Start login' }));

    await waitFor(() => expect(startAgentLogin).toHaveBeenCalledWith(piAgent.id, { provider: 'anthropic' }));
    expect(await screen.findByRole('link', { name: 'https://example.test/oauth' })).toBeInTheDocument();
    expect(screen.getByText('anthropic')).toBeInTheDocument();
  });

  it.each([true, false])('guides OpenRouter when the exact callback matches: %s', async sameCallback => {
    const callback = 'http://127.0.0.1:19876/oauth/callback/test-path';
    const target = new URL('https://openrouter.ai/auth');
    target.searchParams.set('callback_url', sameCallback ? callback : 'http://127.0.0.1:19877/oauth/callback/test-path');
    target.searchParams.set('code_challenge', 'synthetic');
    target.searchParams.set('code_challenge_method', 'S256');

    const login = {
      id: 'login-1', agentId: piAgent.id, agentType: 'pi' as const, provider: 'openrouter', status: 'running' as const,
      output: [
        `Listening for OpenRouter OAuth callback on ${callback}`,
        'Open this URL to sign in:',
        target.href,
        'Complete sign-in in your browser. If the browser is on another machine, paste the final redirect URL here.',
        'Complete sign-in in your browser, or paste the authorization code / redirect URL here:',
        `(${callback})`,
      ].join('\n'),
      createdAt: '2026-11-27T00:00:00.000Z', updatedAt: '2026-11-27T00:00:00.000Z', expiresAt: '2026-11-27T00:10:00.000Z',
    };
    vi.mocked(startAgentLogin).mockResolvedValue(login);
    vi.mocked(sendAgentLoginInput).mockResolvedValueOnce({ ...login, status: 'succeeded' });
    render(<AgentLoginModal agent={piAgent} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Sign in with an account/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Start login' }));

    if (!sameCallback) {
      expect(await screen.findByLabelText('Agent login output')).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: callback })).not.toBeInTheDocument();
      expect(screen.queryByRole('link', { name: /Open OpenRouter sign-in/ })).not.toBeInTheDocument();
      return;
    }
    const link = await screen.findByRole('link', { name: /Open OpenRouter sign-in/ });
    expect(link).toHaveAttribute('href', target.href);
    expect(screen.queryByText(callback)).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Agent login output')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Authorization code or redirect URL')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Paste a code or redirect URL instead' }));
    fireEvent.change(screen.getByLabelText('Authorization code or redirect URL'), { target: { value: 'sample-auth-code' } });
    fireEvent.click(screen.getByRole('button', { name: 'Submit response' }));
    expect(sendAgentLoginInput).toHaveBeenCalledWith(piAgent.id, login.id, 'sample-auth-code\n');
    expect(await screen.findByRole('button', { name: 'Done' })).toBeInTheDocument();
  });

  it.each([
    ['openai-codex', 'Open ChatGPT sign-in', [
      'Select OpenAI Codex login method: Device code login (headless)',
      'Open https://auth.openai.com/codex/device and enter code: TEST-CODE',
      'Waiting for authentication...',
    ]],
    ['anthropic', 'Open Anthropic sign-in', [
      'Select Anthropic login method: Copy code login (headless)',
      'Open this URL to sign in:',
      'https://claude.ai/oauth/authorize?code=true&client_id=synthetic-client&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&code_challenge=test-challenge&code_challenge_method=S256&state=synthetic-state',
      'Complete login in your browser, then copy the code Anthropic shows and paste it here.',
      'Paste the code Anthropic shows after you sign in: (code#state):',
    ]],
  ])('guides Pi %s account sign-in without the raw terminal', async (provider, linkName, lines) => {
    const login = {
      id: 'login-1', agentId: piAgent.id, agentType: 'pi' as const, provider, status: 'running' as const,
      output: lines.join('\n'),
      createdAt: '2026-11-27T00:00:00.000Z', updatedAt: '2026-11-27T00:00:00.000Z', expiresAt: '2026-11-27T00:10:00.000Z',
    };
    vi.mocked(startAgentLogin).mockResolvedValue(login);
    vi.mocked(sendAgentLoginInput).mockResolvedValueOnce({ ...login, status: 'succeeded' });

    render(<AgentLoginModal agent={piAgent} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: provider } });
    fireEvent.click(screen.getByRole('button', { name: /Sign in with an account/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Start login' }));
    expect(await screen.findByRole('link', { name: new RegExp(linkName) })).toBeInTheDocument();
    expect(screen.queryByLabelText('Agent login output')).not.toBeInTheDocument();
    if (provider === 'anthropic') {
      fireEvent.change(screen.getByLabelText('Confirmation code'), { target: { value: 'sample-auth-code#sample-state' } });
      fireEvent.click(screen.getByRole('button', { name: 'Submit code' }));
      expect(sendAgentLoginInput).toHaveBeenLastCalledWith(piAgent.id, login.id, 'sample-auth-code#sample-state\n');
      expect(await screen.findByRole('button', { name: 'Done' })).toBeInTheDocument();
    } else {
      expect(screen.getByText('TEST-CODE')).toBeInTheDocument();
      expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    }
  });

  it.each(['', 'https://company.ghe.com/'])('guides Pi Copilot’s GitHub domain prompt: %s', async target => {
    const login = {
      id: 'login-1', agentId: piAgent.id, agentType: 'pi' as const, provider: 'github-copilot', status: 'running' as const,
      output: 'GitHub Enterprise URL/domain (blank for github.com) (company.ghe.com):',
      createdAt: '2026-11-27T00:00:00.000Z', updatedAt: '2026-11-27T00:00:00.000Z', expiresAt: '2026-11-27T00:10:00.000Z',
    };
    vi.mocked(startAgentLogin).mockResolvedValue(login);
    vi.mocked(sendAgentLoginInput).mockResolvedValueOnce({
      ...login,
      output: 'Open https://github.com/login/device and enter code: TEST-CODE\nWaiting for authentication...',
    });

    render(<AgentLoginModal agent={piAgent} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'github-copilot' } });
    fireEvent.click(screen.getByRole('button', { name: /Sign in with an account/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Start login' }));
    const domain = await screen.findByLabelText('GitHub Enterprise domain (optional)');
    expect(screen.queryByLabelText('Agent login output')).not.toBeInTheDocument();

    fireEvent.change(domain, { target: { value: 'https://trusted.ghe.com@elsewhere.example' } });
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
    expect(domain).toHaveAttribute('aria-invalid', 'true');
    fireEvent.change(domain, { target: { value: target } });
    fireEvent.click(screen.getByRole('button', { name: target ? /^Continue$/ : 'Continue with GitHub.com' }));
    expect(sendAgentLoginInput).toHaveBeenLastCalledWith(piAgent.id, login.id, target ? 'company.ghe.com\n' : '\n');
    if (!target) {
      expect(await screen.findByRole('link', { name: /Open GitHub sign-in/ })).toHaveAttribute('href', 'https://github.com/login/device');
      expect(screen.getByText('TEST-CODE')).toBeInTheDocument();
      expect(screen.queryByLabelText('Agent login output')).not.toBeInTheDocument();
      expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    } else {
      expect(await screen.findByLabelText('Agent login output')).toHaveTextContent('TEST-CODE');
      expect(screen.queryByRole('link', { name: /Open GitHub sign-in/ })).not.toBeInTheDocument();
    }
  });

  it('presents the default model’s provider first and shows what each login unlocks', () => {
    const opus = 'pi-anthropic/claude-opus-5-5';
    const sonnet = 'pi-anthropic/claude-sonnet-5-5';
    const astra = 'pi-openai-codex/gpt-6.2-astra';
    render(<AgentLoginModal agent={{ ...piAgent, defaultModel: opus, supportedModels: [astra, opus, sonnet] }} onClose={vi.fn()} />);
    const select = screen.getByRole('combobox', { name: 'Provider' });
    expect(select).toHaveValue('anthropic');
    expect(screen.getAllByRole('option')[0]).toHaveTextContent('Anthropic (default model provider)');
    expect(select).toHaveAccessibleDescription('Unlocks Pi Claude Opus 5.5, Pi Claude Sonnet 5.5.');

    fireEvent.change(select, { target: { value: 'openai-codex' } });
    expect(select).toHaveAccessibleDescription('Unlocks Pi GPT-6.2 Astra. The default model, Pi Claude Opus 5.5, requires a login for Anthropic.');
    expect(startAgentLogin).not.toHaveBeenCalled();
  });

  it('prefers the first selected provider missing credentials and labels existing logins', async () => {
    vi.mocked(getAgentCredentials).mockResolvedValue({
      agentId: piAgent.id, credentials: [], loginPresent: true, piProviders: ['openrouter'],
    });
    render(<AgentLoginModal agent={piAgent} onClose={vi.fn()} />);
    await screen.findByRole('option', { name: /OpenRouter · Logged in/ });
    expect(screen.getByLabelText('Provider')).toHaveValue('anthropic');
  });

  it('recomputes the method whenever the resolved provider changes, including typed custom ids', async () => {
    render(<AgentLoginModal agent={piAgent} onClose={vi.fn()} />);
    const accountButton = () => screen.getByRole('button', { name: /Sign in with an account/ });
    const apiKeyButton = () => screen.getByRole('button', { name: /Save an API key/ });

    // A key-only provider forces the API-key method.
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'google' } });
    expect(apiKeyButton()).toHaveAttribute('aria-pressed', 'true');

    // "Other provider…" with a typed id that has an account sign-in: back to the account method.
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: '__other__' } });
    fireEvent.change(screen.getByLabelText('Pi provider id'), { target: { value: 'Anthropic' } });
    expect(accountButton()).toBeEnabled();
    expect(accountButton()).toHaveAttribute('aria-pressed', 'true');

    // A typed key-only id switches it to the API key, and a typed unknown id resets to the account default.
    fireEvent.change(screen.getByLabelText('Pi provider id'), { target: { value: 'google' } });
    expect(apiKeyButton()).toHaveAttribute('aria-pressed', 'true');
    expect(accountButton()).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Pi provider id'), { target: { value: 'custom-fixture' } });
    expect(accountButton()).toHaveAttribute('aria-pressed', 'true');

    // A choice made for one provider applies to it only.
    fireEvent.click(apiKeyButton());
    fireEvent.change(screen.getByLabelText('Pi provider id'), { target: { value: 'anthropic' } });
    expect(accountButton()).toHaveAttribute('aria-pressed', 'true');
    fireEvent.change(screen.getByLabelText('Pi provider id'), { target: { value: 'custom-fixture' } });
    expect(apiKeyButton()).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Start login' }));
    await waitFor(() => expect(startAgentLogin).toHaveBeenCalledWith(piAgent.id, { provider: 'custom-fixture', apiKey: true }));
  });

  it('requests an API-key login for providers without an account sign-in', async () => {
    render(<AgentLoginModal agent={piAgent} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'google' } });
    expect(screen.getByRole('button', { name: /Sign in with an account/ })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Start login' }));
    await waitFor(() => expect(startAgentLogin).toHaveBeenCalledWith(piAgent.id, { provider: 'google', apiKey: true }));
  });
});
