import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getAgentTankUsage } from '../api/revertApi';
import type { AgentTankUsageResponse } from '../api/revertApi';
import AgentTankSidebar, { EXPANDED_AGENTS_STORAGE_KEY } from './AgentTankSidebar';

vi.mock('../api/revertApi', () => ({
  getAgentTankUsage: vi.fn(),
  refreshAgentTank: vi.fn(),
}));

vi.mock('../contexts/useSocket', () => ({
  useSocket: () => ({
    isConnected: true,
    onActivityUpdate: () => () => undefined,
    onNotificationUpdate: () => () => undefined,
    onUsageUpdate: () => () => undefined,
  }),
  useOptionalSocket: () => null,
}));

const mockGetAgentTankUsage = vi.mocked(getAgentTankUsage);

const usageResponse = (): AgentTankUsageResponse => ({
  enabled: true,
  agents: {
    claude: {
      name: 'claude',
      usage: {
        session: { percent: 17, resetsIn: '2h 14m' },
        weeklyAll: { percent: 58, resetsIn: '3d 4h' },
      },
    },
    codex: {
      name: 'codex',
      usage: {
        fiveHour: { percentUsed: 12, resetsIn: '3h 41m' },
        weekly: { percent: 64, resetsIn: '5d 2h' },
      },
    },
  },
});

async function renderSidebar(): Promise<void> {
  render(<AgentTankSidebar />);
  await waitFor(() => expect(screen.queryByTestId('usage-loading')).not.toBeInTheDocument());
  await screen.findByText('Usage');
}

function providerRow(name: string): HTMLElement {
  return screen.getByRole('button', { name: new RegExp(name) });
}

