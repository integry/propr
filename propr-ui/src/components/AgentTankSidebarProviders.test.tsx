import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAgentTankUsage, refreshAgentTank } from '../api/revertApi';
import type { AgentTankUsageResponse } from '../api/revertApi';
import AgentTankSidebar from './AgentTankSidebar';
import { getAllMetrics } from './agentTankMetrics';

// Per-provider metric rows. Expansion, refresh and probe-state behaviour live in
// AgentTankSidebar.test.tsx.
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
const mockRefreshAgentTank = vi.mocked(refreshAgentTank);

const usageResponse = (): AgentTankUsageResponse => ({
  enabled: true,
  agents: {
    claude: {
      name: 'claude',
      usage: {
        session: { percent: 17, resetsIn: '2h 14m' },
        weeklyAll: { percent: 58, resetsIn: '3d 4h' },
        weeklySonnet: { percent: 82, resetsIn: '3d 4h' },
        weeklyFable: { percent: 41, resetsIn: '3d 4h', resetsInSeconds: 273600, pace: 0.8, paceEval: 'on_track' },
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

// The widget holds its place with a placeholder until the first fetch resolves.
async function renderSidebar(): Promise<void> {
  render(<AgentTankSidebar />);
  await waitFor(() => expect(screen.queryByTestId('usage-loading')).not.toBeInTheDocument());
  await screen.findByText('Usage');
}

function providerRow(name: string): HTMLElement {
  return screen.getByRole('button', { name: new RegExp(name) });
}

beforeEach(() => {
  window.localStorage.clear();
  mockGetAgentTankUsage.mockResolvedValue(usageResponse());
  mockRefreshAgentTank.mockResolvedValue({ success: true });
});

afterEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
});

describe('AgentTankSidebar Claude metrics', () => {
  it('renders the Fable weekly quota alongside Session, Weekly and Sonnet', async () => {
    await renderSidebar();

    fireEvent.click(providerRow('Claude'));

    const fable = screen.getByText('Fable');
    expect(fable).toBeInTheDocument();
    expect(fable).toHaveAttribute('title', 'Resets in 3d 4h');
    // Fable follows Sonnet, directly after Claude's other weekly model quotas.
    const claudeMetrics = screen.getAllByText(/^(Session|Weekly|Sonnet|Fable)$/).map(node => node.textContent);
    expect(claudeMetrics.slice(0, 4)).toEqual(['Session', 'Weekly', 'Sonnet', 'Fable']);
    expect(fable.parentElement).toHaveTextContent('41%');
  });

  it('shows the canonical Fable allowance on one row for a named Claude account', async () => {
    const weekly = {
      type: 'weekly', label: 'Current week (all models)', model: null, used_percent: 78,
      remaining_percent: null, resets_at: null, resets_in_seconds: null,
    };
    const fable = { ...weekly, label: 'Current week (Fable)', model: 'Fable', used_percent: 58 };
    const agent = { name: 'work', accountProvider: 'claude', usage: null, windows: [weekly, fable] };
    mockGetAgentTankUsage.mockResolvedValue({ enabled: true, agents: { work: agent } });
    await renderSidebar();

    expect(screen.getAllByText('Weekly')).toHaveLength(1);
    expect(screen.getByText('Fable')).toHaveAttribute('title', fable.label);
    expect(screen.getByRole('button', { name: 'Current week (Fable) 58% used' })).toHaveTextContent('Fable58%');
    expect(getAllMetrics(agent)[1]).toMatchObject({
      label: fable.label, cycle: 'weekly', historyKey: 'weeklyFable', percent: 58, group: undefined,
    });
    // The same model string is not a request to collapse a different pool or quota.
    expect(getAllMetrics({ ...agent, accountProvider: 'antigravity' })[1].group).toBe('Fable');
    expect(getAllMetrics({ ...agent, windows: [{ ...fable, label: 'Custom quota' }] })[0].group).toBe('Fable');
  });

  it('omits the Fable row when Agent Tank reports no Fable quota', async () => {
    const withoutFable = usageResponse();
    delete withoutFable.agents!.claude.usage!.weeklyFable;
    mockGetAgentTankUsage.mockResolvedValue(withoutFable);

    await renderSidebar();
    fireEvent.click(providerRow('Claude'));

    expect(screen.getByText('Sonnet')).toBeInTheDocument();
    expect(screen.queryByText('Fable')).not.toBeInTheDocument();
  });
});

describe('AgentTankSidebar OpenCode Go rows', () => {
  it('renders OpenCode with Session, Weekly, and Monthly quota bars', async () => {
    mockGetAgentTankUsage.mockResolvedValue({
      enabled: true,
      agents: {
        opencode: {
          name: 'opencode',
          usage: {
            fiveHour: { percentUsed: 3, resetsIn: '4h 12m' },
            weekly: { percentUsed: 11, resetsIn: '3d 6h' },
            monthly: { percentUsed: 55, resetsIn: '12d 4h' },
          },
        },
      },
    } satisfies AgentTankUsageResponse);

    await renderSidebar();

    expect(providerRow('OpenCode')).toBeInTheDocument();
    const session = screen.getByText('Session');
    const weekly = screen.getByText('Weekly');
    const monthly = screen.getByText('Monthly');
    expect(session).toHaveAttribute('title', 'Resets in 4h 12m');
    expect(weekly).toHaveAttribute('title', 'Resets in 3d 6h');
    expect(monthly).toHaveAttribute('title', 'Resets in 12d 4h');
    expect(session.parentElement).toHaveTextContent('3%');
    expect(weekly.parentElement).toHaveTextContent('11%');
    expect(monthly.parentElement).toHaveTextContent('55%');
  });
});
