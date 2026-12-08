import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAgentTankUsage, refreshAgentTank } from '../api/revertApi';
import type { AgentTankUsageResponse } from '../api/revertApi';
import AgentTankSidebar from './AgentTankSidebar';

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
