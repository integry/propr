import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentConfig } from '../../api/proprApi';
import AgentCard from './AgentCard';
import { getAgentTankUsage } from '../../api/revertApi';

vi.mock('../../api/revertApi', () => ({ getAgentTankUsage: vi.fn() }));
// The quota panel subscribes to live usage updates; the card is always mounted under a socket.
vi.mock('../../contexts/useSocket', () => ({
  useOptionalSocket: () => null,
  useSocket: () => ({
    isConnected: true,
    onActivityUpdate: () => () => undefined,
    onUsageUpdate: () => () => undefined,
  }),
}));

const agent: AgentConfig = {
  id: 'claude-1',
  type: 'claude',
  alias: 'claude',
  enabled: true,
  dockerImage: 'propr/agent:test',
  configPath: '~/.claude',
  supportedModels: ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-opus-4-6'],
  defaultModel: 'claude-opus-5-6',
};

function renderCard(overrides: Partial<React.ComponentProps<typeof AgentCard>> = {}) {
  const callbacks = {
    onLogin: vi.fn(),
    onEdit: vi.fn(),
    onDelete: vi.fn(),
    onToggle: vi.fn(),
    onSelectModel: vi.fn(),
  };
  render(<AgentCard agent={agent} {...callbacks} {...overrides} />);
  return callbacks;
}

afterEach(() => vi.unstubAllGlobals());

