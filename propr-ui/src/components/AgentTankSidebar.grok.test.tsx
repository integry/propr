import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAgentTankUsage } from '../api/revertApi';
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

// The widget holds its place with a placeholder until the first fetch resolves.
async function renderSidebar(): Promise<void> {
  render(<AgentTankSidebar />);
  await waitFor(() => expect(screen.queryByTestId('usage-loading')).not.toBeInTheDocument());
  await screen.findByText('Usage');
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
});

describe('AgentTankSidebar Grok rows', () => {
  it('renders Grok with weekly and monthly quota bars', async () => {
    const usage = {
      weekly: { percentUsed: 11, resetsIn: '3d 6h' },
      monthly: { percentUsed: 55, resetsIn: '12d 4h' },
    };
    mockGetAgentTankUsage.mockResolvedValue({ enabled: true, agents: { grok: { name: 'grok', usage } } });

    await renderSidebar();

    expect(screen.getByRole('button', { name: /Grok/ })).toBeInTheDocument();
    const weekly = screen.getByText('Weekly');
    const monthly = screen.getByText('Monthly');
    expect(weekly).toHaveAttribute('title', 'Resets in 3d 6h');
    expect(monthly).toHaveAttribute('title', 'Resets in 12d 4h');
    expect(weekly.parentElement).toHaveTextContent('11%');
    expect(monthly.parentElement).toHaveTextContent('55%');
  });
});
