import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { notifyAgentUsageAccountChanged } from '../../api/agentUsageEvents';
import { getAgentTankHistory, getAgentTankUsage, refreshAgentTank } from '../../api/revertApi';
import type { AgentTankHistoryResponse, AgentTankUsageResponse } from '../../api/revertApi';
import AgentTankSidebar from '../AgentTankSidebar';
import { DemoModeContext } from '../../contexts/DemoModeContext';
import { HOVER_OPEN_DELAY_MS, UsageMetricHistoryTrigger } from './UsageMetricHistoryOverlay';
import { resetUsageMetricHistoryCache } from './useUsageMetricHistory';

vi.mock('../../api/revertApi', () => ({
  getAgentTankUsage: vi.fn(),
  refreshAgentTank: vi.fn(),
  getAgentTankHistory: vi.fn(),
}));

const usageListeners = vi.hoisted(() => new Set<() => void>());
vi.mock('../../contexts/useSocket', () => {
  const socket = () => ({
    isConnected: true,
    onActivityUpdate: () => () => undefined,
    onNotificationUpdate: () => () => undefined,
    onUsageUpdate: (listener: () => void) => {
      usageListeners.add(listener);
      return () => { usageListeners.delete(listener); };
    },
  });
  return { useSocket: socket, useOptionalSocket: socket };
});

const HOUR = 3_600_000;
const mockUsage = vi.mocked(getAgentTankUsage);
const mockHistory = vi.mocked(getAgentTankHistory);

const usage = (): AgentTankUsageResponse => ({
  enabled: true,
  agents: {
    claude: {
      name: 'claude',
      usage: {
        session: { percent: 17, resetsIn: '2h 14m' },
        weeklyAll: { percent: 58, resetsIn: '3d 4h' },
      },
    },
    antigravity: {
      name: 'antigravity',
      usage: {
        models: [
          { model: 'Gemini 4 Argon Weekly Limit', group: 'Gemini 4 Argon', cycle: 'weekly', percentUsed: 30, resetsIn: '96h 2m' },
        ],
      },
    },
  },
});

function history(agent: string, key: string, percents: number[]): AgentTankHistoryResponse {
  const now = Date.now();
  return {
    enabled: true,
    source: 'propr',
    agents: [{
      agent,
      series: [{
        key, label: key, model: null, cycle: 'session',
        points: percents.map((percent, index) => ({ t: new Date(now - (percents.length - index) * HOUR).toISOString(), percent })),
      }],
    }],
  };
}

beforeAll(() => {
  // jsdom has neither a layout observer for recharts nor PointerEvent.pointerType.
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  if (!('PointerEvent' in window)) {
    class PointerEventPolyfill extends MouseEvent {
      pointerType: string;
      constructor(type: string, init: MouseEventInit & { pointerType?: string } = {}) {
        super(type, init);
        this.pointerType = init.pointerType ?? 'mouse';
      }
    }
    Object.assign(window, { PointerEvent: PointerEventPolyfill });
  }
});

beforeEach(() => {
  window.localStorage.clear();
  resetUsageMetricHistoryCache();
  mockUsage.mockResolvedValue(usage());
  vi.mocked(refreshAgentTank).mockResolvedValue({ success: true });
  mockHistory.mockImplementation(async query => history(query.agents?.[0] ?? '', query.metric ?? '', [5, 12, 17]));
});

afterEach(() => {
  vi.clearAllMocks();
});

async function expandProvider(name: RegExp): Promise<void> {
  await screen.findByText('Usage');
  fireEvent.click(screen.getByRole('button', { name }));
}

function metricRow(label: string): HTMLElement {
  return screen.getByText(label).closest('[aria-haspopup="dialog"]') as HTMLElement;
}