describe('AgentCard', () => {
  it('ignores a stale account label from an older health response', () => {
    const staleResponse = { agentId: 'one', status: 'ready' as const, accountIdentifier: 'private@example.test' };
    renderCard({
      agent: { ...agent, id: 'one', type: 'codex', alias: 'work' },
      health: staleResponse,
    });
    expect(screen.getByText('Ready', { exact: true })).toBeVisible();
    expect(screen.queryByText('private@example.test')).not.toBeInTheDocument();
  });

  it('does not show local image preparation for Dot even with a stale API status', () => {
    const dot: AgentConfig = {
      ...agent, id: 'dot-1', alias: 'my-dot-worker', type: 'dot',
      supportedModels: ['dot-gpt-6.3-astra'], defaultModel: 'dot-gpt-6.3-astra',
    };
    renderCard({
      agent: dot,
      health: { agentId: dot.id, status: 'error', errorCode: 'runtime_unavailable', dotSetupStatus: 'worker_not_configured' },
      cliVersionState: {
        agentId: dot.id, alias: dot.alias, type: 'dot', status: 'preparing',
        configuredVersion: null, effectiveVersion: null,
      },
    });
    expect(screen.getByText('Dot worker setup', { exact: true })).not.toBeVisible();
    expect(screen.getByRole('status')).toHaveTextContent('Needs setup');
    fireEvent.click(screen.getByRole('button', { name: 'Expand my-dot-worker configuration and models' }));
    expect(screen.getByText('Dot worker setup', { exact: true })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Collapse my-dot-worker configuration and models' }));
    expect(screen.getByText('Dot worker setup', { exact: true })).not.toBeVisible();
    expect(screen.queryByTestId('agent-cli-version-status')).not.toBeInTheDocument();
  });

  it('shows GLM 5.4 first and keeps GLM 5.3 selectable under legacy models', () => {
    renderCard({ agent: {
      ...agent, type: 'vibe', alias: 'vibe', defaultModel: 'mistral-medium-3.5',
      supportedModels: ['mistral-medium-3.5', 'zai-glm-5-3', 'zai-glm-5-4'],
    } });
    fireEvent.click(screen.getByRole('button', { name: 'Expand vibe models' }));
    expect(screen.getByRole('button', { name: /^Select GLM 5\.4 from vibe/ })).toBeInTheDocument();
    expect(screen.queryByText('GLM 5.3')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show 1 legacy model' }));
    expect(screen.getByRole('button', { name: /^Select GLM 5\.3 from vibe/ })).toBeInTheDocument();
  });

  it('folds the legacy Pi GPT-6.2 Astra preset below Pi GPT-6.3 Astra', () => {
    const astra63 = 'pi-openai-codex/gpt-6.3-astra';
    const astra62 = 'pi-openai-codex/gpt-6.2-astra';
    renderCard({ agent: { ...agent, type: 'pi', alias: 'pi', defaultModel: astra63, supportedModels: [astra63, astra62] } });
    fireEvent.click(screen.getByRole('button', { name: 'Expand pi models' }));
    expect(screen.getByRole('button', { name: /^Select Pi GPT-6\.3 Astra from pi/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Select Pi GPT-6\.2 Astra from pi/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show 1 legacy model' }));
    expect(screen.getByRole('button', { name: /^Select Pi GPT-6\.2 Astra from pi/ })).toBeInTheDocument();
  });

  it('folds the legacy Pi Claude Opus/Sonnet 5.5 presets below the 5.6 models', () => {
    const opus56 = 'pi-anthropic/claude-opus-5-6';
    const sonnet56 = 'pi-anthropic/claude-sonnet-5-6';
    const supportedModels = [opus56, sonnet56, 'pi-anthropic/claude-opus-5-5', 'pi-anthropic/claude-sonnet-5-5'];
    renderCard({ agent: { ...agent, type: 'pi', alias: 'pi', defaultModel: opus56, supportedModels } });
    fireEvent.click(screen.getByRole('button', { name: 'Expand pi models' }));
    expect(screen.getByRole('button', { name: /^Select Pi Claude Opus 5\.6 from pi/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Select Pi Claude Sonnet 5\.6 from pi/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Select Pi Claude Opus 5\.5 from pi/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Select Pi Claude Sonnet 5\.5 from pi/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show 2 legacy models' }));
    expect(screen.getByRole('button', { name: /^Select Pi Claude Opus 5\.5 from pi/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Select Pi Claude Sonnet 5\.5 from pi/ })).toBeInTheDocument();
  });

  it.each(['not_ready', 'invalid'] as const)('leaves Pi models selectable when only the store reports %s', status => {
    const defaultModel = 'pi-openai-codex/gpt-6.3-astra';
    const customModel = 'pi-custom/local-model';
    const { onSelectModel } = renderCard({
      agent: { ...agent, type: 'pi', alias: 'pi', defaultModel, supportedModels: [defaultModel, customModel] },
      health: {
        agentId: agent.id, status: 'ready', model: defaultModel,
        credentials: {
          status: 'ready', provider: 'openai-codex', checkedProvider: 'openai-codex',
          providerStatuses: { 'openai-codex': 'ready', custom: status },
        },
      },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Expand pi models' }));
    expect(screen.queryByText(/Available after login/)).not.toBeInTheDocument();
    const custom = screen.getByRole('button', { name: 'Select Local Model from pi in Playground' });
    expect(custom).toBeEnabled();
    fireEvent.click(custom);
    expect(onSelectModel).toHaveBeenCalledWith(agent.id, customModel);
  });

  it.each([undefined, { agentId: agent.id, status: 'ready' as const, model: 'probe' },
    { agentId: agent.id, status: 'error' as const, errorCode: 'auth_required' as const }])('labels disabled providers Inactive even with stale health (%j)', health => {
    renderCard({ agent: { ...agent, type: 'vibe', alias: 'vibe', enabled: false }, health });
    const inactive = screen.getByRole('status');
    expect(inactive).toHaveTextContent('Inactive');
    expect(inactive).toHaveClass('text-slate-400');
    expect(inactive.closest('.coding-agent-header')).not.toBeNull();
    expect(screen.queryByText('Ready')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps Ready in the header without a body status row, including when collapsed', () => {
    renderCard({ health: { agentId: agent.id, status: 'ready', model: 'probe' } });
    const ready = screen.getByText('Ready');
    expect(ready.closest('.coding-agent-header')).not.toBeNull();
    expect(ready).toHaveAttribute('title', 'Checked with Probe');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Collapse claude models' }));
    expect(ready).toBeVisible();
  });

  it('offers login only for authentication failures and keeps retries neutral', () => {
    const onRecheck = vi.fn();
    const callbacks = renderCard({ health: { agentId: agent.id, status: 'error', errorCode: 'auth_required', error: 'Session expired' }, onRecheck });
    expect(screen.getByRole('alert')).toHaveTextContent('Authentication expired');
    fireEvent.click(screen.getByRole('button', { name: 'Log in' }));
    expect(callbacks.onLogin).toHaveBeenCalledOnce();
    const retry = screen.getByRole('button', { name: 'Check again' });
    expect(retry).toHaveClass('border-slate-300', 'text-slate-700', 'bg-white', 'hover:bg-slate-50');
    fireEvent.click(retry);
    expect(onRecheck).toHaveBeenCalledOnce();
    expect(screen.queryByRole('button', { name: 'View Quota / Usage' })).not.toBeInTheDocument();
  });

  it('says "Not signed in" rather than "Authentication expired" when no credentials are stored', () => {
    const error = 'No credentials are stored for this agent. Paste an API key or token under Edit agent → Credentials, or log in.';
    renderCard({ health: { agentId: agent.id, status: 'error', errorCode: 'auth_required', error }, onRecheck: vi.fn() });
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Not signed in');
    expect(alert).not.toHaveTextContent('Authentication expired');
    expect(alert).toHaveTextContent('No credentials are stored for this agent');
    expect(screen.getByRole('button', { name: 'Log in' })).toBeInTheDocument();
  });

  it('explains an Antigravity login kept in the OS keyring and keeps the managed login offer', () => {
    const error = "agy stores its login in the OS keyring on desktops, which ProPR containers can't read. Sign in once with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy`, or use ProPR's managed login.";
    renderCard({ agent: { ...agent, type: 'antigravity', alias: 'antigravity' }, health: { agentId: agent.id, status: 'error', errorCode: 'auth_required', error }, onRecheck: vi.fn() });
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Login not readable by agent containers');
    expect(alert).not.toHaveTextContent('Authentication expired');
    expect(alert.querySelector('code')).toHaveTextContent(/^AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy$/);
    expect(screen.getByRole('button', { name: 'Log in' })).toBeInTheDocument();
  });

  it('shows the Claude reset time in UTC instead of Unix seconds', () => {
    const error = 'Claude usage limit reached. Limit resets at timestamp 1797436800.';
    renderCard({ health: { agentId: agent.id, status: 'error', errorCode: 'rate_limit', error } });
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Claude usage limit reached. Resets Dec 16 at 16:00 UTC.');
    expect(alert).not.toHaveTextContent(/timestamp|1797436800/);
  });

  it('keeps the correct day and seconds across UTC midnight', () => {
    const error = 'Claude usage limit reached. Limit resets at timestamp 1797465605.';
    renderCard({ health: { agentId: agent.id, status: 'error', errorCode: 'rate_limit', error } });
    expect(screen.getByRole('alert')).toHaveTextContent('Resets Dec 17 at 00:00:05 UTC.');
  });

  it.each([
    'Claude usage limit reached. Limit resets at timestamp unknown.',
    'Claude usage limit reached. Limit resets at timestamp 1797436800000.',
    'HTTP 429. Try again in 15 minutes.',
  ])('preserves other rate-limit messages: %s', error => {
    renderCard({ health: { agentId: agent.id, status: 'error', errorCode: 'rate_limit', error } });
    expect(screen.getByRole('alert')).toHaveTextContent(error);
  });

  it.each([
    ['Analysis failed: error: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 93h37m0s.\nAGY_ERROR: {"short_error":"RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 93h37m0s.","error_id":"internal"}', 'Antigravity quota resets in 3 days and 21 hours.'],
    ['AGY_ERROR: {"short_error":"RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 1m5s.","error_id":"internal"}', 'Antigravity quota resets in 1m 5s.'],
    ['Antigravity quota resets in 70h 19m 9s.', 'Antigravity quota resets in 2 days and 22 hours.'],
    ['Individual quota reached. Resets in 24h0s.', 'Antigravity quota resets in 1 day.'],
    ['Individual quota reached. Resets in 25h5m.', 'Antigravity quota resets in 1 day and 1 hour.'],
    ['Antigravity quota resets in 23h 59m 9s.', 'Antigravity quota resets in 23h 59m 9s.'],
    ['Try again in 70h 19m 9s.', 'Try again in 70h 19m 9s.'],
    ['Analysis failed: error: Try again after 14:00 UTC. AGY_ERROR: {"error_id":"internal"', 'Try again after 14:00 UTC.'],
    ['AGY_ERROR: {"error_id":"internal"}', 'Antigravity rate limit reached.'],
    ['AGY_ERROR: {"short_error":"HTTP 429. Try again after 14:00 UTC.","error_id":"internal"}', 'HTTP 429. Try again after 14:00 UTC.'],
    ['AGY_ERROR HTTP 429. Retry after 14:00 UTC.', 'HTTP 429. Retry after 14:00 UTC.'],
    ['Analysis failed: HTTP 429.\nAGY_ERROR: {"short_error":"Individual quota reached. Resets in 25m."}', 'Antigravity quota resets in 25m.'],
    ['Individual quota reached. Resets in 25m. A second account can still be used. AGY_ERROR: {"error_id":"internal"}', 'Antigravity quota resets in 25m. A second account can still be used.'],
    ['Try a different model.\nAGY_ERROR: {"short_error":"HTTP 429. Please retry after 14:00 UTC."}', 'Try a different model. Please retry after 14:00 UTC.'],
    ['Try a different model.\nAGY_ERROR: {"short_error":"HTTP 429: Please retry after 14:00 UTC."}', 'Try a different model. Please retry after 14:00 UTC.'],
    ['Try a different model.\nAGY_ERROR: {"short_error":"HTTP 429\\nPlease retry after 14:00 UTC."}', 'Try a different model. Please retry after 14:00 UTC.'],
    ['Try a different model.\nAGY_ERROR: {"short_error":"HTTP 429\\r\\nPlease retry after 14:00 UTC."}', 'Try a different model. Please retry after 14:00 UTC.'],
    ['HTTP 429: Please retry after 14:00 UTC.\nAGY_ERROR: {"short_error":"Retry after 14:00 UTC."}', 'HTTP 429: Please retry after 14:00 UTC.'],
    ['Please retry after 14:00 UTC.\nAGY_ERROR: {"short_error":"Retry after 14:00 UTC."}', 'Please retry after 14:00 UTC.'],
    [`AGY_ERROR: ${JSON.stringify({ error_id: 'internal', short_error: 'Please retry after 14:00 UTC.', details: 'x'.repeat(2000) })}`.slice(0, 2000), 'Please retry after 14:00 UTC.'],
    ['AGY_ERROR: {"nested":{"short_error":"operational","trace":"omitted"},"short_error":"Please retry after 14:00 UTC.","details":', 'Please retry after 14:00 UTC.'],
    ['AGY_ERROR: {"nested":{"short_error":"operational","trace":"omitted"},"short_error":"Please retry after 14:00', 'Antigravity rate limit reached.'],
    ['AGY_ERROR: {"short_error":"Request ID: internal"}', 'Antigravity rate limit reached.'],
    ['AGY_ERROR: {"details":{"short_error":"internal","trace":"cut', 'Antigravity rate limit reached.'],
    ['AGY_ERROR: {"short_error":"Please retry after 14:00', 'Antigravity rate limit reached.'],
    ['AGY_ERROR: {"short_error":"Error ID: secret","trace":"cut', 'Antigravity rate limit reached.'],
    ['Try a different model.\nAGY_ERROR: {"short_error":"HTTP 429. Retry after 14:00 UTC."}', 'Try a different model. Retry after 14:00 UTC.'],
    ['Try a different model.\nAGY_ERROR: {"short_error":"HTTP 429. Try again in 1.5 hours. Additional text.","error_id":"internal"}', 'Try a different model. Try again in 1.5 hours.'],
    ['AGY_ERROR: {"short_error":"Try again in 10 minutes. Error ID: secret"}', 'Antigravity rate limit reached.'],
    [`AGY_ERROR: ${JSON.stringify({ short_error: '{"error_id":"internal"}' })}`, 'Antigravity rate limit reached.'],
    ['AGY_ERROR: {"short_error":"Try again later. 12345678-9abc-4def-8abc-123456789abc"}', 'Antigravity rate limit reached.'],
    ['HTTP 429. Try again in 15 minutes.', 'HTTP 429. Try again in 15 minutes.'],
  ])('shows only the user-facing Antigravity rate limit: %s', (error, message) => {
    const onRecheck = vi.fn();
    renderCard({ agent: { ...agent, type: 'antigravity', alias: 'my-agent' }, health: { agentId: agent.id, status: 'error', errorCode: 'rate_limit', error }, onRecheck });
    expect(screen.getByRole('alert').textContent).toBe(`Rate limit exceeded${message}`);
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(onRecheck).toHaveBeenCalledOnce();
  });

  it('opens provider usage for rate limits without offering login in the alert or menu', async () => {
    vi.mocked(getAgentTankUsage).mockResolvedValue({ enabled: true, agents: {
      antigravity: { name: 'antigravity', usage: { models: [{ model: 'Gemini Flash', percentUsed: 100, resetsIn: '2h' }] } },
      codex: { name: 'codex', usage: { session: { percent: 20 } } },
    } });
    const callbacks = renderCard({ agent: { ...agent, type: 'antigravity', alias: 'antigravity' }, health: { agentId: agent.id, status: 'error', errorCode: 'rate_limit', error: 'HTTP 429' }, onRecheck: vi.fn() });
    expect(screen.getByRole('alert')).toHaveTextContent('Rate limit exceeded');
    expect(screen.queryByRole('button', { name: 'Log in' })).not.toBeInTheDocument();
    expect(getAgentTankUsage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'View Quota / Usage' }));
    const usage = screen.getByRole('region', { name: 'antigravity quota / usage' });
    expect(await within(usage).findByText('100%')).toBeVisible();
    expect(within(usage).getByText('Gemini Flash')).toBeVisible();
    expect(within(usage).queryByText('Codex')).not.toBeInTheDocument();
    expect(callbacks.onLogin).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'More actions for antigravity' }));
    expect(screen.queryByRole('menuitem', { name: 'Log in' })).not.toBeInTheDocument();
  });

  it('explains when usage tracking is disabled instead of presenting an empty action', async () => {
    vi.mocked(getAgentTankUsage).mockResolvedValue({ enabled: false });
    renderCard({ health: { agentId: agent.id, status: 'error', errorCode: 'rate_limit' } });
    fireEvent.click(screen.getByRole('button', { name: 'View Quota / Usage' }));
    expect(await screen.findByText(/Usage tracking is disabled/)).toBeVisible();
  });

  it('does not offer login for unrelated health failures', () => {
    renderCard({ health: { agentId: agent.id, status: 'error', errorCode: 'unknown', error: 'Check timed out' }, onRecheck: vi.fn() });
    expect(screen.getByRole('alert')).toHaveTextContent('Agent unavailable');
    expect(screen.queryByRole('button', { name: 'Log in' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check again' })).toBeEnabled();
  });

  it('copies one short alias per model and uses the human-readable name in its tooltip', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const callbacks = renderCard();
    const chip = screen.getByRole('button', { name: 'Copy opus56' });
    expect(chip).toHaveTextContent('opus56');
    expect(chip).toHaveAttribute('title', expect.stringContaining('Claude Opus 5.6'));
    expect(screen.queryByText('claude-opus-5-6')).not.toBeInTheDocument();
    expect(screen.queryByText('ID / Alias')).not.toBeInTheDocument();
    expect(screen.queryByText('Context')).not.toBeInTheDocument();
    expect(screen.getByText('Default')).toBeInTheDocument();

    fireEvent.click(chip);
    await waitFor(() => expect(chip).toHaveTextContent('Copied'));
    expect(writeText).toHaveBeenCalledWith('opus56');
    expect(callbacks.onSelectModel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Select Claude Opus 5.6 from claude in Playground' }));
    expect(callbacks.onSelectModel).toHaveBeenCalledWith(agent.id, 'claude-opus-5-6');
  });

  it('humanizes a custom model without exposing its ID as a copy alias', () => {
    renderCard({ agent: { ...agent, supportedModels: ['custom-model'] } });
    expect(screen.getByText('Custom Model')).toHaveAttribute('title', 'Custom Model');
    expect(screen.queryByRole('button', { name: 'Copy custom-model' })).not.toBeInTheDocument();
    expect(screen.queryByText('custom-model')).not.toBeInTheDocument();
  });

  it('folds a provider independently and retains its legacy-model disclosure state', () => {
    renderCard();
    expect(screen.getByText('(2 models)')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show 1 legacy model' }));
    fireEvent.click(screen.getByRole('button', { name: 'Collapse claude models' }));
    expect(screen.queryByRole('button', { name: 'Copy opus56' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Expand claude models' })).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(screen.getByRole('button', { name: 'Expand claude models' }));
    expect(screen.getByRole('button', { name: 'Copy opus46' })).toBeVisible();
  });

  it.each(['vibe', 'antigravity', 'opencode'] as const)('starts %s collapsed without disabling its toggle', type => {
    const callbacks = renderCard({ agent: { ...agent, type, alias: type } });
    expect(screen.getByRole('button', { name: `Expand ${type} models` })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('button', { name: 'Copy opus56' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: `Enable ${type}` }));
    expect(callbacks.onToggle).toHaveBeenCalledOnce();
    expect(screen.getByRole('button', { name: `Expand ${type} models` })).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(screen.getByRole('button', { name: `Expand ${type} models` }));
    expect(screen.getByRole('button', { name: 'Copy opus56' })).toBeVisible();
  });

  it('keeps administrative actions in an overflow menu with keyboard navigation and dismissal', () => {
    const callbacks = renderCard();
    const trigger = screen.getByRole('button', { name: 'More actions for claude' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    fireEvent.click(trigger);
    const login = screen.getByRole('menuitem', { name: 'Log in' });
    expect(login).toHaveFocus();
    fireEvent.keyDown(login, { key: 'ArrowDown' });
    expect(screen.getByRole('menuitem', { name: 'Edit agent' })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    for (const [label, callback] of [
      ['Log in', callbacks.onLogin],
      ['Edit agent', callbacks.onEdit],
      ['Delete provider', callbacks.onDelete],
    ] as const) {
      fireEvent.click(trigger);
      fireEvent.click(screen.getByRole('menuitem', { name: label }));
      expect(callback).toHaveBeenCalledOnce();
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    }
    fireEvent.click(trigger);
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Collapse claude models' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('allows inspection in read-only mode while disabling all administrative actions', () => {
    renderCard({ readOnly: true });
    expect(screen.getByRole('checkbox', { name: 'Enable claude' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'More actions for claude' }));
    within(screen.getByRole('menu')).getAllByRole('menuitem').forEach(item => expect(item).toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: 'Collapse claude models' }));
    expect(screen.getByRole('button', { name: 'Expand claude models' })).toBeEnabled();
  });

  it('omits login for providers that do not support it', () => {
    renderCard({ agent: { ...agent, type: 'vibe', alias: 'vibe' } });
    fireEvent.click(screen.getByRole('button', { name: 'More actions for vibe' }));
    expect(screen.queryByRole('menuitem', { name: 'Log in' })).not.toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Edit agent' })).toBeEnabled();
  });
});
