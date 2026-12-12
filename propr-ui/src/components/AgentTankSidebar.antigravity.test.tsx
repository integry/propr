import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAgentTankUsage } from '../api/revertApi';
import type { AgentTankUsageResponse } from '../api/revertApi';
import AgentTankSidebar from './AgentTankSidebar';
import { formatUsagePercent, getPrimaryMetric } from './agentTankMetrics';
import { formatDateTime } from '../utils/dateFormat';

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

function providerRow(name: string): HTMLElement {
  return screen.getByRole('button', { name: new RegExp(name) });
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
});

// Agent Tank names Antigravity quotas after the window they cover, e.g.
// "Gemini · Weekly Limit Remaining", and reports a countdown for the windows it
// has started tracking (null for the rest).
const antigravityResponse = () => ({
  enabled: true,
  agents: {
    antigravity: {
      name: 'antigravity',
      usage: {
        models: [
          { model: 'Gemini · Weekly Limit Remaining', percentUsed: 12.2, resetsIn: '136h 1m' },
          { model: 'Gemini · Five Hour Limit Remaining', percentUsed: 0.3, resetsIn: '4h 37m' },
          { model: 'Claude and GPT · Weekly Limit Remaining', percentUsed: 0 },
          { model: 'Claude and GPT · Five Hour Limit Remaining', percentUsed: 4.1 },
        ],
      },
    },
  },
} satisfies AgentTankUsageResponse);

describe('AgentTankSidebar Antigravity rows', () => {
  beforeEach(() => {
    mockGetAgentTankUsage.mockResolvedValue(antigravityResponse());
  });

  it('keeps canonical history identity, reset time and precision behind compact quota readouts', async () => {
    const resets = '2027-01-03T08:00:00Z';
    const label = 'Claude and GPT · Weekly Limit Remaining';
    const window = {
      type: 'weekly', label, model: 'Claude and GPT', used_percent: null, remaining_percent: 89.02,
      resets_at: resets, resets_in_seconds: null, metricKey: 'model:original-series',
    };
    const agent = {
      name: 'work', accountProvider: 'antigravity', usage: null,
      windows: [window, { ...window, label: 'Custom weekly quota', used_percent: 12, metricKey: 'custom' }],
    };
    mockGetAgentTankUsage.mockResolvedValue({ enabled: true, agents: { work: agent } });
    await renderSidebar();

    expect(screen.getByText('Weekly')).toHaveAttribute('title', `Claude and GPT · Weekly Limit · Resets at ${formatDateTime(resets)}`);
    expect(screen.getByRole('button', { name: 'Claude and GPT · Weekly Limit 10.98% used' })).toHaveTextContent('Weekly10.98%');
    expect(screen.getByText('Custom weekly quota')).toBeInTheDocument();
    expect(getPrimaryMetric(agent)).toMatchObject({
      label, historyKey: 'model:original-series', percent: 100 - 89.02, resetsAt: resets,
    });
  });

  it('uses the same bounded precision in the collapsed provider and mobile summary', async () => {
    const response = antigravityResponse();
    response.agents.antigravity.usage.models[0].percentUsed = 100 - 99.67;
    mockGetAgentTankUsage.mockResolvedValue(response);
    const { rerender } = render(<AgentTankSidebar layout="rows" />);
    expect(await screen.findByText('0.33%')).toBeInTheDocument();
    rerender(<AgentTankSidebar layout="summary" />);
    const summary = await screen.findByTestId('usage-summary');
    expect(summary).toHaveTextContent('Antigravity 0.33%');
    expect(summary).toHaveAttribute('title', 'Antigravity 0.33%');
  });

  it('does not imply an empty or exhausted quota when rounding very small fractions', () => {
    expect([0, 0.001, 12.2, 99.999, 100].map(formatUsagePercent)).toEqual(['0%', '<0.01%', '12.2%', '>99.99%', '100%']);
  });

  it('groups the quota windows under their pool so every row reads in full', async () => {
    await renderSidebar();

    // A lone provider opens by default.
    expect(providerRow('Antigravity')).toHaveAttribute('aria-expanded', 'true');

    expect(screen.getByText('Gemini')).toBeInTheDocument();
    expect(screen.getByText('Claude and GPT')).toBeInTheDocument();
    expect(screen.getAllByText('Weekly')).toHaveLength(2);
    expect(screen.getAllByText('5h')).toHaveLength(2);
    expect(screen.queryByText(/Remaining/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Limit/)).not.toBeInTheDocument();

    // Each pool header precedes its own windows.
    const labels = screen.getAllByText(/^(Gemini|Claude and GPT|Weekly|5h)$/).map(el => el.textContent);
    expect(labels).toEqual(['Gemini', 'Weekly', '5h', 'Claude and GPT', 'Weekly', '5h']);
  });

  it('formats raw model IDs while preserving friendly quota pool labels', async () => {
    const response = antigravityResponse();
    response.agents.antigravity.usage!.models!.push({
      model: 'claude-sonnet-9-1-20990101', percentUsed: 7,
    });
    mockGetAgentTankUsage.mockResolvedValue(response);
    await renderSidebar();

    expect(providerRow('Antigravity')).toHaveAttribute('aria-expanded', 'true');

    expect(screen.getByText('Claude and GPT')).toBeInTheDocument();
    expect(screen.getByText('Claude Sonnet 9.1'))
      .toHaveAttribute('title', 'Claude Sonnet 9.1');
    expect(screen.queryByText('claude-sonnet-9-1-20990101')).not.toBeInTheDocument();
    expect(response.agents.antigravity.usage!.models!.at(-1)?.model)
      .toBe('claude-sonnet-9-1-20990101');
  });

  it('keeps the full window name and reset countdown in the tooltip', async () => {
    await renderSidebar();

    expect(screen.getAllByText('Weekly')[0])
      .toHaveAttribute('title', 'Gemini · Weekly Limit · Resets in 136h 1m');
    expect(screen.getAllByText('5h')[0])
      .toHaveAttribute('title', 'Gemini · Five Hour Limit · Resets in 4h 37m');
  });

  it('keeps the full window name alone when Agent Tank reports no reset window', async () => {
    await renderSidebar();

    expect(screen.getAllByText('Weekly')[1])
      .toHaveAttribute('title', 'Claude and GPT · Weekly Limit');
    expect(screen.getAllByText('5h')[1])
      .toHaveAttribute('title', 'Claude and GPT · Five Hour Limit');
  });
});
