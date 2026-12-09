import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getAgentTankUsage } from '../api/revertApi';
import type { AgentTankUsageResponse } from '../api/revertApi';
import AgentTankSidebar from './AgentTankSidebar';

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

const LOGIN_EXPIRED = 'The stored Claude login has expired. Log in again in Coding agents.';

// Claude's stored login was rejected: the backend keeps its row with an auth error instead of usage.
const usage = (): AgentTankUsageResponse => ({
  enabled: true,
  mode: 'bundled',
  agents: {
    claude: { name: 'claude', usage: null, error: LOGIN_EXPIRED, authError: 'expired' },
    codex: { name: 'codex', usage: { fiveHour: { percentUsed: 12, resetsIn: '3h 41m' } } },
  },
  measuredAt: { codex: new Date().toISOString() },
});

describe('AgentTankSidebar with an expired Claude login', () => {
  afterEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  it('keeps the Claude line, marked Login expired', async () => {
    mockGetAgentTankUsage.mockResolvedValue(usage());

    render(<AgentTankSidebar />);
    await waitFor(() => expect(screen.queryByTestId('usage-loading')).not.toBeInTheDocument());

    const label = await screen.findByTestId('usage-login-expired');
    expect(label).toHaveTextContent('Login expired');
    expect(label).toHaveAttribute('title', LOGIN_EXPIRED);
    expect(screen.getByText('Claude')).toBeInTheDocument();
    expect(screen.queryByText('Error')).not.toBeInTheDocument();
  });

  it('names the expired Claude login in the mobile summary', async () => {
    mockGetAgentTankUsage.mockResolvedValue(usage());

    render(<AgentTankSidebar layout="summary" />);

    expect(await screen.findByTestId('usage-summary')).toHaveTextContent(/^Claude Login expired · Codex \d+%$/);
  });
});