describe('AgentTankSidebar when a provider quota fetch fails', () => {
  afterEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  it('shows a neutral leaf row for a missing reading, even with its account saved as expanded', async () => {
    const error = 'The latest usage probe did not return a valid measurement for this account.';
    mockGetAgentTankUsage.mockResolvedValue({
      enabled: true, mode: 'bundled',
      agents: { grok: { name: 'grok', accountProvider: 'grok', accountState: 'error', usage: {}, windows: [], error } },
    });
    localStorage.setItem(EXPANDED_AGENTS_STORAGE_KEY, '["grok"]');

    await renderSidebar();

    expect(screen.getByText('Grok')).toBeInTheDocument();
    expect(screen.getByText('No quota reading')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByText('The latest quota check did not return a reading.')).toHaveClass('sr-only');
    expect(screen.queryByRole('button', { name: /Grok/ })).not.toBeInTheDocument();
    expect(screen.queryByTestId('usage-row-error')).not.toBeInTheDocument();
    expect(screen.queryByText(/Login expired|Auth error/)).not.toBeInTheDocument();

    render(<AgentTankSidebar layout="summary" onOpenDetails={vi.fn()} />);
    expect(await screen.findByTestId('usage-summary')).toHaveTextContent('Grok No quota reading');
  });

  it('still expands real auth and timeout explanations', async () => {
    mockGetAgentTankUsage.mockResolvedValue({
      enabled: true, mode: 'bundled',
      agents: {
        grok: { name: 'grok', accountProvider: 'grok', accountState: 'error', usage: {}, error: 'Usage API authentication failed.' },
        opencode: { name: 'opencode', accountProvider: 'opencode', accountState: 'error', usage: {}, error: 'Usage API timed out.' },
      },
    });
    localStorage.setItem(EXPANDED_AGENTS_STORAGE_KEY, '[]');
    await renderSidebar();

    const grok = providerRow('Grok');
    const opencode = providerRow('OpenCode');
    expect(within(grok).getByText('Auth error')).toBeInTheDocument();
    expect(within(opencode).getByText('Timed out')).toBeInTheDocument();
    fireEvent.click(grok);
    fireEvent.click(opencode);
    expect(screen.getAllByTestId('usage-row-error').map(element => element.textContent)).toEqual([
      'Usage API authentication failed.', 'Usage API timed out.',
    ]);
  });

  it('shows the scoped account reason rather than the generic unavailable label', async () => {
    mockGetAgentTankUsage.mockResolvedValue({
      enabled: true, mode: 'bundled',
      agents: { archer: { name: 'archer', accountProvider: 'claude', accountState: 'error', usage: {},
        error: 'Usage API rate limited; retrying in 600s.' } },
    });
    localStorage.setItem(EXPANDED_AGENTS_STORAGE_KEY, '[]');
    await renderSidebar();
    const row = providerRow('archer');
    expect(within(row).getByText('Rate limited')).toHaveAttribute('title', 'Usage API rate limited; retrying in 10m.');
    fireEvent.click(row);
    expect(screen.getByTestId('usage-row-error')).toHaveTextContent('retrying in 10m');
  });

  it('keeps saved account measurements when the latest probe found no reading', async () => {
    const error = 'The latest usage probe did not return a valid measurement for this account.';
    const measured = new Date(Date.now() - 12 * 60_000).toISOString();
    mockGetAgentTankUsage.mockResolvedValue({
      enabled: true, mode: 'bundled', measuredAt: { grok: measured }, stale: ['grok'],
      agents: { grok: { name: 'grok', accountProvider: 'grok', accountState: 'error', usage: {}, error,
        windows: [{ type: 'session', label: 'Session', used_percent: 28, remaining_percent: 72,
          model: null, resets_at: null, resets_in_seconds: null }] } },
    });
    localStorage.setItem(EXPANDED_AGENTS_STORAGE_KEY, '[]');
    await renderSidebar();

    const row = providerRow('Grok');
    expect(within(row).getByText('28%')).toBeInTheDocument();
    expect(row.parentElement).toHaveAttribute('data-stale', 'true');
    fireEvent.click(row);
    expect(screen.getByText('28%')).toBeInTheDocument();
    expect(screen.queryByTestId('usage-row-error')).not.toBeInTheDocument();
  });

  it('keeps stale account percentages with their own humanized reason even for a provider-named alias', async () => {
    const measured = new Date(Date.now() - 12 * 60_000).toISOString();
    mockGetAgentTankUsage.mockResolvedValue({
      enabled: true, mode: 'bundled', measuredAt: { claude: measured }, stale: ['claude'],
      agents: { claude: { name: 'claude', accountProvider: 'claude', accountState: 'error', usage: {},
        error: 'Claude usage API rate limited; retrying in 600s.',
        windows: [{ type: 'session', label: 'Session', used_percent: 28, remaining_percent: 72,
          model: null, resets_at: null, resets_in_seconds: null }] } },
    });
    localStorage.setItem(EXPANDED_AGENTS_STORAGE_KEY, '[]');
    await renderSidebar();
    const row = providerRow('Claude');
    expect(within(row).getByText('28%')).toBeInTheDocument();
    expect(row.parentElement).toHaveAttribute('data-stale', 'true');
    expect(row.parentElement?.title).toMatch(/rate limited; retrying in 10m/);
  });

  it('shows a clear status label and expandable reason instead of bare Error when quota fetch fails', async () => {
    mockGetAgentTankUsage.mockResolvedValue({
      enabled: true,
      mode: 'bundled',
      agents: {
        claude: {
          name: 'claude',
          usage: {},
          error: 'Claude usage API rate limited (HTTP 429, retry after 1286s)',
        },
        codex: usageResponse().agents!.codex,
      },
    });

    await renderSidebar();

    const claude = providerRow('Claude');
    expect(within(claude).getByText('Rate limited')).toBeInTheDocument();
    expect(claude.parentElement).toHaveAttribute('title', 'Claude usage API rate limited (HTTP 429, retry after 22m)');

    fireEvent.click(claude);
    expect(screen.getByTestId('usage-row-error')).toHaveTextContent(
      'Claude usage API rate limited (HTTP 429, retry after 22m)',
    );
  });

  it('shows the failure reason instead of stale percentages when a provider quota probe fails', async () => {
    const measuredAt = new Date(Date.now() - 20 * 60_000).toISOString();
    mockGetAgentTankUsage.mockResolvedValue({
      ...usageResponse(),
      mode: 'bundled',
      measuredAt: { claude: measuredAt, codex: new Date().toISOString() },
      stale: ['claude'],
      detail: 'Agent Tank could not read claude usage: Claude usage API rate limited (HTTP 429, retry after 900s)',
    });

    await renderSidebar();

    const claude = providerRow('Claude');
    expect(within(claude).getByText('Rate limited')).toBeInTheDocument();
    expect(within(claude).queryByText('17%')).not.toBeInTheDocument();
    fireEvent.click(claude);
    expect(screen.getByTestId('usage-row-error')).toHaveTextContent(/rate limited.*retry after 15m/i);
  });

  const claudeRateLimitResponse = (): AgentTankUsageResponse => {
    const measuredAt = new Date(Date.now() - 12 * 60_000).toISOString();
    return {
      ...usageResponse(),
      mode: 'bundled',
      measuredAt: { claude: measuredAt, codex: measuredAt },
      stale: ['claude', 'codex'],
      detail: 'Agent Tank could not read claude usage: Claude usage API rate limited (HTTP 429, retry after 900s)',
    };
  };

  it('keeps a stale provider greyed with its last percentages when the shared issue is about another provider', async () => {
    mockGetAgentTankUsage.mockResolvedValue(claudeRateLimitResponse());

    await renderSidebar();

    const codex = providerRow('Codex');
    expect(within(codex).getByText('12%')).toBeInTheDocument();
    expect(within(codex).queryByText('Rate limited')).not.toBeInTheDocument();
    expect(codex.parentElement).toHaveAttribute('data-stale', 'true');
    expect(codex.parentElement).toHaveClass('opacity-50');
    expect(within(providerRow('Claude')).getByText('Rate limited')).toBeInTheDocument();
  });

  it('keeps a stale provider in the summary when the shared issue is about another provider', async () => {
    mockGetAgentTankUsage.mockResolvedValue(claudeRateLimitResponse());

    render(<AgentTankSidebar layout="summary" onOpenDetails={vi.fn()} />);

    const summary = await screen.findByTestId('usage-summary');
    expect(summary).toHaveTextContent('Codex 12%');
    expect(summary).not.toHaveTextContent(/Claude \d+%/);
  });

  it('keeps stale percentages and summary when a shared transport failure mentions a provider', async () => {
    const reason = 'The Agent Tank container could not run: Claude and Codex transport timed out';
    mockGetAgentTankUsage.mockResolvedValue({
      ...claudeRateLimitResponse(),
      detail: reason,
      staleDetails: { claude: reason, codex: reason },
      staleProbeOnly: ['claude', 'codex'],
    });

    await renderSidebar();
    for (const [name, percent] of [['Claude', '17%'], ['Codex', '12%']]) {
      const row = providerRow(name);
      expect(within(row).getByText(percent)).toBeInTheDocument();
      expect(row.parentElement).toHaveClass('opacity-50');
      expect(row.parentElement?.title).toContain(reason);
    }
    render(<AgentTankSidebar layout="summary" onOpenDetails={vi.fn()} />);
    const summary = await screen.findByTestId('usage-summary');
    expect(summary).toHaveTextContent('Claude 17%');
    expect(summary).toHaveTextContent('Codex 12%');
  });

  it('isolates a real quota failure from a different runtime failing to start', async () => {
    const reason = 'The usage probe on fly-machines failed: machine unavailable';
    const response = claudeRateLimitResponse();
    mockGetAgentTankUsage.mockResolvedValue({
      ...response,
      detail: `${response.detail} ${reason}`,
      staleDetails: { claude: response.detail!, codex: reason },
      staleProbeOnly: ['codex'],
    });

    await renderSidebar();
    expect(within(providerRow('Claude')).getByText('Rate limited')).toBeInTheDocument();
    const codex = providerRow('Codex');
    expect(within(codex).getByText('12%')).toBeInTheDocument();
    expect(codex.parentElement?.title).toContain(reason);
    expect(codex.parentElement?.title).not.toMatch(/claude|rate.?limit/i);
  });

  it('isolates per-provider staleDetails so healthy stale siblings keep percentages and clean hover text', async () => {
    const measuredAt = new Date(Date.now() - 12 * 60_000).toISOString();
    mockGetAgentTankUsage.mockResolvedValue({
      ...usageResponse(),
      mode: 'bundled',
      measuredAt: { claude: measuredAt, codex: measuredAt },
      stale: ['claude', 'codex'],
      staleDetails: {
        claude: 'Agent Tank could not read claude usage: Claude usage API rate limited (HTTP 429, retry after 900s)',
      },
      detail: 'Agent Tank could not read claude usage: Claude usage API rate limited (HTTP 429, retry after 900s)',
    });

    await renderSidebar();

    const codex = providerRow('Codex');
    expect(within(codex).getByText('12%')).toBeInTheDocument();
    expect(within(codex).queryByText('Rate limited')).not.toBeInTheDocument();
    expect(codex.parentElement).toHaveAttribute('data-stale', 'true');
    expect(codex.parentElement).toHaveClass('opacity-50');
    expect(codex.parentElement?.title).not.toMatch(/claude|rate.?limit/i);

    const claude = providerRow('Claude');
    expect(within(claude).getByText('Rate limited')).toBeInTheDocument();
    fireEvent.click(claude);
    expect(screen.getByTestId('usage-row-error')).toHaveTextContent(/rate limited.*retry after 15m/i);
  });

  it('shows each provider’s own badge and expanded error when multiple providers fail simultaneously', async () => {
    const measuredAt = new Date(Date.now() - 12 * 60_000).toISOString();
    const claudeErr = 'Agent Tank could not read claude usage: Claude usage API rate limited (HTTP 429, retry after 900s)';
    const codexErr = 'Agent Tank could not read codex usage: Request timed out';
    mockGetAgentTankUsage.mockResolvedValue({
      ...usageResponse(),
      mode: 'bundled',
      measuredAt: { claude: measuredAt, codex: measuredAt },
      stale: ['claude', 'codex'],
      staleDetails: { claude: claudeErr, codex: codexErr },
      detail: `${claudeErr} ${codexErr}`,
    });

    await renderSidebar();

    const claude = providerRow('Claude');
    const codex = providerRow('Codex');
    expect(within(claude).getByText('Rate limited')).toBeInTheDocument();
    expect(within(codex).getByText('Timed out')).toBeInTheDocument();

    fireEvent.click(codex);
    const errors = screen.getAllByTestId('usage-row-error');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toHaveTextContent(/timed out/i);
    expect(errors[0]).not.toHaveTextContent(/claude|rate.?limit/i);
  });

  it('does not stamp an absent failing provider’s legacy detail onto healthy stale siblings', async () => {
    const measuredAt = new Date(Date.now() - 12 * 60_000).toISOString();
    mockGetAgentTankUsage.mockResolvedValue({
      enabled: true,
      mode: 'bundled',
      agents: { codex: usageResponse().agents!.codex },
      measuredAt: { codex: measuredAt },
      stale: ['codex'],
      detail: 'Agent Tank could not read claude usage: Claude usage API is rate-limited; retrying in 720s.',
    });
    localStorage.setItem(EXPANDED_AGENTS_STORAGE_KEY, '[]');

    await renderSidebar();

    const codex = providerRow('Codex');
    expect(within(codex).getByText('12%')).toBeInTheDocument();
    expect(within(codex).queryByText('Rate limited')).not.toBeInTheDocument();
    expect(codex.parentElement?.title).not.toMatch(/claude|rate.?limit/i);
  });

  it('treats an in-flight probe reason in staleDetails as a greyed wait rather than a quota error', async () => {
    const measuredAt = new Date(Date.now() - 12 * 60_000).toISOString();
    mockGetAgentTankUsage.mockResolvedValue({
      ...usageResponse(),
      mode: 'bundled',
      measuredAt: { claude: measuredAt, codex: measuredAt },
      stale: ['claude', 'codex'],
      staleDetails: {
        claude: 'Agent Tank could not read claude usage: Claude usage API rate limited (HTTP 429, retry after 900s)',
        codex: 'A usage probe is still running; usage updates when it finishes.',
      },
      detail: 'Agent Tank could not read claude usage: Claude usage API rate limited (HTTP 429, retry after 900s) A usage probe is still running; usage updates when it finishes.',
    });

    await renderSidebar();

    const codex = providerRow('Codex');
    expect(within(codex).getByText('12%')).toBeInTheDocument();
    expect(within(codex).queryByText('Rate limited')).not.toBeInTheDocument();
    expect(codex.parentElement).toHaveAttribute('data-stale', 'true');
    expect(codex.parentElement?.title).toMatch(/still running/i);
    expect(codex.parentElement?.title).not.toMatch(/claude|rate.?limit/i);
  });
});
