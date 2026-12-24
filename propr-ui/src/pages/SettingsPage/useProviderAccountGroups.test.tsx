import { act, renderHook, waitFor } from '@testing-library/react';
import { vi, it, expect, beforeEach } from 'vitest';
import { readAccountGroups, saveAccountGroup } from '../../api/providerAccountGroupsApi';
import { useProviderAccountGroups } from './useProviderAccountGroups';

vi.mock('../../api/providerAccountGroupsApi', () => ({ readAccountGroups: vi.fn(), saveAccountGroup: vi.fn() }));
const read = vi.mocked(readAccountGroups), save = vi.mocked(saveAccountGroup);
beforeEach(() => { vi.resetAllMocks(); });
function deferred() {
  let finish!: (value: string[]) => void;
  const promise = new Promise<string[]>(resolve => { finish = resolve; });
  return { promise, finish };
}

it('serializes responsive-view writes and uses confirmed state, not an optimistic group', async () => {
  read.mockResolvedValue(['claude']);
  const pending = deferred(); save.mockReturnValue(pending.promise);
  const { result } = renderHook(() => useProviderAccountGroups('admin'));
  await waitFor(() => expect(result.current.providers).toEqual(['claude']));
  act(() => { result.current.set('codex', true); result.current.set('claude', false); });
  expect(save).toHaveBeenCalledTimes(1);
  expect(result.current.providers).toEqual(['claude']);
  await act(async () => pending.finish(['codex', 'claude']));
  expect(result.current.providers).toEqual(['codex', 'claude']);
});

it('blocks repeat writes after ambiguous result until current settings are reloaded', async () => {
  read.mockResolvedValueOnce([]).mockResolvedValueOnce(['codex']);
  save.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
  const { result } = renderHook(() => useProviderAccountGroups('admin'));
  await waitFor(() => expect(result.current.providers).toEqual([]));
  await act(async () => result.current.set('codex', true));
  expect(result.current.error).toMatch(/confirm/);
  await act(async () => result.current.set('codex', true));
  expect(save).toHaveBeenCalledTimes(1);
  await act(async () => result.current.reload());
  expect(result.current.providers).toEqual(['codex']);
  await act(async () => result.current.set('codex', false));
  expect(result.current.providers).toEqual([]);
});

it('ignores a late write after permission revocation and reloads for a different admin', async () => {
  read.mockResolvedValueOnce(['codex']).mockResolvedValueOnce([]);
  const pending = deferred(); save.mockReturnValueOnce(pending.promise);
  const { result, rerender } = renderHook(({ owner }: { owner: string | null }) => useProviderAccountGroups(owner), { initialProps: { owner: 'A' } as { owner: string | null } });
  await waitFor(() => expect(result.current.providers).toEqual(['codex']));
  act(() => result.current.set('codex', false));
  rerender({ owner: null });
  expect(save.mock.calls[0][2].aborted).toBe(true);
  expect(result.current.providers).toBeUndefined();
  await act(async () => pending.finish(['codex']));
  expect(result.current.providers).toBeUndefined();
  rerender({ owner: 'B' });
  await waitFor(() => expect(result.current.providers).toEqual([]));
});
