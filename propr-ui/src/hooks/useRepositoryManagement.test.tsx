/* eslint-disable max-lines */
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { useRepositoryManagement } from './useRepositoryManagement';
import {
  getInstanceCatalog,
  getRepoConfig,
  getAvailableGithubRepos,
  getRepositoriesIndexingStatus,
  getUserRepoPreferences,
  stopRepositoryIndexing,
  updateRepoConfig
} from '../api/proprApi';
import { triggerRepositoryIndexing } from '../api/repoIndexingApi';
import { CommittedConfigWriteError } from '../api/apiClient';
import { StaleConfigRevisionError } from '../api/configApi';

const authState = vi.hoisted(() => ({
  permissions: ['instance.manage_settings']
}));

const socketState = vi.hoisted(() => ({
  isConnected: false,
  subscribeToIndexingUpdates: vi.fn(),
  unsubscribeFromIndexingUpdates: vi.fn(),
  onIndexingUpdate: vi.fn(),
  indexingHandler: undefined as ((payload: {
    repository: string;
    branch?: string;
    phase: 'indexing' | 'files' | 'directories' | 'completed' | 'failed' | 'idle';
    progress?: number;
    totalFiles?: number;
    processedFiles?: number;
    totalDirectories?: number;
    processedDirectories?: number;
    timestamp: string;
    eventType: 'indexing_update';
  }) => void) | undefined
}));

vi.mock('../api/proprApi', () => ({
  getRepoConfig: vi.fn(),
  getInstanceCatalog: vi.fn(),
  updateRepoConfig: vi.fn(),
  getAvailableGithubRepos: vi.fn(),
  getRepositoriesIndexingStatus: vi.fn(),
  getUserRepoPreferences: vi.fn(),
  stopRepositoryIndexing: vi.fn(),
  updateUserRepoPreferences: vi.fn()
}));

vi.mock('../contexts/AuthContext', () => ({
  useCurrentUser: () => authState,
  userHasPermission: (user: { permissions: string[] } | null, permission: string) =>
    user?.permissions.includes(permission) === true
}));

vi.mock('../api/repoIndexingApi', () => ({
  triggerRepositoryIndexing: vi.fn(),
  getRepoStatusKey: (fullName: string, branch?: string) => branch && branch !== 'HEAD' ? `${fullName}:${branch}` : fullName
}));

vi.mock('../contexts/useSocket', () => ({
  useSocket: () => ({
    isConnected: socketState.isConnected,
    subscribeToIndexingUpdates: socketState.subscribeToIndexingUpdates,
    unsubscribeFromIndexingUpdates: socketState.unsubscribeFromIndexingUpdates,
    onIndexingUpdate: (callback: typeof socketState.indexingHandler) => {
      socketState.onIndexingUpdate(callback);
      socketState.indexingHandler = callback;
      return vi.fn();
    }
  })
}));

const mockGetInstanceCatalog = vi.mocked(getInstanceCatalog);
const mockGetRepoConfig = vi.mocked(getRepoConfig);
const mockGetAvailableGithubRepos = vi.mocked(getAvailableGithubRepos);
const mockGetRepositoriesIndexingStatus = vi.mocked(getRepositoriesIndexingStatus);
const mockGetUserRepoPreferences = vi.mocked(getUserRepoPreferences);
const mockStopRepositoryIndexing = vi.mocked(stopRepositoryIndexing);
const mockTriggerRepositoryIndexing = vi.mocked(triggerRepositoryIndexing);
const mockUpdateRepoConfig = vi.mocked(updateRepoConfig);