describe('sidebar usage history overlay', () => {
  it('opens on hover after the intent delay and reads the last two sessions', async () => {
    render(<AgentTankSidebar />);
    await expandProvider(/^Claude/);
    const row = metricRow('Session');

    fireEvent.pointerEnter(row, { pointerType: 'mouse' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(mockHistory).not.toHaveBeenCalled();

    const dialog = await screen.findByRole('dialog', {}, { timeout: HOVER_OPEN_DELAY_MS + 1000 });
    expect(dialog).toHaveAccessibleName('Claude · Session usage history');
    expect(dialog).toHaveTextContent('Last 10 hours');
    expect(dialog).toHaveTextContent('17%');
    expect(row).toHaveAttribute('aria-expanded', 'true');

    await waitFor(() => expect(mockHistory).toHaveBeenCalledTimes(1));
    const query = mockHistory.mock.calls[0][0];
    expect(query).toMatchObject({ agents: ['claude'], metric: 'session' });
    expect((query.until ?? 0) - query.since).toBe(10 * HOUR);
    expect(await screen.findByTestId('usage-metric-history-chart')).toBeInTheDocument();
  });

  it('advances the shared reset clock without refetching usage or moving the quota fill', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    try {
      const now = Date.parse('2026-12-20T20:01:00Z');
      vi.setSystemTime(now);
      mockUsage.mockResolvedValue({
        enabled: true, measuredAt: { team: new Date(now - 60_000).toISOString() },
        agents: { team: { name: 'team', accountProvider: 'codex', usage: null, windows: [{
          label: '5h limit', type: 'five_hour', model: null, used_percent: 9, remaining_percent: null,
          resets_at: null, resets_in_seconds: 180,
        }] } },
      });
      render(<AgentTankSidebar />);
      const label = await screen.findByText('5h');
      expect(label).not.toHaveAttribute('title');
      const marker = screen.getByTestId('usage-window-marker');
      const position = marker.style.left;
      const reads = mockUsage.mock.calls.length;
      fireEvent.keyDown(metricRow('5h'), { key: 'Enter' });
      const dialog = await screen.findByRole('dialog');
      expect(dialog).toHaveAccessibleName('Team · 5h limit usage history');
      expect(dialog).toHaveTextContent('in 2m');
      expect(dialog.querySelector('time')).toHaveAttribute('datetime', '2026-12-20T20:03:00.000Z');
      act(() => vi.advanceTimersByTime(60_000));
      expect(dialog).toHaveTextContent('in 1m');
      expect(marker.style.left).not.toBe(position);
      expect(label.parentElement).toHaveTextContent('9%');
      act(() => vi.advanceTimersByTime(60_000));
      expect(dialog).toHaveTextContent('Awaiting fresh reading');
      expect(screen.queryByTestId('usage-window-marker')).toBeNull();
      expect(mockUsage.mock.calls).toHaveLength(reads);
    } finally { vi.useRealTimers(); }
  });

  it('keeps the previous percentage but suspends its reset marker after a failed usage re-read', async () => {
    const resetAt = new Date(Date.now() + HOUR).toISOString();
    const response: AgentTankUsageResponse = { enabled: true, agents: {
      claude: { name: 'claude', usage: { session: { percent: 9, resetsAt: resetAt } } },
    } };
    mockUsage.mockResolvedValue(response);
    render(<AgentTankSidebar />);
    await screen.findByTestId('usage-window-marker');
    fireEvent.click(metricRow('Session'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Window elapsed');

    mockUsage.mockRejectedValueOnce(new Error('Read failed'));
    act(() => { usageListeners.forEach(listener => listener()); });
    await waitFor(() => expect(dialog).toHaveTextContent('Awaiting fresh reading'));
    expect(screen.queryByTestId('usage-window-marker')).toBeNull();
    expect(dialog).toHaveTextContent('9%');
    expect(dialog.querySelector('time')).toHaveAttribute('datetime', resetAt);

    act(() => { usageListeners.forEach(listener => listener()); });
    expect(await screen.findByTestId('usage-window-marker')).toBeInTheDocument();
    expect(dialog).toHaveTextContent('Window elapsed');
  });

  it('shows known reset data without reading real history in demo mode', async () => {
    const reset = new Date(Date.now() + HOUR).toISOString();
    const metric = { label: 'Session', percent: 9, cycle: 'session', historyKey: 'session', resetsAt: reset };
    render(<DemoModeContext.Provider value={{ isDemoMode: true, isLoading: false }}>
      <UsageMetricHistoryTrigger agent="claude" metric={metric}><span>Session</span></UsageMetricHistoryTrigger>
    </DemoModeContext.Provider>);
    fireEvent.click(metricRow('Session'));
    expect((await screen.findByRole('dialog')).querySelector('time')).toHaveAttribute('datetime', reset);
    expect(mockHistory).not.toHaveBeenCalled();
  });

  it('retains the relative report without inventing a deadline when history is unavailable', async () => {
    const metric = { label: 'Session', percent: 9, cycle: 'session', historyKey: 'session', resetsIn: '2h' };
    render(<DemoModeContext.Provider value={{ isDemoMode: true, isLoading: false }}>
      <UsageMetricHistoryTrigger agent="claude" metric={metric}><span>Session</span></UsageMetricHistoryTrigger>
    </DemoModeContext.Provider>);
    fireEvent.click(metricRow('Session'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('2h at last reading · exact time unavailable');
    expect(dialog.querySelector('time')).toBeNull();
    expect(mockHistory).not.toHaveBeenCalled();
  });

  it('does not open when the pointer passes over the row', async () => {
    render(<AgentTankSidebar />);
    await expandProvider(/^Claude/);
    const row = metricRow('Session');

    fireEvent.pointerEnter(row, { pointerType: 'mouse' });
    fireEvent.pointerLeave(row, { pointerType: 'mouse' });
    await new Promise(resolve => setTimeout(resolve, HOVER_OPEN_DELAY_MS + 50));

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(mockHistory).not.toHaveBeenCalled();
  });

  it('reads two weeks for a weekly limit, toggled by tap', async () => {
    render(<AgentTankSidebar />);
    await expandProvider(/^Claude/);
    const row = metricRow('Weekly');

    fireEvent.pointerEnter(row, { pointerType: 'touch' });
    fireEvent.click(row);

    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Last 14 days');
    await waitFor(() => expect(mockHistory).toHaveBeenCalled());
    const query = mockHistory.mock.calls[0][0];
    expect(query.metric).toBe('weeklyAll');
    expect((query.until ?? 0) - query.since).toBe(14 * 24 * HOUR);

    fireEvent.click(row);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('closes on Escape and with the close button', async () => {
    render(<AgentTankSidebar />);
    await expandProvider(/^Claude/);

    fireEvent.click(metricRow('Session'));
    await screen.findByRole('dialog');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    fireEvent.keyDown(metricRow('Session'), { key: 'Enter' });
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('button', { name: 'Close usage history' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('does not reopen another account’s cached history', async () => {
    const metric = { label: 'Session', percent: 9, historyKey: 'session', cycle: 'session' };
    mockHistory.mockResolvedValueOnce(history('claude', 'session', [83, 84]));
    let finish!: (value: AgentTankHistoryResponse) => void;
    mockHistory.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    render(<UsageMetricHistoryTrigger agent="claude" metric={metric}><span>Claude session</span></UsageMetricHistoryTrigger>);

    const row = screen.getByText('Claude session').closest('[aria-haspopup="dialog"]') as HTMLElement;
    fireEvent.click(row);
    await screen.findByTestId('usage-metric-history-chart');
    fireEvent.click(screen.getByRole('button', { name: 'Close usage history' }));

    act(() => notifyAgentUsageAccountChanged());
    fireEvent.click(row);
    expect(screen.queryByTestId('usage-metric-history-chart')).not.toBeInTheDocument();
    await waitFor(() => expect(mockHistory).toHaveBeenCalledTimes(2));
    await act(async () => finish(history('claude', 'session', [11, 12])));
    expect(await screen.findByTestId('usage-metric-history-chart')).toBeInTheDocument();
  });

  it('groups Gemini 4 Argon under its own pool and charts its weekly quota', async () => {
    render(<AgentTankSidebar />);
    await expandProvider(/^Antigravity/);

    expect(screen.getByText('Gemini 4 Argon')).toBeInTheDocument();
    fireEvent.click(metricRow('Weekly'));

    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveAccessibleName('Antigravity · Gemini 4 Argon Weekly Limit usage history');
    await waitFor(() => expect(mockHistory).toHaveBeenCalled());
    const query = mockHistory.mock.calls[0][0];
    expect(query).toMatchObject({ agents: ['antigravity'], metric: 'model:Gemini 4 Argon Weekly Limit' });
    expect((query.until ?? 0) - query.since).toBe(14 * 24 * HOUR);
  });

  it('says so when there is not enough history yet', async () => {
    mockHistory.mockResolvedValue(history('claude', 'session', [17]));
    render(<AgentTankSidebar />);
    await expandProvider(/^Claude/);

    fireEvent.click(metricRow('Session'));

    expect(await screen.findByText(/Not enough history yet/)).toBeInTheDocument();
  });

  it('reads again when new usage is recorded while the overlay stays open', async () => {
    mockHistory.mockResolvedValueOnce(history('claude', 'session', [17]));
    render(<AgentTankSidebar />);
    await expandProvider(/^Claude/);

    fireEvent.click(metricRow('Session'));
    expect(await screen.findByText(/Not enough history yet/)).toBeInTheDocument();
    const before = mockHistory.mock.calls[0][0].until ?? 0;

    // The pinned overlay fills in from the new samples, past the re-hover cache.
    act(() => { usageListeners.forEach(listener => listener()); });
    expect(await screen.findByTestId('usage-metric-history-chart')).toBeInTheDocument();
    expect(screen.queryByText(/Not enough history yet/)).not.toBeInTheDocument();
    const calls = mockHistory.mock.calls.filter(([query]) => query.metric === 'session');
    expect(calls).toHaveLength(2);
    expect(calls[1][0].until ?? 0).toBeGreaterThanOrEqual(before);

    // Closed, it stops listening.
    fireEvent.click(screen.getByRole('button', { name: 'Close usage history' }));
    act(() => { usageListeners.forEach(listener => listener()); });
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(mockHistory.mock.calls.filter(([query]) => query.metric === 'session')).toHaveLength(2);
  });

  it('stops offering history while the backend reports it disabled', async () => {
    mockHistory.mockResolvedValue({ enabled: false, agents: [] });
    render(<AgentTankSidebar />);
    await expandProvider(/^Claude/);
    fireEvent.click(metricRow('Session'));
    expect(await screen.findByText(/not available/)).toBeInTheDocument();

    // The other, closed rows go inert at once rather than on their next render.
    expect(screen.getByText('Weekly').closest('[aria-haspopup="dialog"]')).toHaveAttribute('aria-description', 'Show usage details');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(document.querySelector('[aria-description="Show usage history"]')).toBeNull();
  });

  it('offers history again once Agent Tank is re-enabled', async () => {
    mockHistory.mockResolvedValue({ enabled: false, agents: [] });
    const { unmount } = render(<AgentTankSidebar />);
    await expandProvider(/^Claude/);
    fireEvent.click(metricRow('Session'));
    expect(await screen.findByText(/not available/)).toBeInTheDocument();
    await act(async () => { unmount(); });

    // Re-enabled: the sidebar reads enabled usage again, and history is back.
    mockHistory.mockImplementation(async query => history(query.agents?.[0] ?? '', query.metric ?? '', [5, 12, 17]));
    render(<AgentTankSidebar />);
    await screen.findByText('Usage');
    await waitFor(() => expect(metricRow('Session')).not.toBeNull());
    fireEvent.click(metricRow('Session'));

    // The remembered "off" answer is not replayed: the row asks again.
    expect(await screen.findByTestId('usage-metric-history-chart')).toBeInTheDocument();
    expect(mockHistory).toHaveBeenCalledTimes(2);
  });

  it('lets a disabled answer lapse, so rows outside the sidebar can retry', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      mockHistory.mockResolvedValue({ enabled: false, agents: [] });
      const metric = { label: 'Session', percent: 17, historyKey: 'session', cycle: 'session' };
      render(
        <>
          <UsageMetricHistoryTrigger agent="claude" metric={metric}><span>Claude session</span></UsageMetricHistoryTrigger>
          <UsageMetricHistoryTrigger agent="codex" metric={{ ...metric, historyKey: 'fiveHour' }}><span>Codex session</span></UsageMetricHistoryTrigger>
        </>,
      );
      fireEvent.click(metricRow('Claude session'));
      expect(await screen.findByText(/not available/)).toBeInTheDocument();
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(document.querySelector('[aria-haspopup="dialog"]')).toBeNull();

      mockHistory.mockImplementation(async query => history(query.agents?.[0] ?? '', query.metric ?? '', [5, 12, 17]));
      await act(async () => { vi.advanceTimersByTime(60_000); });

      expect(document.querySelectorAll('[aria-haspopup="dialog"]')).toHaveLength(2);
      fireEvent.click(metricRow('Claude session'));
      expect(await screen.findByTestId('usage-metric-history-chart')).toBeInTheDocument();
      expect(mockHistory).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not offer real history to demo viewers', async () => {
    render(
      <DemoModeContext.Provider value={{ isDemoMode: true, isLoading: false }}>
        <AgentTankSidebar />
      </DemoModeContext.Provider>,
    );
    await expandProvider(/^Claude/);

    expect(screen.getByText('Session')).toBeInTheDocument();
    expect(document.querySelector('[aria-description="Show usage history"]')).toBeNull();
    fireEvent.click(metricRow('Session'));
    expect(await screen.findByRole('dialog')).toHaveTextContent('2h 14m at last reading');
    expect(mockHistory).not.toHaveBeenCalled();
  });
});
