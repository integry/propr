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
});
