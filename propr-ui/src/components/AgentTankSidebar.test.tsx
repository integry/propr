import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UsageUpdatePayload } from '@propr/shared';
import { getAgentTankUsage, refreshAgentTank } from '../api/revertApi';
import type { AgentTankUsageResponse } from '../api/revertApi';
import AgentTankSidebar, { EXPANDED_AGENTS_STORAGE_KEY } from './AgentTankSidebar';
import { USAGE_SHOWN_STORAGE_KEY } from './agentTankUsageShown';

vi.mock('../api/revertApi', () => ({
  getAgentTankUsage: vi.fn(),
  refreshAgentTank: vi.fn(),
}));

const socketState = vi.hoisted(() => ({
  isConnected: true,
  usageCallbacks: new Set<(payload: UsageUpdatePayload) => void>(),
}));
vi.mock('../contexts/useSocket', () => ({
  useSocket: () => ({
    isConnected: socketState.isConnected,
    onActivityUpdate: () => () => undefined,
    onNotificationUpdate: () => () => undefined,
    onUsageUpdate: (callback: (payload: UsageUpdatePayload) => void) => {
      socketState.usageCallbacks.add(callback);
      return () => socketState.usageCallbacks.delete(callback);
    },
  }),
  // The history overlay's optional live refresh is covered by its own suite.
  useOptionalSocket: () => null,
}));

/** Delivers `usage:update` the way the server publishes it when a quota moves. */
async function pushUsageUpdate(): Promise<void> {
  await act(async () => {
    socketState.usageCallbacks.forEach(callback => callback({
      eventType: 'usage:update',
      provider: 'claude',
      occurredAt: '2026-09-26T12:00:00.000Z',
    }));
  });
}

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
async function renderSidebarWith(element: React.ReactElement): Promise<HTMLElement> {
  render(element);
  await waitFor(() => expect(screen.queryByTestId('usage-loading')).not.toBeInTheDocument());
  return (await screen.findByText('Usage')).closest('div')!.parentElement!;
}

async function renderSidebar(): Promise<HTMLElement> {
  return renderSidebarWith(<AgentTankSidebar />);
}

function providerRow(name: string): HTMLElement {
  return screen.getByRole('button', { name: new RegExp(name) });
}

function storedExpansion(): unknown {
  const raw = window.localStorage.getItem(EXPANDED_AGENTS_STORAGE_KEY);
  return raw === null ? null : JSON.parse(raw);
}

