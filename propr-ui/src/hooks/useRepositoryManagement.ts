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
import { IndexingUpdatePayload, trimGitBranchInput } from '@propr/shared';
import { buildUpdatedStatus } from '../utils/indexingStatusHelpers';
import { useCurrentUser, userHasPermission } from '../contexts/AuthContext';
import { getAuthenticatedApiReadScopeGeneration, isCommittedConfigWriteError } from '../api/apiClient';
import { StaleRepositoryConfigError, type GithubReposResponse } from '../api/configApi';
import {
  buildRepositoriesForDisplay,
  defaultVisualPreview,
  getRepositoryConfigKey,
  parseAutoAssignDefaultAssignee,
  parseVisualPreview,
  parseWorkflowSelection,
  resolveRepositoryAutoAssign,
  toggleRepositoryAutoAssign,
  updateRepositoryAutoAssignTiming,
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
  suggestionScope?: GithubReposResponse['suggestionScope'] | 'unavailable';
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
  handleUpdateAutoAssignLabel: (id: string, label: string) => void;
  handleUpdateAutoAssignTarget: (repoId: string, login: string | null) => void;
  handleUpdateAutoAssignTiming: (repoId: string, afterUltrafix: boolean) => void;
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
  const accountId = currentUser?.id;
  const [repos, setRepos] = useState<Repo[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [suggestions, setSuggestions] = useState<(GithubReposResponse & { accountId: typeof accountId; scope: number }) | null>(null);
  const scope = getAuthenticatedApiReadScopeGeneration();
  const currentSuggestions = canManageRepositories && suggestions?.accountId === accountId && suggestions?.scope === scope
    ? suggestions : null;
  const [suggestionsFailed, setSuggestionsFailed] = useState(false);
  const [indexingStatuses, setIndexingStatuses] = useState<Record<string, RepositoryIndexingStatus>>({});
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [showHiddenRepos, setShowHiddenRepos] = useState<boolean>(false);
  const [_userRepoPrefs, setUserRepoPrefs] = useState<UserRepoPreferences>({});
  const saveTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const configurationReloadRequiredRef = useRef(true);
  const revisionRef = useRef<string | null>(null);
  const loadedApiScopeRef = useRef<number | null>(null);
  const reposRef = useRef<Repo[]>([]);
  // Each queued whole-list snapshot incorporates the preceding optimistic
  // edits. Only a successful guarded save may advance its revision. An
  // authoritative refresh invalidates all snapshots from that old list.
  const saveTailRef = useRef<Promise<void>>(Promise.resolve());
  const saveTailScopeRef = useRef<number | null>(null);
  const saveSequenceRef = useRef(0);
  const pendingSavesRef = useRef(new Map<number, number>());
  const pendingOptimisticUpdatesRef = useRef<Set<string>>(new Set());
  const terminalSocketUpdatesRef = useRef<Set<string>>(new Set());
  const reposRequestIdRef = useRef(0);

  const replaceRepos = useCallback((next: Repo[]) => {
    reposRef.current = next;
    setRepos(next);
  }, []);

  const isCurrentSnapshot = useCallback((requestId: number, scope: number) =>
    requestId === reposRequestIdRef.current && scope === getAuthenticatedApiReadScopeGeneration(), []);

  const invalidateSnapshot = useCallback(() => {
    revisionRef.current = null;
    loadedApiScopeRef.current = null;
    configurationReloadRequiredRef.current = true;
    if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);
    return ++reposRequestIdRef.current;
  }, []);

  const readRepos = useCallback(async (requestId: number, scope: number): Promise<boolean> => {
    if (!isCurrentSnapshot(requestId, scope)) return false;
    try {
      setLoading(true);
      setError(null);
      const [repoData, prefs] = await Promise.all([
        canManageRepositories
          ? getRepoConfig()
          : getInstanceCatalog().then(catalog => ({ repos_to_monitor: catalog.repositories })),
        getUserRepoPreferences().catch(() => ({} as UserRepoPreferences))
      ]);
      if (!isCurrentSnapshot(requestId, scope)) return false;
      if (canManageRepositories && !Array.isArray(repoData.repos_to_monitor)) {
        throw new Error('The server did not return a valid repository list.');
      }
      const rawRepos = repoData.repos_to_monitor || [];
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
              return { id, name, enabled, autoUpdateCleanBranches: typeof repoObj.autoUpdateCleanBranches === 'boolean' ? repoObj.autoUpdateCleanBranches : null, autoFollowupOnFailedCi, cancelCiDuringFollowup, cancelCiDuringFollowupWorkflows, nonBlockingChecks, notificationsEnabled, autoResolveMergeConflicts, autoAssignPullRequests, autoAssignDefaultAssignee, autoAssignLabel: typeof repoObj.autoAssignLabel === 'string' ? repoObj.autoAssignLabel : '', autoAssignAfterUltrafix: repoObj.autoAssignAfterUltrafix === true, autoAssignRequestReview, prTitleStatus, visualPreview, alias, baseBranch, starred: userPref.starred, hidden: userPref.hidden };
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
      replaceRepos(parsedRepos);
      const revision = 'revision' in repoData && typeof repoData.revision === 'string' ? repoData.revision.trim() : '';
      revisionRef.current = revision || null;
      loadedApiScopeRef.current = scope;
      if (canManageRepositories && !revisionRef.current) {
        setSaveStatus('error');
        throw new Error('Cannot save without a repository revision. Reload this page and repeat the change.');
      }
      configurationReloadRequiredRef.current = false;
      return true;
    } catch (err) {
      if (!isCurrentSnapshot(requestId, scope)) return false;
      setError((err as Error).message || 'Failed to load repositories');
      if (canManageRepositories) setSaveStatus('error');
      throw err;
    } finally {
      if (isCurrentSnapshot(requestId, scope)) setLoading(false);
    }
  }, [canManageRepositories, isCurrentSnapshot, replaceRepos]);

  const loadRepos = useCallback(async () => {
    const scope = getAuthenticatedApiReadScopeGeneration();
    // Snapshot invalidation clears the loaded revision, not the queue's
    // account ownership: multiple same-account reloads must all await it.
    const pending = saveTailScopeRef.current === scope ? saveTailRef.current : Promise.resolve();
    const interruptedSave = [...pendingSavesRef.current.values()].includes(scope);
    if (saveTailScopeRef.current !== scope) {
      // An abandoned account's request must not hold up the new account.
      saveTailRef.current = Promise.resolve();
      saveTailScopeRef.current = scope;
    }
    const requestId = invalidateSnapshot();
    // A same-account reload must not read before an already-started write
    // completes. Queued old-list saves are fenced before waiting.
    setLoading(true);
    await pending;
    if (await readRepos(requestId, scope) && isCurrentSnapshot(requestId, scope)) {
      setSaveStatus(interruptedSave ? 'error' : 'idle');
      if (interruptedSave) setError('The repository list was reloaded while saving. Review it and repeat any unapplied changes.');
    }
  }, [invalidateSnapshot, isCurrentSnapshot, readRepos]);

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

  useEffect(() => {
    let current = true;
    setSuggestions(null);
    setSuggestionsFailed(false);
    if (canManageRepositories) {
      void getAvailableGithubRepos('installation').then(data => {
        if (current && scope === getAuthenticatedApiReadScopeGeneration()) setSuggestions({ ...data, accountId, scope });
      }).catch(() => {
        if (current && scope === getAuthenticatedApiReadScopeGeneration()) setSuggestionsFailed(true);
      });
    }
    return () => { current = false; };
  }, [accountId, canManageRepositories, scope]);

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
    void loadIndexingStatuses();
  }, [accountId, loadRepos, loadIndexingStatuses]);

  useEffect(() => () => { invalidateSnapshot(); }, [invalidateSnapshot]);

  useEffect(() => {
    if (!isConnected) return;
    subscribeToIndexingUpdates();
    return () => { unsubscribeFromIndexingUpdates(); };
  }, [isConnected, subscribeToIndexingUpdates, unsubscribeFromIndexingUpdates]);

  useEffect(() => {
    const unsubscribe = onIndexingUpdate(handleIndexingUpdate);
    return () => { unsubscribe(); };
  }, [onIndexingUpdate, handleIndexingUpdate]);

  const refreshAfterSave = useCallback(async (message: string | null, scope: number) => {
    const requestId = invalidateSnapshot();
    try {
      if (!await readRepos(requestId, scope)) return;
      if (!isCurrentSnapshot(requestId, scope)) return;
      setSaveStatus(message ? 'error' : 'saved');
      setError(message);
      if (!message) saveTimeoutRef.current = setTimeout(() => setSaveStatus('idle'), 3000);
    } catch (error) {
      if (!isCurrentSnapshot(requestId, scope)) return;
      const details = error instanceof Error ? error.message : String(error);
      setSaveStatus('error');
      setError(`${message || 'The repository save completed.'} Automatic refresh failed (${details}). Reload this page before editing repositories again.`);
    }
  }, [invalidateSnapshot, isCurrentSnapshot, readRepos]);

  const performAutoSave = useCallback((reposToSave: Repo[]): boolean => {
    if (!canManageRepositories) {
      setError('Administrator access is required to change repository configuration');
      return false;
    }
    const scope = getAuthenticatedApiReadScopeGeneration();
    if (configurationReloadRequiredRef.current || !revisionRef.current || loadedApiScopeRef.current !== scope) {
      setSaveStatus('error');
      setError('Reload the current repository configuration before saving again.');
      return false;
    }
    if (!reposToSave.some(repo => repo.enabled) && reposToSave.length > 0
      && !window.confirm('No repositories are enabled. This will effectively disable ProPR monitoring. Continue?')) return false;

    const requestId = reposRequestIdRef.current;
    const sequence = ++saveSequenceRef.current;
    pendingSavesRef.current.set(sequence, scope);
    replaceRepos(reposToSave);
    if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);
    setSaveStatus('saving');
    setError(null);

    saveTailRef.current = saveTailRef.current.then(async () => {
      if (!isCurrentSnapshot(requestId, scope) || !revisionRef.current) return;
      try {
        const saved = await updateRepoConfig(reposToSave, revisionRef.current);
        if (!isCurrentSnapshot(requestId, scope)) return;
        if (!saved.revision) {
          // A legacy/intermediary response may omit the new token even
          // though the write committed. Never send another blind snapshot.
          const queued = sequence !== saveSequenceRef.current;
          await refreshAfterSave(queued ? 'Repositories were saved, but queued changes were not applied. Review the current list and repeat your changes.' : null, scope);
          return;
        }
        revisionRef.current = saved.revision;
        if (sequence === saveSequenceRef.current) {
          setSaveStatus('saved');
          saveTimeoutRef.current = setTimeout(() => setSaveStatus('idle'), 3000);
        }
      } catch (error) {
        if (!isCurrentSnapshot(requestId, scope)) return;
        // A failed full-list save invalidates later optimistic snapshots
        // too. Refresh before accepting any new edit, without retrying old
        // intent or attaching a fresh revision to a stale list.
        let message = error instanceof Error ? error.message : 'Failed to save repository configuration';
        if (error instanceof StaleRepositoryConfigError) {
          message = sequence === saveSequenceRef.current
            ? 'Repository configuration changed. Review the current list and repeat your change.'
            : 'Repository configuration changed. Queued edits were not applied. Review the current list and repeat your changes.';
        } else if (isCommittedConfigWriteError(error)) {
          if (sequence !== saveSequenceRef.current) message += ' Queued edits were not applied.';
          message += ' Review the current list before repeating any unapplied changes.';
        } else if (sequence !== saveSequenceRef.current) {
          message += ' Queued changes were not applied. Review the current list and repeat your changes.';
        }
        await refreshAfterSave(message, scope);
      }
    }).finally(() => { pendingSavesRef.current.delete(sequence); });
    return true;
  }, [canManageRepositories, isCurrentSnapshot, refreshAfterSave, replaceRepos]);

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
    const currentRepos = reposRef.current;
    if (!canManageRepositories || !newRepo) return false;
    const baseBranch = trimGitBranchInput(newBaseBranch);
    const isDuplicate = currentRepos.some(r => r.name === newRepo && (r.baseBranch || '') === baseBranch);
    if (isDuplicate) {
      const branchInfo = newBaseBranch ? ` with branch "${newBaseBranch}"` : ' with default branch';
      alert(`Repository "${newRepo}"${branchInfo} has already been added to the list.`);
      return false;
    }
    const repositoryKey = getRepositoryConfigKey(newRepo);
    const existingVisualPreview = buildRepositoriesForDisplay(currentRepos)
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
    const autoAssign = resolveRepositoryAutoAssign(currentRepos, repositoryKey);
    const newEntry: Repo = {
      id: generateId(),
      name: newRepo,
      enabled: true,
      autoFollowupOnFailedCi,
      // Not in the Add Repository modal: new branches inherit the repository value.
      cancelCiDuringFollowup: currentRepos.some(repo =>
        getRepositoryConfigKey(repo.name) === repositoryKey && repo.cancelCiDuringFollowup
      ),
      cancelCiDuringFollowupWorkflows: currentRepos.find(repo =>
        getRepositoryConfigKey(repo.name) === repositoryKey && repo.cancelCiDuringFollowupWorkflows.length > 0
      )?.cancelCiDuringFollowupWorkflows ?? [],
      nonBlockingChecks: currentRepos.find(repo =>
        getRepositoryConfigKey(repo.name) === repositoryKey && repo.nonBlockingChecks.length > 0
      )?.nonBlockingChecks ?? [],
      // Not in the Add Repository modal: new repositories default on; new branches inherit.
      notificationsEnabled: resolveRepositoryNotificationsEnabled(currentRepos, repositoryKey),
      // Not in the Add Repository modal: new repositories default off; new branches inherit.
      autoAssignPullRequests: autoAssign.enabled,
      autoAssignDefaultAssignee: autoAssign.defaultAssignee,
      autoAssignLabel: autoAssign.label,
      autoAssignAfterUltrafix: autoAssign.afterUltrafix,
      autoAssignRequestReview: autoAssign.requestReview,
      prTitleStatus: resolveRepositoryPrTitleStatus(currentRepos, repositoryKey),
      visualPreview,
      alias: newAlias.trim() || undefined,
      baseBranch: baseBranch || undefined
    };
    const newRepos = [
      ...currentRepos.map(repo => getRepositoryConfigKey(repo.name) === repositoryKey
        ? {
          ...repo,
          autoFollowupOnFailedCi: repo.autoFollowupOnFailedCi || autoFollowupOnFailedCi,
          ...(newVisualPreview.enabled ? { visualPreview } : {})
        }
        : repo),
      newEntry
    ];
    return performAutoSave(newRepos);
  };

  const handleRemoveRepo = (repoId: string) => {
    const currentRepos = reposRef.current;
    if (!canManageRepositories) return;
    const newRepos = currentRepos.filter(r => r.id !== repoId);
    performAutoSave(newRepos);
  };

  const handleToggleRepo = (repoId: string) => {
    const currentRepos = reposRef.current;
    if (!canManageRepositories) return;
    const newRepos = currentRepos.map(repo => repo.id === repoId ? { ...repo, enabled: !repo.enabled } : repo);
    performAutoSave(newRepos);
  };

  const handleToggleAutoCiFollowup = (repoId: string) => {
    const currentRepos = reposRef.current;
    if (!canManageRepositories) return;
    const targetRepo = currentRepos.find(repo => repo.id === repoId);
    if (!targetRepo) return;
    const repositoryKey = getRepositoryConfigKey(targetRepo.name);
    const autoFollowupOnFailedCi = !currentRepos.some(repo =>
      getRepositoryConfigKey(repo.name) === repositoryKey && repo.autoFollowupOnFailedCi
    );
    const newRepos = currentRepos.map(repo => getRepositoryConfigKey(repo.name) === repositoryKey
      ? { ...repo, autoFollowupOnFailedCi }
      : repo);
    performAutoSave(newRepos);
  };

  const handleUpdateAutoAssignLabel = (id: string, label: string) => {
    if (!canManageRepositories) return;
    const target = repos.find(repo => repo.id === id);
    if (!target) return;
    const repository = getRepositoryConfigKey(target.name);
    const autoAssignLabel = label.trim();
    const updated = repos.map(repo => getRepositoryConfigKey(repo.name) === repository ? { ...repo, autoAssignLabel } : repo);
    setRepos(updated);
    performAutoSave(updated);
  };
  const handleToggleCancelCiDuringFollowup = (repoId: string) => {
    const currentRepos = reposRef.current;
    if (!canManageRepositories) return;
    const newRepos = toggleRepositoryCancelCiDuringFollowup(currentRepos, repoId);
    if (newRepos === currentRepos) return;
    performAutoSave(newRepos);
  };

  const handleUpdateCancelCiWorkflows = (repoId: string, workflows: string[]) => {
    const currentRepos = reposRef.current;
    if (!canManageRepositories) return;
    const newRepos = updateRepositoryCancelCiWorkflows(currentRepos, repoId, workflows);
    if (newRepos === currentRepos) return;
    performAutoSave(newRepos);
  };

  const handleUpdateNonBlockingChecks = (repoId: string, checks: string[]) => {
    const currentRepos = reposRef.current;
    if (!canManageRepositories) return;
    const newRepos = updateRepositoryNonBlockingChecks(currentRepos, repoId, checks);
    if (newRepos === currentRepos) return;
    performAutoSave(newRepos);
  };

  const handleToggleNotifications = (repoId: string) => {
    const currentRepos = reposRef.current;
    if (!canManageRepositories) return;
    const newRepos = toggleRepositoryNotifications(currentRepos, repoId);
    if (newRepos === currentRepos) return;
    performAutoSave(newRepos);
  };

  const handleUpdateBranchOverride = (repoId: string, value: boolean | null, field?: RepositoryBranchOverride) => {
    const currentRepos = reposRef.current;
    if (!canManageRepositories) return;
    const newRepos = updateRepositoryBranchOverride(currentRepos, repoId, value, field);
    if (newRepos === currentRepos) return;
    performAutoSave(newRepos);
  };

  const handleToggleAutoAssign = (repoId: string) => {
    const currentRepos = reposRef.current;
    if (!canManageRepositories) return;
    const newRepos = toggleRepositoryAutoAssign(currentRepos, repoId);
    if (newRepos === currentRepos) return;
    performAutoSave(newRepos);
  };

  const handleUpdateAutoAssignTarget = (repoId: string, login: string | null) => {
    const currentRepos = reposRef.current;
    if (!canManageRepositories) return;
    const newRepos = updateRepositoryAutoAssignTarget(currentRepos, repoId, login);
    if (newRepos === currentRepos) return;
    performAutoSave(newRepos);
  };

  const handleToggleAutoAssignReview = (repoId: string) => {
    const currentRepos = reposRef.current;
    if (!canManageRepositories) return;
    const newRepos = toggleRepositoryAutoAssignReview(currentRepos, repoId);
    if (newRepos === currentRepos) return;
    performAutoSave(newRepos);
  };

  const handleUpdateAutoAssignTiming = (repoId: string, afterUltrafix: boolean) => {
    if (!canManageRepositories) return;
    const newRepos = updateRepositoryAutoAssignTiming(repos, repoId, afterUltrafix);
    if (newRepos === repos) return;
    setRepos(newRepos);
    performAutoSave(newRepos);
  };

  const handleTogglePrTitleStatus = (repoId: string) => {
    const currentRepos = reposRef.current;
    if (!canManageRepositories) return;
    const newRepos = toggleRepositoryPrTitleStatus(currentRepos, repoId);
    if (newRepos === currentRepos) return;
    performAutoSave(newRepos);
  };

  const handleUpdateVisualPreview = (repoId: string, settings: VisualPreviewSettings) => {
    const currentRepos = reposRef.current;
    if (!canManageRepositories) return;
    const newRepos = updateRepositoryVisualPreview(currentRepos, repoId, settings);
    if (newRepos === currentRepos) return;
    performAutoSave(newRepos);
  };

  const handleToggleStar = async (repoId: string) => {
    const repo = reposRef.current.find(r => r.id === repoId);
    if (!repo) return;
    const newStarred = !repo.starred;
    replaceRepos(reposRef.current.map(r => r.id === repoId ? { ...r, starred: newStarred } : r));
    setUserRepoPrefs(prev => ({ ...prev, [repo.name]: { ...prev[repo.name], starred: newStarred } }));
    try {
      await updateUserRepoPreferences({ [repo.name]: { starred: newStarred } });
    } catch (err) {
      replaceRepos(reposRef.current.map(r => r.id === repoId ? { ...r, starred: !newStarred } : r));
      setUserRepoPrefs(prev => ({ ...prev, [repo.name]: { ...prev[repo.name], starred: !newStarred } }));
      console.error('Failed to save starred preference:', err);
    }
  };

  const handleToggleHidden = async (repoId: string) => {
    const repo = reposRef.current.find(r => r.id === repoId);
    if (!repo) return;
    const newHidden = !repo.hidden;
    replaceRepos(reposRef.current.map(r => r.id === repoId ? { ...r, hidden: newHidden } : r));
    setUserRepoPrefs(prev => ({ ...prev, [repo.name]: { ...prev[repo.name], hidden: newHidden } }));
    try {
      await updateUserRepoPreferences({ [repo.name]: { hidden: newHidden } });
    } catch (err) {
      replaceRepos(reposRef.current.map(r => r.id === repoId ? { ...r, hidden: !newHidden } : r));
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
    repos, loading, error, availableRepos: currentSuggestions?.repos ?? [],
    suggestionScope: suggestionsFailed ? 'unavailable' : currentSuggestions?.suggestionScope,
    indexingStatuses, saveStatus, showHiddenRepos,
    filteredRepos, hiddenCount, loadRepos, handleStopIndexing, handleReindexRepo, handleAddRepo,
    handleRemoveRepo, handleToggleRepo, handleToggleAutoCiFollowup, handleToggleCancelCiDuringFollowup, handleUpdateCancelCiWorkflows, handleUpdateNonBlockingChecks, handleToggleNotifications, handleUpdateBranchOverride, handleToggleAutoAssign, handleUpdateAutoAssignLabel, handleUpdateAutoAssignTarget, handleUpdateAutoAssignTiming, handleToggleAutoAssignReview, handleTogglePrTitleStatus, handleUpdateVisualPreview, handleToggleStar, handleToggleHidden, handleToggleShowHidden,
    handleRetry, setError
  };
}
