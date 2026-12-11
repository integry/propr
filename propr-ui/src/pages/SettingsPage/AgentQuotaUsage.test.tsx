import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { AgentConfig } from '../../api/proprApi';
import { getAgentTankUsage } from '../../api/revertApi';
import AgentQuotaUsage from './AgentQuotaUsage';

vi.mock('../../api/revertApi', () => ({ getAgentTankUsage: vi.fn() }));
vi.mock('../../contexts/useSocket', () => ({ useOptionalSocket: () => null }));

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
