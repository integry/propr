import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { AgentConfig } from '../../api/proprApi';
import { getAgentTankUsage, type AgentTankUsageResponse } from '../../api/revertApi';
import { notifyAgentUsageAccountChanged } from '../../api/agentUsageEvents';
import AgentQuotaUsage from './AgentQuotaUsage';

vi.mock('../../api/revertApi', () => ({ getAgentTankUsage: vi.fn() }));
const listeners = vi.hoisted(() => new Set<() => void>());
vi.mock('../../contexts/useSocket', () => ({
  useOptionalSocket: () => null,
  useSocket: () => ({
    isConnected: true,
    onActivityUpdate: () => () => undefined,
    onUsageUpdate: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  }),
}));

beforeEach(() => vi.mocked(getAgentTankUsage).mockReset());

it('only renders the selected alias, never a provider-named sibling’s quota', async () => {
  const agent = { alias: 'weekend', type: 'codex' } as AgentConfig;
  vi.mocked(getAgentTankUsage).mockResolvedValue({ enabled: true, agents: {
    codex: { name: 'codex', accountProvider: 'codex', accountState: 'fresh', usage: {},
      windows: [{ type: 'weekly', label: 'Sibling weekly', model: null, used_percent: 99,
        remaining_percent: 1, resets_at: null, resets_in_seconds: null }] },
    weekend: { name: 'weekend', accountProvider: 'codex', accountState: 'unknown', usage: {} },
  } });
  render(<AgentQuotaUsage agent={agent} id="usage-weekend" />);
  expect(await screen.findByText('Not measured')).toBeInTheDocument();
  expect(screen.queryByText('99%')).not.toBeInTheDocument();
});

it('does not assign a standalone external provider row to a different configured alias', async () => {
  const agent = { alias: 'weekend', type: 'codex' } as AgentConfig;
  vi.mocked(getAgentTankUsage).mockResolvedValue({ enabled: true, agents: {
    codex: { name: 'codex', usage: { fiveHour: { percentUsed: 99 } } },
  } });
  render(<AgentQuotaUsage agent={agent} id="usage-weekend" />);
  expect(await screen.findByText('No usage data available for this account yet.')).toBeInTheDocument();
  expect(screen.queryByText('99%')).not.toBeInTheDocument();
});

it('keeps the selected account’s last measurement and probe error together in Settings', async () => {
  const agent = { alias: 'weekend', type: 'codex' } as AgentConfig;
  const measured = new Date(Date.now() - 12 * 60_000).toISOString();
  vi.mocked(getAgentTankUsage).mockResolvedValue({ enabled: true, mode: 'external', stale: ['weekend'],
    measuredAt: { weekend: measured }, agents: {
      weekend: { name: 'weekend', accountProvider: 'codex', accountState: 'error', usage: {}, error: 'Probe failed.',
        windows: [{ type: 'weekly', label: 'Weekly', model: null, used_percent: 42,
          remaining_percent: 58, resets_at: null, resets_in_seconds: null }] },
    } });
  render(<AgentQuotaUsage agent={agent} id="usage-weekend" />);
  const row = await screen.findByTitle('Last measured 12m ago. Probe failed.');
  expect(row).toHaveAttribute('data-stale', 'true');
  expect(row).toHaveTextContent('42%');
  expect(screen.queryByText('Unavailable')).not.toBeInTheDocument();
});

it('discards the previous account and an old request while the quota panel remains open', async () => {
  const agent = { id: 'claude-id', alias: 'claude', type: 'claude' } as AgentConfig;
  const quota = (percent: number): AgentTankUsageResponse => ({ enabled: true, agents: {
    claude: { name: 'claude', accountProvider: 'claude', accountState: 'fresh', usage: {},
      windows: [{ type: 'weekly', label: 'Weekly', model: null, used_percent: percent,
        remaining_percent: 100 - percent, resets_at: null, resets_in_seconds: null }] },
  } });
  const reader = vi.mocked(getAgentTankUsage);
  let oldSignal: AbortSignal | undefined;
  let stale!: (value: AgentTankUsageResponse) => void;
  let fresh!: (value: AgentTankUsageResponse) => void;
  reader.mockResolvedValueOnce(quota(68))
    .mockImplementationOnce(options => {
      oldSignal = options?.signal;
      return new Promise(resolve => { stale = resolve; });
    }).mockReturnValueOnce(new Promise(resolve => { fresh = resolve; }));
  render(<AgentQuotaUsage agent={agent} id="usage-claude" />);
  expect(await screen.findByText('68%')).toBeInTheDocument();

  act(() => listeners.forEach(listener => listener()));
  await waitFor(() => expect(reader).toHaveBeenCalledTimes(2));
  act(() => notifyAgentUsageAccountChanged());
  expect(screen.queryByText('68%')).not.toBeInTheDocument();
  expect(screen.getByText('Loading usage…')).toBeInTheDocument();
  expect(oldSignal?.aborted).toBe(true);
  await act(async () => stale(quota(82)));
  expect(screen.queryByText('82%')).not.toBeInTheDocument();
  await act(async () => fresh(quota(7)));
  expect(await screen.findByText('7%')).toBeInTheDocument();
});

it('explains why a quota is withheld without presenting it as provider authentication failure', async () => {
  const agent = { alias: 'personal', type: 'codex' } as AgentConfig;
  vi.mocked(getAgentTankUsage).mockResolvedValue({ enabled: true, agents: {
    personal: { name: 'personal', accountProvider: 'codex', accountState: 'unknown', identityUnverified: true,
      error: 'ProPR can’t verify the active account from this credential store.', usage: {}, windows: [] },
  } });
  render(<AgentQuotaUsage agent={agent} id="usage-personal" />);
  expect(await screen.findByText('Account unverified')).toBeInTheDocument();
  expect(screen.getByText('ProPR can’t verify the active account from this credential store.')).toBeInTheDocument();
  expect(screen.queryByText('Auth error')).not.toBeInTheDocument();
  expect(screen.queryByText(/\d+%/)).not.toBeInTheDocument();
});
