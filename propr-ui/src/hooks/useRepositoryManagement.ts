/* eslint-disable max-lines -- repository configuration state and auto-save stay together */
import { useState, useCallback, useRef, useEffect } from 'react';
import {
  getRepoConfig,
  getInstanceCatalog,
  updateRepoConfig,
  getAvailableGithubRepos,
  getRepositoriesIndexingStatus,
  stopRepositoryIndexing,
  RepositoryIndexingStatus,
  getUserRepoPreferences,
  updateUserRepoPreferences,
  UserRepoPreferences
} from '../api/proprApi';
import { triggerRepositoryIndexing, getRepoStatusKey } from '../api/repoIndexingApi';
import { useSocket } from '../contexts/useSocket';
import { IndexingUpdatePayload } from '@propr/shared';
import { buildUpdatedStatus } from '../utils/indexingStatusHelpers';
import { useCurrentUser, userHasPermission } from '../contexts/AuthContext';
import { isCommittedConfigWriteError } from '../api/apiClient';
import { StaleConfigRevisionError } from '../api/configApi';
import {
  buildRepositoriesForDisplay,
  defaultVisualPreview,
  getRepositoryConfigKey,
  parseAutoAssignDefaultAssignee,
  parseVisualPreview,
  parseWorkflowSelection,
  resolveRepositoryAutoAssign,
  toggleRepositoryAutoAssign,
  toggleRepositoryAutoAssignReview,
  resolveRepositoryPrTitleStatus,
  toggleRepositoryPrTitleStatus,
  updateRepositoryAutoAssignTarget,
  updateRepositoryCancelCiWorkflows,
  updateRepositoryNonBlockingChecks,
  resolveRepositoryNotificationsEnabled,
  toggleRepositoryCancelCiDuringFollowup,
  toggleRepositoryNotifications,
  updateRepositoryBranchOverride,
  updateRepositoryVisualPreview,
  type RepositoryBranchOverride,
  type ManagedRepo,
  type VisualPreviewSettings
} from './repositoryVisualPreview';

const generateId = (): string => crypto.randomUUID();
const TERMINAL_INDEXING_STATUSES = new Set<RepositoryIndexingStatus['indexing_status']>(['idle', 'completed', 'failed']);

function shouldIgnoreStaleProgressUpdate(
  payload: IndexingUpdatePayload,
  currentStatus: RepositoryIndexingStatus | undefined,
  hasPendingOptimisticUpdate: boolean,
  hasSeenTerminalSocketUpdate: boolean
): boolean {
  if (payload.phase !== 'files' && payload.phase !== 'directories') {
    return false;
  }
  if (hasPendingOptimisticUpdate) {
    return false;
  }

  return currentStatus ? hasSeenTerminalSocketUpdate && TERMINAL_INDEXING_STATUSES.has(currentStatus.indexing_status) : false;
}

export type Repo = ManagedRepo;

export interface UseRepositoryManagementResult {
  repos: Repo[];
  loading: boolean;
  error: string | null;
  availableRepos: string[];
  indexingStatuses: Record<string, RepositoryIndexingStatus>;
  saveStatus: 'idle' | 'saving' | 'saved' | 'error';
  showHiddenRepos: boolean;
  filteredRepos: Repo[];
  hiddenCount: number;
  loadRepos: () => Promise<void>;
  handleStopIndexing: (repoName: string, baseBranch?: string) => Promise<void>;
  handleReindexRepo: (repoName: string, baseBranch?: string) => Promise<void>;
  handleAddRepo: (newRepo: string, newAlias: string, newBaseBranch: string, autoFollowupOnFailedCi: boolean, newVisualPreview?: VisualPreviewSettings) => boolean;
  handleRemoveRepo: (repoId: string) => void;
  handleToggleRepo: (repoId: string) => void;
  handleToggleAutoCiFollowup: (repoId: string) => void;
  handleToggleCancelCiDuringFollowup: (repoId: string) => void;
  handleUpdateCancelCiWorkflows: (repoId: string, workflows: string[]) => void;
  handleUpdateNonBlockingChecks: (repoId: string, checks: string[]) => void;
  handleToggleNotifications: (repoId: string) => void;
  handleUpdateBranchOverride: (repoId: string, value: boolean | null, field?: RepositoryBranchOverride) => void;
  handleToggleAutoAssign: (repoId: string) => void;
  handleUpdateAutoAssignTarget: (repoId: string, login: string | null) => void;
  handleToggleAutoAssignReview: (repoId: string) => void;
  handleTogglePrTitleStatus: (repoId: string) => void;
  handleUpdateVisualPreview: (repoId: string, settings: VisualPreviewSettings) => void;
  handleToggleStar: (repoId: string) => Promise<void>;
  handleToggleHidden: (repoId: string) => Promise<void>;
  handleToggleShowHidden: () => void;
  handleRetry: () => void;
  setError: (error: string | null) => void;
}