describe('useRepositoryManagement', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.stubGlobal('confirm', vi.fn(() => true));
    vi.stubGlobal('alert', vi.fn());
    socketState.isConnected = false;
    socketState.indexingHandler = undefined;
    socketState.subscribeToIndexingUpdates.mockReset();
    socketState.unsubscribeFromIndexingUpdates.mockReset();
    socketState.onIndexingUpdate.mockReset();
    authState.permissions = ['instance.manage_settings'];

    mockGetRepoConfig.mockResolvedValue({
      repos_to_monitor: [{ id: 'repo-1', name: 'integry/propr', enabled: true, baseBranch: 'release/2026' }]
    });
    mockGetAvailableGithubRepos.mockResolvedValue({ repos: ['integry/propr'] });
    mockGetRepositoriesIndexingStatus.mockResolvedValue({
      repositories: [{
        full_name: 'integry/propr',
        branch: 'release/2026',
        indexing_status: 'idle',
        last_indexed_at: null,
        last_indexed_hash: null,
        last_indexed_commit_message: null
      }]
    });
    mockGetUserRepoPreferences.mockResolvedValue({});
    mockStopRepositoryIndexing.mockResolvedValue({ success: true });
    mockTriggerRepositoryIndexing.mockResolvedValue({ success: true });
    mockUpdateRepoConfig.mockResolvedValue({ success: true, revision: 'saved-revision', repos_to_monitor: [{ id: 'repo-1', name: 'integry/propr', enabled: true, baseBranch: 'release/2026' }] });
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('keeps optimistic indexing state after a successful reindex trigger until a socket update arrives', async () => {
    const { result } = renderHook(() => useRepositoryManagement());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(mockGetRepositoriesIndexingStatus).toHaveBeenCalledTimes(1);

    await act(async () => {
      await result.current.handleReindexRepo('integry/propr', 'release/2026');
    });

    expect(mockGetRepositoriesIndexingStatus).toHaveBeenCalledTimes(1);
    expect(result.current.indexingStatuses['integry/propr:release/2026']).toMatchObject({
      indexing_status: 'indexing',
      branch: 'release/2026'
    });
  });

  it('does not trigger a timer-based refresh after a successful stop request', async () => {
    const { result } = renderHook(() => useRepositoryManagement());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(mockGetRepositoriesIndexingStatus).toHaveBeenCalledTimes(1);

    await act(async () => {
      await result.current.handleStopIndexing('integry/propr', 'release/2026');
    });

    await act(async () => {
      vi.advanceTimersByTime(5000);
    });

    expect(mockGetRepositoriesIndexingStatus).toHaveBeenCalledTimes(1);
  });

  it('uses the sanitized catalog and keeps installation controls inert for members', async () => {
    authState.permissions = [];
    mockGetInstanceCatalog.mockResolvedValue({
      agents: [],
      repositories: [{
        name: 'integry/propr',
        enabled: true,
        baseBranch: 'release/2026'
      }]
    });

    const { result } = renderHook(() => useRepositoryManagement());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(mockGetRepoConfig).not.toHaveBeenCalled();
    expect(mockGetInstanceCatalog).toHaveBeenCalledTimes(1);
    expect(mockGetAvailableGithubRepos).not.toHaveBeenCalled();
    expect(result.current.repos[0]).toMatchObject({
      name: 'integry/propr',
      enabled: true,
      autoFollowupOnFailedCi: false,
      visualPreview: { enabled: false, types: ['image'] },
      baseBranch: 'release/2026'
    });

    act(() => result.current.handleToggleRepo(result.current.repos[0].id));
    act(() => result.current.handleToggleAutoCiFollowup(result.current.repos[0].id));
    act(() => result.current.handleUpdateVisualPreview(result.current.repos[0].id, { enabled: true, types: ['video'] }));

    expect(result.current.repos[0].enabled).toBe(true);
    expect(result.current.repos[0].autoFollowupOnFailedCi).toBe(false);
    expect(mockUpdateRepoConfig).not.toHaveBeenCalled();
  });

  it('preserves loaded automatic CI follow-up state and defaults legacy entries off', async () => {
    mockGetRepoConfig.mockResolvedValue({
      repos_to_monitor: [
        { id: 'repo-1', name: 'integry/propr', enabled: true, autoFollowupOnFailedCi: true },
        { id: 'repo-2', name: 'integry/legacy', enabled: true }
      ]
    });

    const { result } = renderHook(() => useRepositoryManagement());
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.repos.map(repo => repo.autoFollowupOnFailedCi)).toEqual([true, false]);
    expect(result.current.repos.map(repo => repo.visualPreview)).toEqual([
      { enabled: false, types: ['image'] },
      { enabled: false, types: ['image'] }
    ]);
  });

  it('synchronizes visual preview settings across repository branch entries', async () => {
    mockGetRepoConfig.mockResolvedValue({
      repos_to_monitor: [
        { id: 'repo-main', name: 'integry/propr', enabled: true, baseBranch: 'main' },
        { id: 'repo-release', name: 'INTEGRY/PROPR', enabled: true, baseBranch: 'release' },
        { id: 'repo-other', name: 'integry/other', enabled: true }
      ]
    });

    const { result } = renderHook(() => useRepositoryManagement());
    await waitFor(() => expect(result.current.loading).toBe(false));

    act(() => result.current.handleUpdateVisualPreview('repo-main', {
      enabled: true,
      types: ['image', 'video'],
      instructions: 'Capture desktop and mobile.'
    }));
    await waitFor(() => expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(1));

    const savedRepos = mockUpdateRepoConfig.mock.calls[0][0];
    expect(savedRepos[0].visualPreview).toEqual(savedRepos[1].visualPreview);
    expect(savedRepos[0].visualPreview).toEqual({
      enabled: true,
      types: ['image', 'video'],
      instructions: 'Capture desktop and mobile.'
    });
    expect(savedRepos[2].visualPreview).toEqual({ enabled: false, types: ['image'] });
  });

  it('adds the selected automatic CI setting without changing existing repositories', async () => {
    mockGetRepoConfig.mockResolvedValue({
      repos_to_monitor: [
        { id: 'repo-1', name: 'integry/propr', enabled: true, autoFollowupOnFailedCi: false }
      ]
    });

    const { result } = renderHook(() => useRepositoryManagement());
    await waitFor(() => expect(result.current.loading).toBe(false));

    act(() => {
      result.current.handleAddRepo('integry/new', 'New', 'main', true);
    });
    await waitFor(() => expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(1));

    const savedRepos = mockUpdateRepoConfig.mock.calls[0][0];
    expect(savedRepos[0].autoFollowupOnFailedCi).toBe(false);
    expect(savedRepos[1]).toMatchObject({
      name: 'integry/new',
      autoFollowupOnFailedCi: true,
      alias: 'New',
      baseBranch: 'main'
    });
  });

  it('preserves enabled automatic CI follow-up when adding another branch unchecked', async () => {
    mockGetRepoConfig.mockResolvedValue({
      repos_to_monitor: [
        { id: 'repo-main', name: 'integry/propr', enabled: true, baseBranch: 'main', autoFollowupOnFailedCi: true }
      ]
    });

    const { result } = renderHook(() => useRepositoryManagement());
    await waitFor(() => expect(result.current.loading).toBe(false));

    act(() => {
      result.current.handleAddRepo('integry/propr', '', 'release', false);
    });
    await waitFor(() => expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(1));

    const savedRepos = mockUpdateRepoConfig.mock.calls[0][0];
    expect(savedRepos).toHaveLength(2);
    expect(savedRepos[0].autoFollowupOnFailedCi).toBe(true);
    expect(savedRepos[1]).toMatchObject({
      name: 'integry/propr',
      baseBranch: 'release',
      autoFollowupOnFailedCi: false
    });
  });

  it('enables visual previews for every branch when adding a repository with previews selected', async () => {
    mockGetRepoConfig.mockResolvedValue({
      repos_to_monitor: [
        { id: 'repo-main', name: 'integry/propr', enabled: true, baseBranch: 'main', visualPreview: { enabled: false, types: ['video'], instructions: 'Capture mobile.' } },
        { id: 'repo-other', name: 'integry/other', enabled: true }
      ]
    });

    const { result } = renderHook(() => useRepositoryManagement());
    await waitFor(() => expect(result.current.loading).toBe(false));

    act(() => {
      result.current.handleAddRepo('integry/propr', '', 'release', false, { enabled: true, types: ['image', 'video'], instructions: '  ' });
    });
    await waitFor(() => expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(1));

    const savedRepos = mockUpdateRepoConfig.mock.calls[0][0];
    const expectedPreview = { enabled: true, types: ['image', 'video'], instructions: 'Capture mobile.' };
    expect(savedRepos[0].visualPreview).toEqual(expectedPreview);
    expect(savedRepos[1].visualPreview).toEqual({ enabled: false, types: ['image'] });
    expect(savedRepos[2]).toMatchObject({ name: 'integry/propr', baseBranch: 'release', visualPreview: expectedPreview });
  });

  it('preserves enabled visual previews when adding another branch unchecked', async () => {
    mockGetRepoConfig.mockResolvedValue({
      repos_to_monitor: [
        { id: 'repo-main', name: 'integry/propr', enabled: true, baseBranch: 'main', visualPreview: { enabled: true, types: ['image'] } }
      ]
    });

    const { result } = renderHook(() => useRepositoryManagement());
    await waitFor(() => expect(result.current.loading).toBe(false));

    act(() => {
      result.current.handleAddRepo('integry/propr', '', 'release', false, { enabled: false, types: ['video'], instructions: 'Ignored.' });
    });
    await waitFor(() => expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(1));

    const savedRepos = mockUpdateRepoConfig.mock.calls[0][0];
    expect(savedRepos.map(repo => repo.visualPreview)).toEqual([
      { enabled: true, types: ['image'] },
      { enabled: true, types: ['image'] }
    ]);
  });

  it('saves the selected preview types and trimmed instructions when adding a repository', async () => {
    mockGetRepoConfig.mockResolvedValue({ repos_to_monitor: [] });

    const { result } = renderHook(() => useRepositoryManagement());
    await waitFor(() => expect(result.current.loading).toBe(false));

    act(() => {
      result.current.handleAddRepo('integry/new', '', '', false, { enabled: true, types: ['video'], instructions: '  Capture desktop and mobile.  ' });
    });
    await waitFor(() => expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(1));

    expect(mockUpdateRepoConfig.mock.calls[0][0][0].visualPreview).toEqual({
      enabled: true,
      types: ['video'],
      instructions: 'Capture desktop and mobile.'
    });
  });

  it('toggles automatic CI follow-up for one repository without changing others', async () => {
    mockGetRepoConfig.mockResolvedValue({
      repos_to_monitor: [
        { id: 'repo-1', name: 'integry/propr', enabled: true, autoFollowupOnFailedCi: true },
        { id: 'repo-2', name: 'integry/other', enabled: true, autoFollowupOnFailedCi: false }
      ]
    });

    const { result } = renderHook(() => useRepositoryManagement());
    await waitFor(() => expect(result.current.loading).toBe(false));

    act(() => result.current.handleToggleAutoCiFollowup('repo-2'));
    await waitFor(() => expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(1));

    const savedRepos = mockUpdateRepoConfig.mock.calls[0][0];
    expect(savedRepos.map(repo => repo.autoFollowupOnFailedCi)).toEqual([true, true]);
  });

  it('round-trips the validation workflow selection and shares it across branch entries', async () => {
    mockGetRepoConfig.mockResolvedValue({
      repos_to_monitor: [
        {
          id: 'repo-main', name: 'integry/propr', enabled: true, baseBranch: 'main',
          cancelCiDuringFollowup: true, cancelCiDuringFollowupWorkflows: [' pr-build-check.yml ', 'PR-Build-Check.yml']
        },
        // An entry written before the selection existed carries none of its own.
        { id: 'repo-release', name: 'INTEGRY/PROPR', enabled: true, baseBranch: 'release', cancelCiDuringFollowup: true },
        { id: 'repo-other', name: 'integry/other', enabled: true }
      ]
    });

    const { result } = renderHook(() => useRepositoryManagement());
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.repos.map(repo => repo.cancelCiDuringFollowupWorkflows)).toEqual([['pr-build-check.yml'], [], []]);
    // Both branch entries of the repository show the one selection it has.
    expect(result.current.filteredRepos.map(repo => repo.cancelCiDuringFollowupWorkflows))
      .toEqual([['pr-build-check.yml'], ['pr-build-check.yml'], []]);

    act(() => result.current.handleUpdateCancelCiWorkflows('repo-release', ['pr-build-check.yml', '.github/workflows/pr-test-on-label.yml']));
    await waitFor(() => expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(1));

    const savedRepos = mockUpdateRepoConfig.mock.calls[0][0];
    expect(savedRepos.map(repo => repo.cancelCiDuringFollowupWorkflows)).toEqual([
      ['pr-build-check.yml', '.github/workflows/pr-test-on-label.yml'],
      ['pr-build-check.yml', '.github/workflows/pr-test-on-label.yml'],
      []
    ]);
  });

  it('displays the whole repository-wide selection the worker may cancel, not just the first entry\u2019s', async () => {
    mockGetRepoConfig.mockResolvedValue({
      repos_to_monitor: [
        {
          id: 'repo-main', name: 'integry/propr', enabled: true, baseBranch: 'main',
          cancelCiDuringFollowup: true, cancelCiDuringFollowupWorkflows: ['a.yml']
        },
        {
          id: 'repo-release', name: 'INTEGRY/PROPR', enabled: true, baseBranch: 'release',
          cancelCiDuringFollowup: true, cancelCiDuringFollowupWorkflows: ['b.yml', 'A.YML']
        },
        { id: 'repo-other', name: 'integry/other', enabled: true }
      ]
    });

    const { result } = renderHook(() => useRepositoryManagement());
    await waitFor(() => expect(result.current.loading).toBe(false));

    // The worker cancels the union of both entries, so the settings must show it.
    expect(result.current.filteredRepos.map(repo => repo.cancelCiDuringFollowupWorkflows))
      .toEqual([['a.yml', 'b.yml'], ['a.yml', 'b.yml'], []]);
  });

  it('preserves per-entry automatic CI follow-up state while displaying duplicate branches consistently', async () => {
    mockGetRepoConfig.mockResolvedValue({
      repos_to_monitor: [
        { id: 'repo-main', name: 'integry/propr', enabled: true, baseBranch: 'main', autoFollowupOnFailedCi: false },
        { id: 'repo-release', name: 'INTEGRY/PROPR', enabled: true, baseBranch: 'release', autoFollowupOnFailedCi: true },
        { id: 'repo-other', name: 'integry/other', enabled: true, autoFollowupOnFailedCi: false }
      ]
    });

    const { result } = renderHook(() => useRepositoryManagement());
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.repos.map(repo => repo.autoFollowupOnFailedCi)).toEqual([false, true, false]);
    expect(result.current.filteredRepos.map(repo => repo.autoFollowupOnFailedCi)).toEqual([true, true, false]);

    act(() => result.current.handleToggleAutoCiFollowup('repo-main'));
    await waitFor(() => expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(1));

    const savedRepos = mockUpdateRepoConfig.mock.calls[0][0];
    expect(savedRepos.map(repo => repo.autoFollowupOnFailedCi)).toEqual([false, false, false]);
  });

  it('does not overwrite per-entry automatic CI follow-up state during an unrelated save', async () => {
    mockGetRepoConfig.mockResolvedValue({
      repos_to_monitor: [
        { id: 'repo-main', name: 'integry/propr', enabled: true, baseBranch: 'main', autoFollowupOnFailedCi: false },
        { id: 'repo-release', name: 'integry/propr', enabled: true, baseBranch: 'release', autoFollowupOnFailedCi: true }
      ]
    });

    const { result } = renderHook(() => useRepositoryManagement());
    await waitFor(() => expect(result.current.loading).toBe(false));

    act(() => result.current.handleToggleRepo('repo-main'));
    await waitFor(() => expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(1));

    const savedRepos = mockUpdateRepoConfig.mock.calls[0][0];
    expect(savedRepos.map(repo => repo.autoFollowupOnFailedCi)).toEqual([false, true]);
  });

  it('defaults notifications on for legacy entries and writes the toggle to every branch entry', async () => {
    mockGetRepoConfig.mockResolvedValue({
      repos_to_monitor: [
        { id: 'repo-main', name: 'integry/propr', enabled: true, baseBranch: 'main' },
        { id: 'repo-release', name: 'INTEGRY/PROPR', enabled: true, baseBranch: 'release' },
        { id: 'repo-other', name: 'integry/other', enabled: true },
        'integry/legacy' as never
      ]
    });

    const { result } = renderHook(() => useRepositoryManagement());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.filteredRepos.map(repo => repo.notificationsEnabled)).toEqual([true, true, true, true]);

    act(() => result.current.handleToggleNotifications('repo-main'));
    await waitFor(() => expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(1));

    const savedRepos = mockUpdateRepoConfig.mock.calls[0][0];
    expect(savedRepos.map(repo => repo.notificationsEnabled)).toEqual([false, false, true, true]);
  });

  it('keeps notifications enabled unless every branch entry opts out', async () => {
    mockGetRepoConfig.mockResolvedValue({
      repos_to_monitor: [
        { id: 'repo-main', name: 'integry/propr', enabled: true, baseBranch: 'main', notificationsEnabled: false },
        { id: 'repo-release', name: 'integry/propr', enabled: true, baseBranch: 'release' },
        { id: 'repo-other', name: 'integry/other', enabled: true, notificationsEnabled: false }
      ]
    });

    const { result } = renderHook(() => useRepositoryManagement());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.filteredRepos.map(repo => repo.notificationsEnabled)).toEqual([true, true, false]);

    act(() => result.current.handleToggleNotifications('repo-release'));
    await waitFor(() => expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(1));
    expect(mockUpdateRepoConfig.mock.calls[0][0].map(repo => repo.notificationsEnabled)).toEqual([false, false, false]);
  });

  it('does not save notification changes for read-only users', async () => {
    authState.permissions = [];
    mockGetInstanceCatalog.mockResolvedValue({
      agents: [],
      repositories: [{ name: 'integry/propr', enabled: true, notificationsEnabled: false }]
    });

    const { result } = renderHook(() => useRepositoryManagement());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.repos[0].notificationsEnabled).toBe(false);

    act(() => result.current.handleToggleNotifications(result.current.repos[0].id));
    expect(mockUpdateRepoConfig).not.toHaveBeenCalled();
  });

  it('persists new repositories with notifications enabled and new branches with the shared setting', async () => {
    mockGetRepoConfig.mockResolvedValue({
      repos_to_monitor: [
        { id: 'repo-main', name: 'integry/propr', enabled: true, baseBranch: 'main', notificationsEnabled: false }
      ]
    });

    const { result } = renderHook(() => useRepositoryManagement());
    await waitFor(() => expect(result.current.loading).toBe(false));

    act(() => { result.current.handleAddRepo('integry/new', '', '', false); });
    await waitFor(() => expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(1));
    act(() => { result.current.handleAddRepo('integry/propr', '', 'release', false); });
    await waitFor(() => expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(2));

    const savedRepos = mockUpdateRepoConfig.mock.calls[1][0];
    expect(savedRepos.map(repo => [repo.name, repo.baseBranch, repo.notificationsEnabled])).toEqual([
      ['integry/propr', 'main', false],
      ['integry/new', undefined, true],
      ['integry/propr', 'release', false]
    ]);
  });

  it('reloads authoritative repositories before surfacing a committed-write warning', async () => {
    mockGetRepoConfig
      .mockResolvedValueOnce({ repos_to_monitor: [{ id: 'repo-1', name: 'integry/propr', enabled: true, baseBranch: 'release/2026' }] })
      .mockResolvedValueOnce({ repos_to_monitor: [{ id: 'repo-current', name: 'integry/propr', enabled: true, alias: 'server-current', baseBranch: 'release/2026' }] });
    mockUpdateRepoConfig.mockRejectedValueOnce(new CommittedConfigWriteError(409, {
      committed: true,
      warning: 'Repositories were saved, but the lock was lost afterward.',
      lock_lost_after_commit: true,
    }));
    const { result } = renderHook(() => useRepositoryManagement());
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.handleToggleRepo(result.current.repos[0].id));
    await waitFor(() => expect(result.current.saveStatus).toBe('error'));
    expect(mockGetRepoConfig).toHaveBeenCalledTimes(2);
    expect(result.current.repos[0]).toMatchObject({ id: 'repo-current', enabled: true, alias: 'server-current' });
    expect(result.current.error).toContain('saved');
  });

  it('blocks a blind retry when committed repository state cannot be refreshed', async () => {
    mockGetRepoConfig
      .mockResolvedValueOnce({ repos_to_monitor: [{ id: 'repo-1', name: 'integry/propr', enabled: true, baseBranch: 'release/2026' }] })
      .mockRejectedValueOnce(new Error('refresh unavailable'));
    mockUpdateRepoConfig.mockRejectedValueOnce(new CommittedConfigWriteError(500, { committed: true, error: 'Repositories were saved, but publication failed.' }));
    const { result } = renderHook(() => useRepositoryManagement());
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.handleToggleRepo(result.current.repos[0].id));
    await waitFor(() => expect(result.current.saveStatus).toBe('error'));
    expect(result.current.error).toContain('Reload this page before editing repositories again');
    act(() => result.current.handleToggleRepo(result.current.repos[0].id)); expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(1);
  });

  it('sends the loaded repository revision and uses each save response revision for the next save', async () => {
    const repo = { id: 'repo-1', name: 'integry/propr', enabled: true };
    mockGetRepoConfig.mockResolvedValueOnce({ repos_to_monitor: [repo], revision: 'rev-1' });
    mockUpdateRepoConfig
      .mockResolvedValueOnce({ success: true, repos_to_monitor: [{ ...repo, enabled: false }], revision: 'rev-2' })
      .mockResolvedValueOnce({ success: true, repos_to_monitor: [{ ...repo, enabled: true }], revision: 'rev-3' });
    const { result } = renderHook(() => useRepositoryManagement());
    await waitFor(() => expect(result.current.loading).toBe(false));

    act(() => result.current.handleToggleRepo('repo-1'));
    await waitFor(() => expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(1));
    expect(mockUpdateRepoConfig.mock.calls[0][1]).toEqual({ expectedRevision: 'rev-1' });

    await waitFor(() => expect(result.current.repos[0].enabled).toBe(false));
    act(() => result.current.handleToggleRepo('repo-1'));
    await waitFor(() => expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(2));
    expect(mockUpdateRepoConfig.mock.calls[1][1]).toEqual({ expectedRevision: 'rev-2' });
  });

  it('reloads the repository list and asks the user to repeat the change on STALE_REVISION', async () => {
    const one = { id: 'repo-1', name: 'integry/acme', enabled: true };
    const added = { id: 'repo-2', name: 'integry/added', enabled: true };
    mockGetRepoConfig
      .mockResolvedValueOnce({ repos_to_monitor: [one], revision: 'rev-1' })
      .mockResolvedValueOnce({ repos_to_monitor: [one, added], revision: 'rev-2' });
    mockUpdateRepoConfig.mockRejectedValueOnce(new StaleConfigRevisionError());
    const { result } = renderHook(() => useRepositoryManagement());
    await waitFor(() => expect(result.current.loading).toBe(false));

    act(() => result.current.handleToggleRepo('repo-1'));
    await waitFor(() => expect(result.current.saveStatus).toBe('error'));
    expect(mockGetRepoConfig).toHaveBeenCalledTimes(2);
    expect(result.current.repos.map(repo => repo.name)).toEqual(['integry/acme', 'integry/added']);
    expect(result.current.error).toMatch(/changed since this page loaded/i);
    expect(result.current.error).toMatch(/repeat your change/i);

    mockUpdateRepoConfig.mockResolvedValueOnce({ success: true, repos_to_monitor: [one, added], revision: 'rev-3' });
    act(() => result.current.handleToggleRepo('repo-1'));
    await waitFor(() => expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(2));
    expect(mockUpdateRepoConfig.mock.calls[1][1]).toEqual({ expectedRevision: 'rev-2' });
  });

  it('blocks further saves when refreshing a stale repository list fails', async () => {
    mockGetRepoConfig
      .mockResolvedValueOnce({ repos_to_monitor: [{ id: 'repo-1', name: 'integry/propr', enabled: true }], revision: 'rev-1' })
      .mockRejectedValueOnce(new Error('offline'));
    mockUpdateRepoConfig.mockRejectedValueOnce(new StaleConfigRevisionError());
    const { result } = renderHook(() => useRepositoryManagement());
    await waitFor(() => expect(result.current.loading).toBe(false));

    act(() => result.current.handleToggleRepo('repo-1'));
    await waitFor(() => expect(result.current.saveStatus).toBe('error'));
    expect(result.current.error).toContain('Reload this page and repeat your change');

    act(() => result.current.handleToggleRepo('repo-1'));
    await waitFor(() => expect(result.current.error).toBe('Reload the current repository configuration before saving again.'));
    expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(1);
  });

  it('waits for an in-flight save before sending the next save with the updated revision', async () => {
    const repo = { id: 'repo-1', name: 'integry/propr', enabled: true };
    mockGetRepoConfig.mockResolvedValueOnce({ repos_to_monitor: [repo], revision: 'rev-1' });
    type SaveResult = Awaited<ReturnType<typeof updateRepoConfig>>;
    let resolveFirst: ((value: SaveResult) => void) | undefined;
    mockUpdateRepoConfig
      .mockImplementationOnce(() => new Promise<SaveResult>(resolve => { resolveFirst = resolve; }))
      .mockResolvedValueOnce({ success: true, repos_to_monitor: [repo], revision: 'rev-3' });
    const { result } = renderHook(() => useRepositoryManagement());
    await waitFor(() => expect(result.current.loading).toBe(false));

    act(() => result.current.handleToggleRepo('repo-1'));
    await waitFor(() => expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.repos[0].enabled).toBe(false));

    act(() => result.current.handleToggleNotifications('repo-1'));
    expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirst?.({ success: true, repos_to_monitor: [repo], revision: 'rev-2' });
      await Promise.resolve();
    });
    await waitFor(() => expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(2));
    expect(mockUpdateRepoConfig.mock.calls[1][1]).toEqual({ expectedRevision: 'rev-2' });
  });

  it('drops a save queued behind a stale conflict instead of overwriting the reloaded list', async () => {
    const one = { id: 'repo-1', name: 'integry/acme', enabled: true };
    const added = { id: 'repo-2', name: 'integry/added', enabled: true };
    mockGetRepoConfig
      .mockResolvedValueOnce({ repos_to_monitor: [one], revision: 'rev-1' })
      .mockResolvedValueOnce({ repos_to_monitor: [one, added], revision: 'rev-2' });
    type SaveResult = Awaited<ReturnType<typeof updateRepoConfig>>;
    let rejectFirst: ((error: unknown) => void) | undefined;
    mockUpdateRepoConfig.mockImplementationOnce(() => new Promise<SaveResult>((_resolve, reject) => { rejectFirst = reject; }));
    const { result } = renderHook(() => useRepositoryManagement());
    await waitFor(() => expect(result.current.loading).toBe(false));

    act(() => result.current.handleToggleRepo('repo-1'));
    await waitFor(() => expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.repos[0].enabled).toBe(false));
    act(() => result.current.handleToggleNotifications('repo-1'));

    await act(async () => {
      rejectFirst?.(new StaleConfigRevisionError());
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.saveStatus).toBe('error'));
    expect(result.current.repos.map(repo => repo.name)).toEqual(['integry/acme', 'integry/added']);
    expect(result.current.error).toMatch(/repeat your change/i);

    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(1);
  });

  it('applies branch-aware websocket updates and clears stale progress for terminal states', async () => {
    socketState.isConnected = true;

    const { result } = renderHook(() => useRepositoryManagement());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(socketState.subscribeToIndexingUpdates).toHaveBeenCalledTimes(1);
    // The subscription effect may re-run when loading settles (the socket mock
    // returns a fresh onIndexingUpdate identity per render); each re-run
    // unsubscribes first, so we assert registration, not render-count trivia.
    expect(socketState.onIndexingUpdate).toHaveBeenCalled();

    await act(async () => {
      socketState.indexingHandler?.({
        eventType: 'indexing_update',
        repository: 'integry/propr',
        branch: 'release/2026',
        phase: 'directories',
        progress: 75,
        totalFiles: 100,
        processedFiles: 100,
        totalDirectories: 20,
        processedDirectories: 15,
        timestamp: new Date().toISOString()
      });
    });

    expect(result.current.indexingStatuses['integry/propr:release/2026']).toMatchObject({
      full_name: 'integry/propr',
      branch: 'release/2026',
      indexing_status: 'indexing',
      progress: {
        phase: 'directories',
        totalDirectories: 20,
        processedDirectories: 15,
        percentComplete: 75
      }
    });

    await act(async () => {
      socketState.indexingHandler?.({
        eventType: 'indexing_update',
        repository: 'integry/propr',
        branch: 'release/2026',
        phase: 'completed',
        timestamp: new Date().toISOString()
      });
    });

    expect(result.current.indexingStatuses['integry/propr:release/2026']).toMatchObject({
      full_name: 'integry/propr',
      branch: 'release/2026',
      indexing_status: 'completed',
      progress: {
        phase: 'completed',
        totalFiles: 0,
        processedFiles: 0,
        totalDirectories: 0,
        processedDirectories: 0,
        percentComplete: 100
      }
    });

    await act(async () => {
      socketState.indexingHandler?.({
        eventType: 'indexing_update',
        repository: 'integry/propr',
        branch: 'release/2026',
        phase: 'idle',
        timestamp: new Date().toISOString()
      });
    });

    expect(result.current.indexingStatuses['integry/propr:release/2026']).toMatchObject({
      full_name: 'integry/propr',
      branch: 'release/2026',
      indexing_status: 'idle'
    });
    expect(result.current.indexingStatuses['integry/propr:release/2026'].progress).toBeUndefined();
  });

  it('applies an immediate idle websocket stop event for active jobs', async () => {
    socketState.isConnected = true;

    const { result } = renderHook(() => useRepositoryManagement());

    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      socketState.indexingHandler?.({
        eventType: 'indexing_update',
        repository: 'integry/propr',
        branch: 'release/2026',
        phase: 'files',
        progress: 10,
        totalFiles: 100,
        processedFiles: 10,
        timestamp: new Date().toISOString()
      });
    });

    expect(result.current.indexingStatuses['integry/propr:release/2026']).toMatchObject({
      indexing_status: 'indexing'
    });

    await act(async () => {
      socketState.indexingHandler?.({
        eventType: 'indexing_update',
        repository: 'integry/propr',
        branch: 'release/2026',
        phase: 'idle',
        timestamp: new Date().toISOString()
      });
    });

    expect(result.current.indexingStatuses['integry/propr:release/2026']).toMatchObject({
      indexing_status: 'idle'
    });
    expect(result.current.indexingStatuses['integry/propr:release/2026'].progress).toBeUndefined();
  });

  it('ignores late progress events after a terminal websocket update', async () => {
    socketState.isConnected = true;

    const { result } = renderHook(() => useRepositoryManagement());

    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.handleReindexRepo('integry/propr', 'release/2026');
    });

    expect(result.current.indexingStatuses['integry/propr:release/2026']).toMatchObject({
      indexing_status: 'indexing'
    });

    await act(async () => {
      socketState.indexingHandler?.({
        eventType: 'indexing_update',
        repository: 'integry/propr',
        branch: 'release/2026',
        phase: 'idle',
        timestamp: new Date().toISOString()
      });
    });

    await act(async () => {
      socketState.indexingHandler?.({
        eventType: 'indexing_update',
        repository: 'integry/propr',
        branch: 'release/2026',
        phase: 'files',
        progress: 20,
        totalFiles: 100,
        processedFiles: 20,
        timestamp: new Date().toISOString()
      });
    });

    expect(result.current.indexingStatuses['integry/propr:release/2026']).toMatchObject({
      indexing_status: 'idle'
    });
    expect(result.current.indexingStatuses['integry/propr:release/2026'].progress).toBeUndefined();
  });

  it('resets completed progress when a new indexing event starts', async () => {
    socketState.isConnected = true;

    mockGetRepositoriesIndexingStatus.mockResolvedValue({
      repositories: [{
        full_name: 'integry/propr',
        branch: 'release/2026',
        indexing_status: 'completed',
        last_indexed_at: null,
        last_indexed_hash: null,
        last_indexed_commit_message: null,
        progress: {
          totalFiles: 100,
          processedFiles: 100,
          percentComplete: 100,
          inputTokens: 0,
          outputTokens: 0,
          phase: 'completed',
          totalDirectories: 20,
          processedDirectories: 20
        }
      }]
    });

    const { result } = renderHook(() => useRepositoryManagement());

    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      socketState.indexingHandler?.({
        eventType: 'indexing_update',
        repository: 'integry/propr',
        branch: 'release/2026',
        phase: 'indexing',
        timestamp: new Date().toISOString()
      });
    });

    expect(result.current.indexingStatuses['integry/propr:release/2026']).toMatchObject({
      indexing_status: 'indexing',
      progress: {
        phase: 'files',
        totalFiles: 0,
        processedFiles: 0,
        totalDirectories: 0,
        processedDirectories: 0,
        percentComplete: 0
      }
    });
  });

  it('accepts progress updates after reconnect when the start event was missed', async () => {
    socketState.isConnected = true;

    const { result } = renderHook(() => useRepositoryManagement());

    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.indexingStatuses['integry/propr:release/2026']).toMatchObject({
      indexing_status: 'idle'
    });

    await act(async () => {
      socketState.indexingHandler?.({
        eventType: 'indexing_update',
        repository: 'integry/propr',
        branch: 'release/2026',
        phase: 'files',
        progress: 20,
        totalFiles: 100,
        processedFiles: 20,
        timestamp: new Date().toISOString()
      });
    });

    expect(result.current.indexingStatuses['integry/propr:release/2026']).toMatchObject({
      indexing_status: 'indexing',
      progress: {
        phase: 'files',
        totalFiles: 100,
        processedFiles: 20,
        percentComplete: 20
      }
    });
  });
});