beforeEach(() => {
  window.localStorage.clear();
  socketState.isConnected = true;
  socketState.usageCallbacks.clear();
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

describe('AgentTankSidebar expansion persistence', () => {
  it('saves an expanded provider to localStorage', async () => {
    await renderSidebar();

    const claude = providerRow('Claude');
    expect(claude).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(claude);

    expect(providerRow('Claude')).toHaveAttribute('aria-expanded', 'true');
    expect(storedExpansion()).toEqual(['claude']);
  });

  it('removes a collapsed provider from localStorage', async () => {
    window.localStorage.setItem(EXPANDED_AGENTS_STORAGE_KEY, JSON.stringify(['claude', 'codex']));
    await renderSidebar();

    fireEvent.click(providerRow('Claude'));

    expect(providerRow('Claude')).toHaveAttribute('aria-expanded', 'false');
    expect(storedExpansion()).toEqual(['codex']);
  });

  it('restores expanded providers from localStorage on mount', async () => {
    window.localStorage.setItem(EXPANDED_AGENTS_STORAGE_KEY, JSON.stringify(['claude']));

    await renderSidebar();

    expect(providerRow('Claude')).toHaveAttribute('aria-expanded', 'true');
    expect(providerRow('Codex')).toHaveAttribute('aria-expanded', 'false');
    // Restored rows show their metric children without any user interaction.
    const claudeMetrics = within(providerRow('Claude').parentElement!);
    expect(claudeMetrics.getByText('Sonnet')).toBeInTheDocument();
    expect(claudeMetrics.getByText('Fable')).toBeInTheDocument();
  });

  it('keeps state across a remount, the way a page reload does', async () => {
    const first = render(<AgentTankSidebar />);
    await screen.findByText('Usage');
    fireEvent.click(providerRow('Codex'));
    first.unmount();

    render(<AgentTankSidebar />);
    await screen.findByText('Usage');

    expect(providerRow('Codex')).toHaveAttribute('aria-expanded', 'true');
    expect(providerRow('Claude')).toHaveAttribute('aria-expanded', 'false');
  });

  it.each([
    ['invalid JSON', '{not json'],
    ['a non-array value', '{"claude":true}'],
  ])('falls back to collapsed rows when localStorage holds %s', async (_label, stored) => {
    window.localStorage.setItem(EXPANDED_AGENTS_STORAGE_KEY, stored);

    await renderSidebar();

    expect(providerRow('Claude')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Fable')).not.toBeInTheDocument();
    // The corrupt value is replaced, not rethrown, on the next toggle.
    fireEvent.click(providerRow('Claude'));
    expect(storedExpansion()).toEqual(['claude']);
  });

  it('opens a lone provider by default', async () => {
    const { codex: _codex, ...agents } = usageResponse().agents!;
    mockGetAgentTankUsage.mockResolvedValue({ enabled: true, agents });

    await renderSidebar();

    expect(providerRow('Claude')).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Fable')).toBeInTheDocument();
    // The default is only a default: collapsing it is saved and sticks.
    fireEvent.click(providerRow('Claude'));
    expect(providerRow('Claude')).toHaveAttribute('aria-expanded', 'false');
    expect(storedExpansion()).toEqual([]);
  });

  it('opens every provider with expandAll until a preference is saved', async () => {
    await renderSidebarWith(<AgentTankSidebar expandAll />);

    expect(providerRow('Claude')).toHaveAttribute('aria-expanded', 'true');
    expect(providerRow('Codex')).toHaveAttribute('aria-expanded', 'true');

    fireEvent.click(providerRow('Codex'));
    expect(storedExpansion()).toEqual(['claude']);
  });

  it('follows the saved sidebar preference with expandAll', async () => {
    window.localStorage.setItem(EXPANDED_AGENTS_STORAGE_KEY, JSON.stringify(['codex']));

    await renderSidebarWith(<AgentTankSidebar expandAll />);

    expect(providerRow('Claude')).toHaveAttribute('aria-expanded', 'false');
    expect(providerRow('Codex')).toHaveAttribute('aria-expanded', 'true');
  });

  it('condenses usage to one drill-down row in the summary layout', async () => {
    const onOpenDetails = vi.fn();
    render(<AgentTankSidebar layout="summary" onOpenDetails={onOpenDetails} />);

    const row = await screen.findByRole('button', { name: /API & quota usage/ });
    expect(screen.getByTestId('usage-summary').textContent).toMatch(/^Claude \d+% · Codex \d+%$/);
    // No metric rows and no refresh control: the details live behind the row.
    expect(screen.queryByText('Session')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Refresh usage')).not.toBeInTheDocument();

    fireEvent.click(row);
    expect(onOpenDetails).toHaveBeenCalledOnce();
  });

  it('shows one collapsed row per provider in the compact rows layout', async () => {
    // Saved expansions are ignored while space is short, and kept for the full panel.
    window.localStorage.setItem(EXPANDED_AGENTS_STORAGE_KEY, JSON.stringify(['claude', 'codex']));
    mockGetAgentTankUsage.mockResolvedValue({
      ...usageResponse(),
      agents: {
        ...usageResponse().agents,
        antigravity: { name: 'antigravity', usage: null, error: 'Probe failed' },
      },
    });
    render(<AgentTankSidebar layout="rows" />);

    const block = await screen.findByTestId('usage-rows');
    expect(within(block).getByText('Usage')).toBeInTheDocument();
    expect(within(block).getByRole('button', { name: 'Refresh usage' })).toBeInTheDocument();
    for (const name of ['Claude', 'Codex', 'Antigravity']) {
      expect(within(block).getByTitle(name)).toBeInTheDocument();
    }
    // Each provider shows its primary percentage (or its error), never a single summary line.
    expect(within(block).getAllByText(/^\d+%$/)).toHaveLength(2);
    expect(within(block).getByText('Error')).toBeInTheDocument();
    expect(screen.queryByTestId('usage-summary')).not.toBeInTheDocument();
    // No metric children and no toggles: the rows stay collapsed.
    expect(screen.queryByText('Session')).not.toBeInTheDocument();
    expect(within(block).queryByRole('button', { name: /Claude|Codex|Antigravity/ })).not.toBeInTheDocument();
    expect(storedExpansion()).toEqual(['claude', 'codex']);
  });

  it('keeps toggling when localStorage is unavailable', async () => {
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage disabled');
    });
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage disabled');
    });

    try {
      await renderSidebar();

      expect(providerRow('Claude')).toHaveAttribute('aria-expanded', 'false');
      fireEvent.click(providerRow('Claude'));

      expect(providerRow('Claude')).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getByText('Fable')).toBeInTheDocument();
    } finally {
      getItem.mockRestore();
      setItem.mockRestore();
    }
  });
});

