import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UsageUpdatePayload } from '@propr/shared';
import { notifyAgentUsageAccountChanged } from '../api/agentUsageEvents';
import { getAgentTankUsage, refreshAgentTank } from '../api/revertApi';
import type { AgentTankUsageResponse } from '../api/revertApi';
import AgentTankSidebar from './AgentTankSidebar';

vi.mock('../api/revertApi', () => ({
  getAgentTankUsage: vi.fn(),
  refreshAgentTank: vi.fn(),
}));

const socketState = vi.hoisted(() => ({
  usageCallbacks: new Set<(payload: UsageUpdatePayload) => void>(),
}));
vi.mock('../contexts/useSocket', () => ({
  useSocket: () => ({
    isConnected: true,
    onActivityUpdate: () => () => undefined,
    onNotificationUpdate: () => () => undefined,
    onUsageUpdate: (callback: (payload: UsageUpdatePayload) => void) => {
      socketState.usageCallbacks.add(callback);
      return () => socketState.usageCallbacks.delete(callback);
    },
  }),
  useOptionalSocket: () => null,
}));

/** Delivers `usage:update`, optionally after a verified account switch. */
async function pushUsageUpdate(accountChanged?: true): Promise<void> {
  await act(async () => {
    if (accountChanged) notifyAgentUsageAccountChanged();
    socketState.usageCallbacks.forEach(callback => callback({
      eventType: 'usage:update',
      provider: 'claude',
      ...(accountChanged ? { accountChanged } : {}),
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
      },
    },
  },
});

async function renderSidebar(element = <AgentTankSidebar />): Promise<void> {
  render(element);
  await waitFor(() => expect(screen.queryByTestId('usage-loading')).not.toBeInTheDocument());
  await screen.findByText('Usage');
}

beforeEach(() => {
  window.localStorage.clear();
  socketState.usageCallbacks.clear();
  mockGetAgentTankUsage.mockResolvedValue(usageResponse());
  mockRefreshAgentTank.mockResolvedValue({ success: true });
});

afterEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
});

describe('AgentTankSidebar account switches and manual refresh', () => {
  it('hides the old account immediately and rejects a late response from before the switch', async () => {
    await renderSidebar(<AgentTankSidebar expandAll />);
    expect(screen.getByText('58%')).toBeInTheDocument();
    let finishOld!: (value: AgentTankUsageResponse) => void;
    let finishNew!: (value: AgentTankUsageResponse) => void;
    let staleSignal: AbortSignal | undefined;
    mockGetAgentTankUsage.mockImplementationOnce(({ signal } = {}) => {
      staleSignal = signal;
      return new Promise(resolve => { finishOld = resolve; });
    }).mockImplementationOnce(() => new Promise(resolve => { finishNew = resolve; }));
    await pushUsageUpdate();
    await waitFor(() => expect(finishOld).toBeDefined());
    await pushUsageUpdate(true);
    expect(screen.queryByText('58%')).not.toBeInTheDocument();
    expect(staleSignal?.aborted).toBe(true);
    await waitFor(() => expect(finishNew).toBeDefined());
    await act(async () => finishOld(usageResponse()));
    expect(screen.queryByText('58%')).not.toBeInTheDocument();
    const next = usageResponse();
    next.agents!.claude.usage!.weeklyAll = { percent: 9 };
    await act(async () => finishNew(next));
    expect(await screen.findByText('9%')).toBeInTheDocument();
  });

  it('keeps only the active account’s pending refresh and notice', async () => {
    await renderSidebar();
    let finishFirst!: (result: { success: boolean }) => void;
    let finishSecond!: (result: { success: boolean }) => void;
    mockRefreshAgentTank
      .mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { finishSecond = resolve; }));
    const refresh = () => screen.getByRole('button', { name: 'Refresh usage' });
    fireEvent.click(refresh());
    expect(refresh()).toBeDisabled();

    const next = usageResponse();
    next.agents!.claude.usage!.weeklyAll = { percent: 9 };
    mockGetAgentTankUsage.mockResolvedValue(next);
    await pushUsageUpdate(true);
    await screen.findByText('9%');
    expect(refresh()).toBeEnabled();
    expect(screen.queryByText('Refreshing usage…')).not.toBeInTheDocument();

    fireEvent.click(refresh());
    const reads = mockGetAgentTankUsage.mock.calls.length;
    await act(async () => finishFirst({ success: false }));
    expect(refresh()).toBeDisabled();
    expect(mockGetAgentTankUsage).toHaveBeenCalledTimes(reads);
    expect(screen.getByText('Refreshing usage…')).toBeInTheDocument();
    expect(screen.queryByText('No new usage reading yet.')).not.toBeInTheDocument();
    await act(async () => finishSecond({ success: true }));
    expect(refresh()).toBeEnabled();
  });

  it('shows that the refresh button started a probe and did not get a new reading', async () => {
    await renderSidebar();
    let done!: (value: { success: boolean; error?: string }) => void;
    mockRefreshAgentTank.mockImplementationOnce(() => new Promise(resolve => { done = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh usage' }));
    expect(screen.getByText('Refreshing usage…')).toBeInTheDocument();
    await act(async () => done({ success: false, error: 'no_new_usage' }));
    expect(screen.getByText('No new usage reading yet.')).toBeInTheDocument();
  });
});
