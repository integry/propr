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
import { CommittedConfigWriteError, setAuthenticatedApiReadIdentity } from '../api/apiClient';
import { StaleRepositoryConfigError } from '../api/configApi';

const authState = vi.hoisted(() => ({
  id: 'initial-account',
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
    authState.id = 'initial-account';
    authState.permissions = ['instance.manage_settings'];

    mockGetRepoConfig.mockResolvedValue({
      revision: 'read-revision', repos_to_monitor: [{ id: 'repo-1', name: 'integry/propr', enabled: true, baseBranch: 'release/2026' }]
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

  it('requests installation-scoped suggestions only for repository management', async () => {
    const { result } = renderHook(() => useRepositoryManagement());
    await waitFor(() => expect(result.current.availableRepos).toEqual(['integry/propr']));
    expect(mockGetAvailableGithubRepos).toHaveBeenCalledWith('installation');
  });

  afterEach(() => {
    vi.clearAllMocks();
    setAuthenticatedApiReadIdentity(null);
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
      revision: 'read-revision', repos_to_monitor: [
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
      revision: 'read-revision', repos_to_monitor: [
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
      revision: 'read-revision', repos_to_monitor: [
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

  it('adds an exact Unicode branch without conflating it with the existing plain branch', async () => {
    mockGetRepoConfig.mockResolvedValue({ revision: 'read-revision', repos_to_monitor: [
      { id: 'repo-main', name: 'integry/propr', enabled: true, baseBranch: 'main' },
    ] });
    const { result } = renderHook(() => useRepositoryManagement());
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => { result.current.handleAddRepo('integry/propr', '', 'main\u00a0', false); });
    await waitFor(() => expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(1));
    expect(mockUpdateRepoConfig.mock.calls[0][0].map(repo => repo.baseBranch)).toEqual(['main', 'main\u00a0']);
  });

  it('preserves enabled automatic CI follow-up when adding another branch unchecked', async () => {
    mockGetRepoConfig.mockResolvedValue({
      revision: 'read-revision', repos_to_monitor: [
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
      revision: 'read-revision', repos_to_monitor: [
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
      revision: 'read-revision', repos_to_monitor: [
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
    mockGetRepoConfig.mockResolvedValue({ revision: 'read-revision', repos_to_monitor: [] });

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
      revision: 'read-revision', repos_to_monitor: [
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
      revision: 'read-revision', repos_to_monitor: [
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

  it('reads and persists the ordinary issue queue policy across every branch entry without modifying other repositories', async () => {
    const stored = { priorityLabels: ['p1'], respectBlockedBy: true };
    mockGetRepoConfig.mockResolvedValue({ revision: 'read-revision', repos_to_monitor: [
      { id: 'repo-main', name: 'integry/propr', enabled: true, baseBranch: 'main', ordinaryIssueQueue: stored },
      { id: 'repo-release', name: 'INTEGRY/PROPR', enabled: true, baseBranch: 'release', ordinaryIssueQueue: stored },
      { id: 'repo-other', name: 'integry/other', enabled: true },
    ] });
    const { result } = renderHook(() => useRepositoryManagement());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.repos.map(repo => repo.ordinaryIssueQueue)).toEqual([stored, stored, undefined]);
    const changed = { priorityLabels: ['p3', 'p1'], respectBlockedBy: false };
    act(() => result.current.handleUpdateOrdinaryIssueQueue('repo-release', changed));
    await waitFor(() => expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(1));
    expect(mockUpdateRepoConfig.mock.calls[0][0].map(repo => repo.ordinaryIssueQueue)).toEqual([changed, changed, undefined]);
  });

  it('displays the whole repository-wide selection the worker may cancel, not just the first entry\u2019s', async () => {
    mockGetRepoConfig.mockResolvedValue({
      revision: 'read-revision', repos_to_monitor: [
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
      revision: 'read-revision', repos_to_monitor: [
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
      revision: 'read-revision', repos_to_monitor: [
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
      revision: 'read-revision', repos_to_monitor: [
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
      revision: 'read-revision', repos_to_monitor: [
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
      revision: 'read-revision', repos_to_monitor: [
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

  it('composes rapid edits in order and advances the revision only after the previous commit', async () => {
    const initial = [{ id: 'one', name: 'acme/one', enabled: true }, { id: 'two', name: 'acme/two', enabled: true }];
    mockGetRepoConfig.mockResolvedValueOnce({ revision: 'r0', repos_to_monitor: initial });
    let finish!: (value: Awaited<ReturnType<typeof updateRepoConfig>>) => void;
    mockUpdateRepoConfig
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce({ success: true, revision: 'r2', repos_to_monitor: initial });
    const { result } = renderHook(() => useRepositoryManagement());
    await waitFor(() => expect(result.current.loading).toBe(false));
    // Both events happen in one render, and must compose instead of each
    // overwriting the other's optimistic snapshot.
    act(() => {
      result.current.handleToggleRepo('one');
      result.current.handleToggleAutoCiFollowup('two');
    });
    await waitFor(() => expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(1));
    expect(mockUpdateRepoConfig.mock.calls[0][1]).toBe('r0');
    expect(result.current.saveStatus).toBe('saving');
    expect(result.current.repos[0].enabled).toBe(false);
    expect(result.current.repos[1].autoFollowupOnFailedCi).toBe(true);
    await act(async () => finish({ success: true, revision: 'r1', repos_to_monitor: initial }));
    await waitFor(() => expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(2));
    expect(mockUpdateRepoConfig.mock.calls[1][1]).toBe('r1');
    expect(mockUpdateRepoConfig.mock.calls[1][0]).toMatchObject([
      { id: 'one', enabled: false }, { id: 'two', autoFollowupOnFailedCi: true },
    ]);
    await waitFor(() => expect(result.current.saveStatus).toBe('saved'));
  });

  it('refreshes a stale list and discards queued edits without attaching the new token to old intent', async () => {
    const one = { id: 'one', name: 'acme/one', enabled: true };
    const external = { id: 'new', name: 'acme/new', enabled: true };
    mockGetRepoConfig
      .mockResolvedValueOnce({ revision: 'r0', repos_to_monitor: [one] })
      .mockResolvedValueOnce({ revision: 'external', repos_to_monitor: [one, external] });
    let fail!: (reason: unknown) => void;
    mockUpdateRepoConfig.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    const { result } = renderHook(() => useRepositoryManagement());
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => {
      result.current.handleToggleAutoCiFollowup('one');
      result.current.handleAddRepo('acme/queued', '', '', false);
    });
    await waitFor(() => expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(1));
    await act(async () => fail(new StaleRepositoryConfigError()));
    await waitFor(() => expect(result.current.saveStatus).toBe('error'));
    expect(result.current.repos.map(repo => repo.name)).toEqual(['acme/one', 'acme/new']);
    expect(result.current.error).toContain('repeat your change');
    expect(result.current.error).toContain('Queued edits were not applied');
    expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(1);
    act(() => result.current.handleToggleAutoCiFollowup('one'));
    await waitFor(() => expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(2));
    expect(mockUpdateRepoConfig.mock.calls[1][1]).toBe('external');
    expect(mockUpdateRepoConfig.mock.calls[1][0].map(repo => repo.name)).toEqual(['acme/one', 'acme/new']);
  });

  it('blocks missing load revisions and does not stage an unsavable edit', async () => {
    mockGetRepoConfig.mockResolvedValueOnce({ revision: null, repos_to_monitor: [] });
    const { result } = renderHook(() => useRepositoryManagement());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toContain('repository revision');
    act(() => expect(result.current.handleAddRepo('acme/unsafe', '', '', false)).toBe(false));
    expect(result.current.repos).toHaveLength(0);
    expect(mockUpdateRepoConfig).not.toHaveBeenCalled();
  });

  it('reloads after a committed response without a revision and drops pending old-list changes', async () => {
    const one = { id: 'one', name: 'acme/one', enabled: true };
    mockGetRepoConfig
      .mockResolvedValueOnce({ revision: 'r0', repos_to_monitor: [one] })
      .mockResolvedValueOnce({ revision: 'r1', repos_to_monitor: [{ ...one, autoFollowupOnFailedCi: true }] });
    let finish!: (value: Awaited<ReturnType<typeof updateRepoConfig>>) => void;
    mockUpdateRepoConfig.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const { result } = renderHook(() => useRepositoryManagement());
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => {
      result.current.handleToggleAutoCiFollowup('one');
      result.current.handleAddRepo('acme/queued', '', '', false);
    });
    await waitFor(() => expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(1));
    await act(async () => finish({ success: true, revision: null, repos_to_monitor: [one] }));
    await waitFor(() => expect(result.current.saveStatus).toBe('error'));
    expect(result.current.error).toContain('queued changes were not applied');
    expect(result.current.repos.map(repo => repo.name)).toEqual(['acme/one']);
    expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(1);
  });

  it('keeps stale recovery blocked when the authoritative read fails', async () => {
    const one = { id: 'one', name: 'acme/one', enabled: true };
    mockGetRepoConfig.mockResolvedValueOnce({ revision: 'r0', repos_to_monitor: [one] })
      .mockRejectedValueOnce(new Error('database unavailable'));
    mockUpdateRepoConfig.mockRejectedValueOnce(new StaleRepositoryConfigError());
    const { result } = renderHook(() => useRepositoryManagement());
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.handleToggleAutoCiFollowup('one'));
    await waitFor(() => expect(result.current.saveStatus).toBe('error'));
    expect(result.current.error).toContain('Automatic refresh failed');
    act(() => expect(result.current.handleAddRepo('acme/not-sent', '', '', false)).toBe(false));
    expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(1);
    expect(result.current.repos.map(repo => repo.name)).toEqual(['acme/one']);
  });

  it('does not send waiting old-list changes after unmount', async () => {
    const one = { id: 'one', name: 'acme/one', enabled: true };
    mockGetRepoConfig.mockResolvedValueOnce({ revision: 'r0', repos_to_monitor: [one] });
    let finish!: (value: Awaited<ReturnType<typeof updateRepoConfig>>) => void;
    mockUpdateRepoConfig.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const { result, unmount } = renderHook(() => useRepositoryManagement());
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => {
      result.current.handleToggleAutoCiFollowup('one');
      result.current.handleAddRepo('acme/queued', '', '', false);
    });
    await waitFor(() => expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(1));
    unmount();
    await act(async () => finish({ success: true, revision: 'r1', repos_to_monitor: [one] }));
    expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(1);
  });

  it('manual reloads wait for the in-flight write and fence every queued old-list edit', async () => {
    const one = { id: 'one', name: 'acme/one', enabled: true };
    const external = { id: 'two', name: 'acme/two', enabled: true };
    mockGetRepoConfig.mockResolvedValueOnce({ revision: 'r0', repos_to_monitor: [one] })
      .mockResolvedValueOnce({ revision: 'r2', repos_to_monitor: [one, external] });
    let finish!: (value: Awaited<ReturnType<typeof updateRepoConfig>>) => void;
    mockUpdateRepoConfig.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const { result } = renderHook(() => useRepositoryManagement());
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => {
      result.current.handleToggleAutoCiFollowup('one');
      result.current.handleAddRepo('acme/queued', '', '', false);
    });
    await waitFor(() => expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(1));
    let reloads!: Promise<void[]>;
    act(() => { reloads = Promise.all([result.current.loadRepos(), result.current.loadRepos()]); });
    expect(mockGetRepoConfig).toHaveBeenCalledTimes(1);
    await act(async () => {
      finish({ success: true, revision: 'r1', repos_to_monitor: [one] });
      await reloads;
    });
    expect(mockGetRepoConfig).toHaveBeenCalledTimes(2);
    expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(1);
    expect(result.current.repos.map(repo => repo.name)).toEqual(['acme/one', 'acme/two']);
    expect(result.current.error).toContain('repeat any unapplied changes');
  });

  it('a delayed write from another authenticated scope cannot authorize a queued write or replace the new page', async () => {
    const old = { id: 'old', name: 'acme/old', enabled: true };
    const current = { id: 'current', name: 'acme/current', enabled: true };
    setAuthenticatedApiReadIdentity('account-a');
    mockGetRepoConfig.mockResolvedValueOnce({ revision: 'old-r0', repos_to_monitor: [old] })
      .mockResolvedValueOnce({ revision: 'current-r0', repos_to_monitor: [current] });
    let finish!: (value: Awaited<ReturnType<typeof updateRepoConfig>>) => void;
    mockUpdateRepoConfig.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const { result, rerender } = renderHook(() => useRepositoryManagement());
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => {
      result.current.handleToggleAutoCiFollowup('old');
      result.current.handleAddRepo('acme/old-queued', '', '', false);
    });
    await waitFor(() => expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(1));
    act(() => {
      setAuthenticatedApiReadIdentity('account-b');
      authState.id = 'account-b';
      rerender();
    });
    await waitFor(() => expect(result.current.repos.map(repo => repo.name)).toEqual(['acme/current']));
    await act(async () => finish({ success: true, revision: 'old-r1', repos_to_monitor: [old] }));
    expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(1);
    act(() => result.current.handleToggleAutoCiFollowup('current'));
    await waitFor(() => expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(2));
    expect(mockUpdateRepoConfig.mock.calls[1][1]).toBe('current-r0');
    expect(mockUpdateRepoConfig.mock.calls[1][0].map(repo => repo.name)).toEqual(['acme/current']);
  });

  it('reloads authoritative repositories before surfacing a committed-write warning', async () => {
    mockGetRepoConfig
      .mockResolvedValueOnce({ revision: 'read-revision', repos_to_monitor: [{ id: 'repo-1', name: 'integry/propr', enabled: true, baseBranch: 'release/2026' }] })
      .mockResolvedValueOnce({ revision: 'read-revision', repos_to_monitor: [{ id: 'repo-current', name: 'integry/propr', enabled: true, alias: 'server-current', baseBranch: 'release/2026' }] });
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
      .mockResolvedValueOnce({ revision: 'read-revision', repos_to_monitor: [{ id: 'repo-1', name: 'integry/propr', enabled: true, baseBranch: 'release/2026' }] })
      .mockRejectedValueOnce(new Error('refresh unavailable'));
    mockUpdateRepoConfig.mockRejectedValueOnce(new CommittedConfigWriteError(500, { committed: true, error: 'Repositories were saved, but publication failed.' }));
    const { result } = renderHook(() => useRepositoryManagement());
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.handleToggleRepo(result.current.repos[0].id));
    await waitFor(() => expect(result.current.saveStatus).toBe('error'));
    expect(result.current.error).toContain('Reload this page before editing repositories again');
    act(() => result.current.handleToggleRepo(result.current.repos[0].id)); expect(mockUpdateRepoConfig).toHaveBeenCalledTimes(1);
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
