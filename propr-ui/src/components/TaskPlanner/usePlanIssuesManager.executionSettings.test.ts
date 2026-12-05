import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { PlanExecutionQueue, PlanIssue } from '../../api/planIssuesApi';

const state = vi.hoisted(() => ({
  issues: [] as PlanIssue[],
  queue: null as PlanExecutionQueue | null,
  implementIssue: vi.fn(async () => ({})),
  queueRemainingIssues: vi.fn(async () => ({ queued: [], alreadyQueued: false, queue: null })),
}));

vi.mock('../../api/planIssuesApi', async importOriginal => ({
  ...(await importOriginal<typeof import('../../api/planIssuesApi')>()),
  getPlanIssues: vi.fn(async () => state.issues),
  getPlanExecutionQueue: vi.fn(async () => state.queue),
  implementIssue: state.implementIssue,
  queueRemainingIssues: state.queueRemainingIssues,
}));
vi.mock('../../api/proprApi', () => ({ getInstanceCatalog: vi.fn(async () => ({ agents: [], defaultAgentAlias: undefined })) }));
vi.mock('../../contexts/useSocket', () => ({ useSocket: () => ({
  isConnected: false, onTaskUpdate: () => () => {}, onDraftUpdate: () => () => {}, subscribeToDraft: () => {}, unsubscribeFromDraft: () => {},
}) }));

const { usePlanIssuesManager } = await import('./usePlanIssuesManager');

const issue = (issue_number: number, status: PlanIssue['status']) => ({ id: issue_number, draft_id: 'draft', issue_number, status,
  agent_alias: null, model_name: null, pr_number: null }) as unknown as PlanIssue;
const epicQueue = (status: PlanExecutionQueue['status'] = 'active'): PlanExecutionQueue => ({
  issues: [1, 2], cursor: 0, head: null, status, blockedReason: null, executionMode: 'graph', maxParallel: 3,
  useEpic: true, autoMerge: true,
});

async function renderWithToggles(toggles: { useEpic: boolean; autoMerge: boolean }) {
  const { result } = renderHook(() => usePlanIssuesManager({ draftId: 'draft', tasks: [], ...toggles }));
  await waitFor(() => expect(result.current.loading).toBe(false));
  await waitFor(() => expect(result.current.executionQueue).toEqual(state.queue));
  return result;
}

describe('Planner Studio actions on a plan with a running execution', () => {
  beforeEach(() => {
    state.issues = [issue(1, 'processing'), issue(2, 'pending'), issue(3, 'pending')];
    state.queue = null;
    state.implementIssue.mockClear();
    state.queueRemainingIssues.mockClear();
  });

  test('implement and queue remaining send the active epic execution settings, not stale individual-task toggles', async () => {
    state.queue = epicQueue();
    const result = await renderWithToggles({ useEpic: false, autoMerge: false });
    await act(async () => { await result.current.handleImplementIssue(3); });
    expect(state.implementIssue).toHaveBeenCalledWith('draft', 3, { useEpic: true, autoMerge: true });
    await act(async () => { await result.current.handleQueueRemaining(); });
    expect(state.queueRemainingIssues).toHaveBeenCalledWith('draft', { useEpic: true, autoMerge: true });
  });

  test('without an active execution the toggles decide', async () => {
    state.queue = epicQueue('completed');
    const result = await renderWithToggles({ useEpic: false, autoMerge: false });
    await act(async () => { await result.current.handleImplementIssue(3); });
    expect(state.implementIssue).toHaveBeenCalledWith('draft', 3, undefined);
    await act(async () => { await result.current.handleQueueRemaining(); });
    expect(state.queueRemainingIssues).toHaveBeenCalledWith('draft', { useEpic: false, autoMerge: false });
  });
});