export function useRepositoryManagement(): UseRepositoryManagementResult {
  const { isConnected, subscribeToIndexingUpdates, unsubscribeFromIndexingUpdates, onIndexingUpdate } = useSocket();
  // AppContent keeps the route tree behind its initial auth check, so this value
  // is resolved before the first repository fetch rather than changing from a
  // pending null into an administrator after the hook mounts.
  const currentUser = useCurrentUser();
  const canManageRepositories = userHasPermission(currentUser, 'instance.manage_settings');
  const [repos, setRepos] = useState<Repo[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [availableRepos, setAvailableRepos] = useState<string[]>([]);
  const [indexingStatuses, setIndexingStatuses] = useState<Record<string, RepositoryIndexingStatus>>({});
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [showHiddenRepos, setShowHiddenRepos] = useState<boolean>(false);
  const [_userRepoPrefs, setUserRepoPrefs] = useState<UserRepoPreferences>({});
  const saveTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const configurationReloadRequiredRef = useRef(false);
  const repoConfigRevisionRef = useRef<string | null>(null);
  // Saves are serialized so the next whole-list write uses the revision the previous save returned.
  const saveChainRef = useRef<Promise<boolean>>(Promise.resolve(true));
  // Bumped whenever the local list is replaced or found stale, so queued saves based on it are dropped.
  const saveEpochRef = useRef(0);
  const pendingOptimisticUpdatesRef = useRef<Set<string>>(new Set());
  const terminalSocketUpdatesRef = useRef<Set<string>>(new Set());
  const reposRequestIdRef = useRef(0);

  const loadRepos = useCallback(async () => {
    const requestId = ++reposRequestIdRef.current;
    try {
      setLoading(true);
      setError(null);
      const [repoData, prefs] = await Promise.all([
        canManageRepositories
          ? getRepoConfig() as Promise<{ repos_to_monitor?: unknown[]; revision?: unknown }>
          : getInstanceCatalog().then(catalog => ({ repos_to_monitor: catalog.repositories })),
        getUserRepoPreferences().catch(() => ({} as UserRepoPreferences))
      ]);
      if (requestId !== reposRequestIdRef.current) return;
      const rawRepos = repoData.repos_to_monitor || [];
      repoConfigRevisionRef.current = canManageRepositories && 'revision' in repoData && typeof repoData.revision === 'string'
        ? repoData.revision
        : null;
      setUserRepoPrefs(prefs);
      const seenKeys = new Set<string>();
      const parsedRepos: Repo[] = rawRepos
        .map((repo: unknown): Repo | null => {
          if (typeof repo === 'string') {
            const userPref = prefs[repo] || {};
            return { id: generateId(), name: repo, enabled: true, autoFollowupOnFailedCi: false, cancelCiDuringFollowup: false, cancelCiDuringFollowupWorkflows: [], nonBlockingChecks: [], notificationsEnabled: true, autoAssignPullRequests: false, autoAssignDefaultAssignee: null, autoAssignRequestReview: false, visualPreview: defaultVisualPreview(), starred: userPref.starred, hidden: userPref.hidden };
          } else if (repo && typeof repo === 'object') {
            const repoObj = repo as Record<string, unknown>;
            const name = (repoObj.name as string) || (repoObj.full_name as string);
            const enabled = typeof repoObj.enabled === 'boolean' ? repoObj.enabled : true;
            const autoFollowupOnFailedCi = repoObj.autoFollowupOnFailedCi === true;
            const cancelCiDuringFollowup = repoObj.cancelCiDuringFollowup === true;
            const cancelCiDuringFollowupWorkflows = parseWorkflowSelection(repoObj.cancelCiDuringFollowupWorkflows);
            const nonBlockingChecks = parseWorkflowSelection(repoObj.nonBlockingChecks);
            // An absent field means enabled: the product default and legacy behaviour.
            const notificationsEnabled = repoObj.notificationsEnabled !== false;
            // Absent means the repository inherits the instance default.
            const autoResolveMergeConflicts = typeof repoObj.autoResolveMergeConflicts === 'boolean' ? repoObj.autoResolveMergeConflicts : null;
            // Absent means off and the issue author, the product defaults.
            const autoAssignPullRequests = repoObj.autoAssignPullRequests === true;
            const autoAssignDefaultAssignee = parseAutoAssignDefaultAssignee(repoObj.autoAssignDefaultAssignee) ?? null;
            const autoAssignRequestReview = repoObj.autoAssignRequestReview === true;
            // Absent means on, the product default.
            const prTitleStatus = repoObj.prTitleStatus !== false;
            const visualPreview = parseVisualPreview(repoObj.visualPreview);
            const id = (repoObj.id as string) || generateId();
            const alias = repoObj.alias as string | undefined;
            const baseBranch = repoObj.baseBranch as string | undefined;
            const userPref = name ? (prefs[name] || {}) : {};
            if (name) {
              return { id, name, enabled, autoUpdateCleanBranches: typeof repoObj.autoUpdateCleanBranches === 'boolean' ? repoObj.autoUpdateCleanBranches : null, autoFollowupOnFailedCi, cancelCiDuringFollowup, cancelCiDuringFollowupWorkflows, nonBlockingChecks, notificationsEnabled, autoResolveMergeConflicts, autoAssignPullRequests, autoAssignDefaultAssignee, autoAssignRequestReview, prTitleStatus, visualPreview, alias, baseBranch, starred: userPref.starred, hidden: userPref.hidden };
            }
          }
          return null;
        })
        .filter((repo): repo is Repo => {
          if (repo === null) return false;
          // Use composite key: name + baseBranch to preserve legitimate
          // entries that share a name but differ by branch.
          const key = repo.baseBranch ? `${repo.name}:${repo.baseBranch}` : repo.name;
          if (seenKeys.has(key)) return false;
          seenKeys.add(key);
          return true;
        });
      saveEpochRef.current += 1;
      setRepos(parsedRepos);
      configurationReloadRequiredRef.current = false;
    } catch (err) {
      if (requestId !== reposRequestIdRef.current) return;
      setError((err as Error).message || 'Failed to load repositories');
      throw err;
    } finally {
      if (requestId === reposRequestIdRef.current) setLoading(false);
    }
  }, [canManageRepositories]);

  const handleIndexingUpdate = useCallback((payload: IndexingUpdatePayload) => {
    const key = getRepoStatusKey(payload.repository, payload.branch);
    setIndexingStatuses(prev => {
      const hasPendingOptimisticUpdate = pendingOptimisticUpdatesRef.current.has(key);
      const hasSeenTerminalSocketUpdate = terminalSocketUpdatesRef.current.has(key);
      if (shouldIgnoreStaleProgressUpdate(payload, prev[key], hasPendingOptimisticUpdate, hasSeenTerminalSocketUpdate)) {
        return prev;
      }

      if (payload.phase === 'completed' || payload.phase === 'failed' || payload.phase === 'idle') {
        terminalSocketUpdatesRef.current.add(key);
      } else {
        terminalSocketUpdatesRef.current.delete(key);
      }

      if (payload.phase === 'indexing' || payload.phase === 'files' || payload.phase === 'directories' || payload.phase === 'completed' || payload.phase === 'failed' || payload.phase === 'idle') {
        pendingOptimisticUpdatesRef.current.delete(key);
      }

      return { ...prev, [key]: buildUpdatedStatus(payload, prev[key]) };
    });
  }, []);

  const loadAvailableRepos = useCallback(async () => {
    if (!canManageRepositories) {
      setAvailableRepos([]);
      return;
    }
    try {
      const data = await getAvailableGithubRepos();
      setAvailableRepos((data as { repos?: string[] }).repos || []);
    } catch (err) {
      console.error('Failed to load available GitHub repos:', err);
    }
  }, [canManageRepositories]);

  const loadIndexingStatuses = useCallback(async () => {
    try {
      const data = await getRepositoriesIndexingStatus();
      const statusMap: Record<string, RepositoryIndexingStatus> = {};
      for (const repo of data.repositories) {
        const key = getRepoStatusKey(repo.full_name, repo.branch);
        statusMap[key] = repo;
        if (repo.indexing_status === 'indexing') {
          pendingOptimisticUpdatesRef.current.delete(key);
        }
      }
      setIndexingStatuses(prev => {
        const result = { ...statusMap };
        for (const key of pendingOptimisticUpdatesRef.current) {
          const serverStatus = statusMap[key];
          const optimisticStatus = prev[key];
          if (optimisticStatus?.indexing_status === 'indexing' && (!serverStatus || serverStatus.indexing_status !== 'indexing')) {
            result[key] = optimisticStatus;
          }
        }
        return result;
      });
    } catch (err) {
      console.error('Failed to load indexing statuses:', err);
    }
  }, []);

  useEffect(() => {
    void loadRepos().catch(() => undefined);
    void loadAvailableRepos();
    void loadIndexingStatuses();
  }, [loadRepos, loadAvailableRepos, loadIndexingStatuses]);

  useEffect(() => () => { reposRequestIdRef.current += 1; }, []);

  useEffect(() => {
    if (!isConnected) return;
    subscribeToIndexingUpdates();
    return () => { unsubscribeFromIndexingUpdates(); };
  }, [isConnected, subscribeToIndexingUpdates, unsubscribeFromIndexingUpdates]);

  useEffect(() => {
    const unsubscribe = onIndexingUpdate(handleIndexingUpdate);
    return () => { unsubscribe(); };
  }, [onIndexingUpdate, handleIndexingUpdate]);

  const performAutoSave = useCallback((reposToSave: Repo[]): Promise<boolean> => {
    const epoch = saveEpochRef.current;
    const save = saveChainRef.current.then(async (): Promise<boolean> => {
      // A reload or stale conflict replaced the list this change was built from.
      if (epoch !== saveEpochRef.current) return false;
      if (!canManageRepositories) {
        setError('Administrator access is required to change repository configuration');
        return false;
      }
      if (configurationReloadRequiredRef.current) {
        setSaveStatus('error');
        setError('Reload the current repository configuration before saving again.');
        return false;
      }
      if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);
      setSaveStatus('saving');
      setError(null);
      try {
        const enabledRepos = reposToSave.filter(r => r.enabled);
        if (enabledRepos.length === 0 && reposToSave.length > 0) {
          if (!window.confirm('No repositories are enabled. This will effectively disable ProPR monitoring. Continue?')) {
            setSaveStatus('idle');
            return false;
          }
        }
        const expectedRevision = repoConfigRevisionRef.current;
        const saved = await updateRepoConfig(reposToSave, expectedRevision ? { expectedRevision } : undefined);
        if (saved.revision) {
          repoConfigRevisionRef.current = saved.revision;
        } else if (expectedRevision) {
          // A save that did not report its revision cannot guard the next one; re-read both.
          await loadRepos();
        }
        setSaveStatus('saved');
        saveTimeoutRef.current = setTimeout(() => setSaveStatus('idle'), 3000);
        return true;
      } catch (err) {
        if (err instanceof StaleConfigRevisionError) {
          saveEpochRef.current += 1;
          setSaveStatus('error');
          try {
            await loadRepos();
            setError('The repository list changed since this page loaded it. The latest list has been loaded; review it and repeat your change.');
          } catch (refreshError) {
            configurationReloadRequiredRef.current = true;
            const refreshMessage = refreshError instanceof Error ? refreshError.message : String(refreshError);
            setError(`The repository list changed since this page loaded it, and refreshing it failed (${refreshMessage}). Reload this page and repeat your change.`);
          }
          return false;
        }
        let reportedError = err instanceof Error ? err : new Error(String(err));
        if (isCommittedConfigWriteError(err)) {
          // The write is durable even though publication/lock finalization failed.
          // Keep the save pending while replacing optimistic state from the server.
          try {
            await loadRepos();
          } catch (refreshError) {
            configurationReloadRequiredRef.current = true;
            const refreshMessage = refreshError instanceof Error ? refreshError.message : String(refreshError);
            reportedError = new Error(`${err.message} Automatic refresh failed (${refreshMessage}). Reload this page before editing repositories again.`);
          }
        }
        setSaveStatus('error');
        setError(reportedError.message || 'Failed to save repository configuration');
        return false;
      }
    });
    saveChainRef.current = save;
    return save;
  }, [canManageRepositories, loadRepos]);

  const handleStopIndexing = async (repoName: string, baseBranch?: string) => {
    if (!canManageRepositories) return;
    try {
      const displayName = baseBranch ? `${repoName} (${baseBranch})` : repoName;
      if (!confirm(`Are you sure you want to stop indexing for ${displayName}? Semantic search and smart file selection for this repository will be unavailable until you re-index.`)) return;
      await stopRepositoryIndexing(repoName, baseBranch);
    } catch (err) {
      alert('Failed to stop indexing: ' + (err as Error).message);
    }
  };

  const handleReindexRepo = async (repoName: string, baseBranch?: string) => {
    if (!canManageRepositories) return;
    const statusKey = getRepoStatusKey(repoName, baseBranch);
    pendingOptimisticUpdatesRef.current.add(statusKey);
    setIndexingStatuses(prev => ({
      ...prev,
      [statusKey]: {
        ...prev[statusKey],
        full_name: repoName,
        branch: baseBranch || 'HEAD',
        indexing_status: 'indexing',
        progress: prev[statusKey]?.progress || { totalFiles: 0, processedFiles: 0, percentComplete: 0, inputTokens: 0, outputTokens: 0, phase: 'files' as const, totalDirectories: 0, processedDirectories: 0 }
      }
    }));
    try {
      await triggerRepositoryIndexing(repoName, baseBranch);
    } catch (err) {
      pendingOptimisticUpdatesRef.current.delete(statusKey);
      loadIndexingStatuses();
      alert('Failed to trigger reindex: ' + (err as Error).message);
    }
  };

  const handleAddRepo = (newRepo: string, newAlias: string, newBaseBranch: string, autoFollowupOnFailedCi: boolean, newVisualPreview = defaultVisualPreview()): boolean => {
    if (!canManageRepositories || !newRepo) return false;
    const isDuplicate = repos.some(r => r.name === newRepo && (r.baseBranch || '') === (newBaseBranch || ''));
    if (isDuplicate) {
      const branchInfo = newBaseBranch ? ` with branch "${newBaseBranch}"` : ' with default branch';
      alert(`Repository "${newRepo}"${branchInfo} has already been added to the list.`);
      return false;
    }
    const repositoryKey = getRepositoryConfigKey(newRepo);
    const existingVisualPreview = buildRepositoriesForDisplay(repos)
      .find(repo => getRepositoryConfigKey(repo.name) === repositoryKey)?.visualPreview || defaultVisualPreview();
    // Visual preview settings are shared by every branch of a repository, so blank instructions keep the existing ones.
    const visualPreview = newVisualPreview.enabled
      ? parseVisualPreview({
        ...existingVisualPreview,
        enabled: true,
        types: newVisualPreview.types,
        instructions: newVisualPreview.instructions?.trim() || existingVisualPreview.instructions
      })
      : existingVisualPreview;
    const autoAssign = resolveRepositoryAutoAssign(repos, repositoryKey);
    const newEntry: Repo = {
      id: generateId(),
      name: newRepo,
      enabled: true,
      autoFollowupOnFailedCi,
      // Not in the Add Repository modal: new branches inherit the repository value.
      cancelCiDuringFollowup: repos.some(repo =>
        getRepositoryConfigKey(repo.name) === repositoryKey && repo.cancelCiDuringFollowup
      ),
      cancelCiDuringFollowupWorkflows: repos.find(repo =>
        getRepositoryConfigKey(repo.name) === repositoryKey && repo.cancelCiDuringFollowupWorkflows.length > 0
      )?.cancelCiDuringFollowupWorkflows ?? [],
      nonBlockingChecks: repos.find(repo =>
        getRepositoryConfigKey(repo.name) === repositoryKey && repo.nonBlockingChecks.length > 0
      )?.nonBlockingChecks ?? [],
      // Not in the Add Repository modal: new repositories default on; new branches inherit.
      notificationsEnabled: resolveRepositoryNotificationsEnabled(repos, repositoryKey),
      // Not in the Add Repository modal: new repositories default off; new branches inherit.
      autoAssignPullRequests: autoAssign.enabled,
      autoAssignDefaultAssignee: autoAssign.defaultAssignee,
      autoAssignRequestReview: autoAssign.requestReview,
      prTitleStatus: resolveRepositoryPrTitleStatus(repos, repositoryKey),
      visualPreview,
      alias: newAlias.trim() || undefined,
      baseBranch: newBaseBranch.trim() || undefined
    };
    const newRepos = [
      ...repos.map(repo => getRepositoryConfigKey(repo.name) === repositoryKey
        ? {
          ...repo,
          autoFollowupOnFailedCi: repo.autoFollowupOnFailedCi || autoFollowupOnFailedCi,
          ...(newVisualPreview.enabled ? { visualPreview } : {})
        }
        : repo),
      newEntry
    ];
    setRepos(newRepos);
    performAutoSave(newRepos);
    return true;
  };

  const handleRemoveRepo = (repoId: string) => {
    if (!canManageRepositories) return;
    const newRepos = repos.filter(r => r.id !== repoId);
    setRepos(newRepos);
    performAutoSave(newRepos);
  };

  const handleToggleRepo = (repoId: string) => {
    if (!canManageRepositories) return;
    const newRepos = repos.map(repo => repo.id === repoId ? { ...repo, enabled: !repo.enabled } : repo);
    setRepos(newRepos);
    performAutoSave(newRepos);
  };

  const handleToggleAutoCiFollowup = (repoId: string) => {
    if (!canManageRepositories) return;
    const targetRepo = repos.find(repo => repo.id === repoId);
    if (!targetRepo) return;
    const repositoryKey = getRepositoryConfigKey(targetRepo.name);
    const autoFollowupOnFailedCi = !repos.some(repo =>
      getRepositoryConfigKey(repo.name) === repositoryKey && repo.autoFollowupOnFailedCi
    );
    const newRepos = repos.map(repo => getRepositoryConfigKey(repo.name) === repositoryKey
      ? { ...repo, autoFollowupOnFailedCi }
      : repo);
    setRepos(newRepos);
    performAutoSave(newRepos);
  };

  const handleToggleCancelCiDuringFollowup = (repoId: string) => {
    if (!canManageRepositories) return;
    const newRepos = toggleRepositoryCancelCiDuringFollowup(repos, repoId);
    if (newRepos === repos) return;
    setRepos(newRepos);
    performAutoSave(newRepos);
  };

  const handleUpdateCancelCiWorkflows = (repoId: string, workflows: string[]) => {
    if (!canManageRepositories) return;
    const newRepos = updateRepositoryCancelCiWorkflows(repos, repoId, workflows);
    if (newRepos === repos) return;
    setRepos(newRepos);
    performAutoSave(newRepos);
  };

  const handleUpdateNonBlockingChecks = (repoId: string, checks: string[]) => {
    if (!canManageRepositories) return;
    const newRepos = updateRepositoryNonBlockingChecks(repos, repoId, checks);
    if (newRepos === repos) return;
    setRepos(newRepos);
    performAutoSave(newRepos);
  };

  const handleToggleNotifications = (repoId: string) => {
    if (!canManageRepositories) return;
    const newRepos = toggleRepositoryNotifications(repos, repoId);
    if (newRepos === repos) return;
    setRepos(newRepos);
    performAutoSave(newRepos);
  };

  const handleUpdateBranchOverride = (repoId: string, value: boolean | null, field?: RepositoryBranchOverride) => {
    if (!canManageRepositories) return;
    const newRepos = updateRepositoryBranchOverride(repos, repoId, value, field);
    if (newRepos === repos) return;
    setRepos(newRepos);
    performAutoSave(newRepos);
  };

  const handleToggleAutoAssign = (repoId: string) => {
    if (!canManageRepositories) return;
    const newRepos = toggleRepositoryAutoAssign(repos, repoId);
    if (newRepos === repos) return;
    setRepos(newRepos);
    performAutoSave(newRepos);
  };

  const handleUpdateAutoAssignTarget = (repoId: string, login: string | null) => {
    if (!canManageRepositories) return;
    const newRepos = updateRepositoryAutoAssignTarget(repos, repoId, login);
    if (newRepos === repos) return;
    setRepos(newRepos);
    performAutoSave(newRepos);
  };

  const handleToggleAutoAssignReview = (repoId: string) => {
    if (!canManageRepositories) return;
    const newRepos = toggleRepositoryAutoAssignReview(repos, repoId);
    if (newRepos === repos) return;
    setRepos(newRepos);
    performAutoSave(newRepos);
  };

  const handleTogglePrTitleStatus = (repoId: string) => {
    if (!canManageRepositories) return;
    const newRepos = toggleRepositoryPrTitleStatus(repos, repoId);
    if (newRepos === repos) return;
    setRepos(newRepos);
    performAutoSave(newRepos);
  };

  const handleUpdateVisualPreview = (repoId: string, settings: VisualPreviewSettings) => {
    if (!canManageRepositories) return;
    const newRepos = updateRepositoryVisualPreview(repos, repoId, settings);
    if (newRepos === repos) return;
    setRepos(newRepos);
    performAutoSave(newRepos);
  };

  const handleToggleStar = async (repoId: string) => {
    const repo = repos.find(r => r.id === repoId);
    if (!repo) return;
    const newStarred = !repo.starred;
    setRepos(prevRepos => prevRepos.map(r => r.id === repoId ? { ...r, starred: newStarred } : r));
    setUserRepoPrefs(prev => ({ ...prev, [repo.name]: { ...prev[repo.name], starred: newStarred } }));
    try {
      await updateUserRepoPreferences({ [repo.name]: { starred: newStarred } });
    } catch (err) {
      setRepos(prevRepos => prevRepos.map(r => r.id === repoId ? { ...r, starred: !newStarred } : r));
      setUserRepoPrefs(prev => ({ ...prev, [repo.name]: { ...prev[repo.name], starred: !newStarred } }));
      console.error('Failed to save starred preference:', err);
    }
  };

  const handleToggleHidden = async (repoId: string) => {
    const repo = repos.find(r => r.id === repoId);
    if (!repo) return;
    const newHidden = !repo.hidden;
    setRepos(prevRepos => prevRepos.map(r => r.id === repoId ? { ...r, hidden: newHidden } : r));
    setUserRepoPrefs(prev => ({ ...prev, [repo.name]: { ...prev[repo.name], hidden: newHidden } }));
    try {
      await updateUserRepoPreferences({ [repo.name]: { hidden: newHidden } });
    } catch (err) {
      setRepos(prevRepos => prevRepos.map(r => r.id === repoId ? { ...r, hidden: !newHidden } : r));
      setUserRepoPrefs(prev => ({ ...prev, [repo.name]: { ...prev[repo.name], hidden: !newHidden } }));
      console.error('Failed to save hidden preference:', err);
    }
  };

  const handleToggleShowHidden = () => setShowHiddenRepos(prev => !prev);
  const handleRetry = () => { setError(null); void loadRepos().catch(() => undefined); };

  const hiddenCount = repos.filter(r => r.hidden).length;
  const reposForDisplay = buildRepositoriesForDisplay(repos);
  const filteredRepos = showHiddenRepos ? reposForDisplay : reposForDisplay.filter(r => !r.hidden);

  return {
    repos, loading, error, availableRepos, indexingStatuses, saveStatus, showHiddenRepos,
    filteredRepos, hiddenCount, loadRepos, handleStopIndexing, handleReindexRepo, handleAddRepo,
    handleRemoveRepo, handleToggleRepo, handleToggleAutoCiFollowup, handleToggleCancelCiDuringFollowup, handleUpdateCancelCiWorkflows, handleUpdateNonBlockingChecks, handleToggleNotifications, handleUpdateBranchOverride, handleToggleAutoAssign, handleUpdateAutoAssignTarget, handleToggleAutoAssignReview, handleTogglePrTitleStatus, handleUpdateVisualPreview, handleToggleStar, handleToggleHidden, handleToggleShowHidden,
    handleRetry, setError
  };
}