describe('AgentTankSidebar usage refresh', () => {
  it('re-reads once when the server says capacity changed, and never on a timer', async () => {
    vi.useFakeTimers();
    try {
      render(<AgentTankSidebar />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(mockGetAgentTankUsage).toHaveBeenCalledTimes(1);

      // Five idle minutes: the widget used to poll three times over this span.
      await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });
      expect(mockGetAgentTankUsage).toHaveBeenCalledTimes(1);

      await pushUsageUpdate();
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });

      expect(mockGetAgentTankUsage).toHaveBeenCalledTimes(2);
      expect(mockRefreshAgentTank).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('still re-probes the providers from the manual refresh button', async () => {
    await renderSidebar();
    expect(mockGetAgentTankUsage).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Refresh usage' }));

    await waitFor(() => expect(mockRefreshAgentTank).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockGetAgentTankUsage).toHaveBeenCalledTimes(2));
  });

  it('polls while the socket is unavailable so a client without one still updates', async () => {
    socketState.isConnected = false;
    vi.useFakeTimers();
    try {
      render(<AgentTankSidebar />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(mockGetAgentTankUsage).toHaveBeenCalledTimes(1);

      await act(async () => { await vi.advanceTimersByTimeAsync(30_100); });

      expect(mockGetAgentTankUsage).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

// On Fly Machines a usage probe routinely yields to agent runs. The block must
// never disappear because the latest probe measured nothing.
describe('AgentTankSidebar when the latest probe measured nothing', () => {
  const capacityIssue = 'The usage probe waits for free fly-machines capacity so it never delays an agent run. '
    + 'No Fly Machine is free for the login: 1 of 2 Machines (PROPR_FLY_MACHINES_MAX) exist.';

  it('shows the last known rows greyed, as of when they were measured, with the issue on hover', async () => {
    const measuredAt = new Date(Date.now() - 12 * 60_000).toISOString();
    mockGetAgentTankUsage.mockResolvedValue({
      ...usageResponse(),
      mode: 'bundled',
      measuredAt: { claude: measuredAt, codex: measuredAt },
      stale: ['claude', 'codex'],
      detail: capacityIssue,
    });

    await renderSidebar();

    const note = screen.getByTestId('usage-stale-note');
    expect(note).toHaveTextContent('as of 12m ago');
    expect(note).toHaveAttribute('title', capacityIssue);
    const claude = providerRow('Claude').parentElement!;
    expect(claude).toHaveAttribute('data-stale', 'true');
    expect(claude).toHaveClass('opacity-50');
    expect(claude.getAttribute('title')).toBe(`Last measured 12m ago. ${capacityIssue}`);
    // The numbers themselves are still there.
    expect(within(providerRow('Codex')).getByText('12%')).toBeInTheDocument();
  });

  it('greys only the rows the latest probe did not measure', async () => {
    const now = Date.now();
    mockGetAgentTankUsage.mockResolvedValue({
      ...usageResponse(),
      mode: 'bundled',
      measuredAt: { claude: new Date(now).toISOString(), codex: new Date(now - 40 * 60_000).toISOString() },
      stale: ['codex'],
      detail: capacityIssue,
    });

    await renderSidebar();

    expect(providerRow('Claude').parentElement).not.toHaveAttribute('data-stale');
    expect(providerRow('Codex').parentElement).toHaveAttribute('data-stale', 'true');
    expect(screen.getByTestId('usage-stale-note')).toHaveTextContent('as of 40m ago');
  });

  it('shows the block with what it waits for when usage was never measured', async () => {
    mockGetAgentTankUsage.mockResolvedValue({ enabled: true, mode: 'bundled', error: 'bundled_run_failed', detail: capacityIssue });

    await renderSidebar();

    const waiting = screen.getByTestId('usage-waiting');
    expect(waiting).toHaveTextContent('Waiting for a free Fly Machine to measure usage');
    expect(waiting).toHaveAttribute('title', capacityIssue);
    expect(screen.getByRole('button', { name: 'Refresh usage' })).toBeInTheDocument();
  });

  it('says what it waits for in the compact rows layout too', async () => {
    mockGetAgentTankUsage.mockResolvedValue({ enabled: true, mode: 'bundled', error: 'bundled_run_failed' });

    render(<AgentTankSidebar layout="rows" />);

    expect(await screen.findByTestId('usage-waiting')).toHaveTextContent('Usage has not been measured yet');
  });

  it('keeps the block with the issue when a run settled with no rows but a probe issue', async () => {
    const refreshIssue = 'Claude Code credentials could not be refreshed, so its usage was not measured this time.';
    mockGetAgentTankUsage.mockResolvedValue({ enabled: true, mode: 'bundled', agents: {}, measuredAt: {}, detail: refreshIssue });

    await renderSidebar();

    const waiting = screen.getByTestId('usage-waiting');
    expect(waiting).toHaveTextContent('Usage has not been measured yet');
    expect(waiting).toHaveAttribute('title', refreshIssue);
  });

  it('stays hidden when there is nothing configured to measure', async () => {
    mockGetAgentTankUsage.mockResolvedValue({ enabled: true, mode: 'bundled', agents: {}, measuredAt: {} });

    const { container } = render(<AgentTankSidebar />);

    await waitFor(() => expect(mockGetAgentTankUsage).toHaveBeenCalled());
    await act(async () => { await Promise.resolve(); });
    expect(container).toBeEmptyDOMElement();
  });
});

describe('AgentTankSidebar first read', () => {
  it('shows the heading with a placeholder while the first read is loading', async () => {
    let resolveRead!: (value: AgentTankUsageResponse) => void;
    mockGetAgentTankUsage.mockReturnValue(new Promise(resolve => { resolveRead = resolve; }));

    render(<AgentTankSidebar />);

    const placeholder = screen.getByTestId('usage-loading');
    expect(placeholder).toHaveTextContent('Usage');
    expect(placeholder).toHaveAttribute('aria-busy', 'true');

    await act(async () => { resolveRead(usageResponse()); });
    expect(screen.queryByTestId('usage-loading')).not.toBeInTheDocument();
    expect(providerRow('Claude')).toBeInTheDocument();
  });

  it('keeps the placeholder out when the last read showed no usage block', async () => {
    mockGetAgentTankUsage.mockResolvedValue({ enabled: false });
    const { unmount } = render(<AgentTankSidebar />);
    await waitFor(() => expect(window.localStorage.getItem(USAGE_SHOWN_STORAGE_KEY)).toBe('false'));
    unmount();

    mockGetAgentTankUsage.mockReturnValue(new Promise(() => undefined));
    render(<AgentTankSidebar />);
    expect(screen.queryByTestId('usage-loading')).not.toBeInTheDocument();
    expect(screen.queryByText('Usage')).not.toBeInTheDocument();
  });
});
