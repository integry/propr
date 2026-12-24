import { act, renderHook, waitFor } from '@testing-library/react';
import { vi, it, expect, beforeEach } from 'vitest';
import { readAccountGroups, saveAccountGroup, type GroupSettings } from '../../api/providerAccountGroupsApi';
import { useProviderAccountGroups } from './useProviderAccountGroups';

vi.mock('../../api/providerAccountGroupsApi', () => ({ readAccountGroups: vi.fn(), saveAccountGroup: vi.fn() }));
const read = vi.mocked(readAccountGroups), save = vi.mocked(saveAccountGroup);
beforeEach(() => { vi.resetAllMocks(); });
function deferred() {
  let finish!: (value: GroupSettings) => void;
  const promise = new Promise<GroupSettings>(resolve => { finish = resolve; });
  return { promise, finish };
}

it('serializes responsive-view writes and uses confirmed state, not an optimistic group', async () => {
  read.mockResolvedValue({ providers: ['claude'] });
  const pending = deferred(); save.mockReturnValue(pending.promise);
  const { result } = renderHook(() => useProviderAccountGroups('admin'));
  await waitFor(() => expect(result.current.providers).toEqual(['claude']));
  act(() => { result.current.set('codex', true); result.current.set('claude', false); });
  expect(save).toHaveBeenCalledTimes(1);
  expect(result.current.providers).toEqual(['claude']);
  await act(async () => pending.finish({ providers: ['codex', 'claude'] }));
  expect(result.current.providers).toEqual(['codex', 'claude']);
});

it('blocks repeat writes after ambiguous result until current settings are reloaded', async () => {
  read.mockResolvedValueOnce({ providers: [] }).mockResolvedValueOnce({ providers: ['codex'] });
  save.mockResolvedValueOnce({ providers: [] }).mockResolvedValueOnce({ providers: [] });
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
  read.mockResolvedValueOnce({ providers: ['codex'] }).mockResolvedValueOnce({ providers: [] });
  const pending = deferred(); save.mockReturnValueOnce(pending.promise);
  const { result, rerender } = renderHook(({ owner }: { owner: string | null }) => useProviderAccountGroups(owner), { initialProps: { owner: 'A' } as { owner: string | null } });
  await waitFor(() => expect(result.current.providers).toEqual(['codex']));
  act(() => result.current.set('codex', false));
  rerender({ owner: null });
  expect(save.mock.calls[0][2].aborted).toBe(true);
  expect(result.current.providers).toBeUndefined();
  await act(async () => pending.finish({ providers: ['codex'] }));
  expect(result.current.providers).toBeUndefined();
  rerender({ owner: 'B' });
  await waitFor(() => expect(result.current.providers).toEqual([]));
});

it('refreshes eligibility after a physical account save, without interrupting an in-flight group mutation', async () => {
  const prior = { providers: ['codex'], coverage: { codex: { accountIds: ['a', 'b'], models: { m: 2 } } } };
  const after = { providers: ['codex', 'claude'], coverage: { codex: { accountIds: ['a'], models: { m: 1 } } } };
  read.mockResolvedValueOnce(prior).mockResolvedValueOnce(after);
  const pending = deferred(); save.mockReturnValue(pending.promise);
  const { result, rerender } = renderHook(({revision}) => useProviderAccountGroups('admin', revision), {initialProps:{revision:'before'}});
  await waitFor(() => expect(result.current.coverage?.codex?.models).toEqual({m:2}));
  act(() => result.current.set('claude', true));
  rerender({revision:'after'});
  expect(result.current.coverage).toBeUndefined();
  expect(save.mock.calls[0][2].aborted).toBe(false);
  await act(async () => pending.finish({ ...prior, providers: ['codex', 'claude'] }));
  await waitFor(() => expect(result.current.coverage?.codex?.models).toEqual({m:1}));
  expect(read).toHaveBeenCalledTimes(2);
  expect(save).toHaveBeenCalledTimes(1);
});
