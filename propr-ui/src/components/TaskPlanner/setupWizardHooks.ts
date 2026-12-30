import { useState, useEffect, useCallback, useRef } from 'react';
import { uploadAttachment, removeAttachment, generatePlan, abortGeneration, getInstanceCatalog, getRepoBranches, updateDraft, PlannerDraft, PlannerAttachment, Granularity } from '../../api/proprApi';
import { getRepositoriesIndexingStatus, getRepoStatusKey, RepositoryIndexingStatus } from '../../api/repoIndexingApi';
import { getUserRepoPreferences, UserRepoPreferences } from '../../api/userRepoPreferencesApi';
import { useHistoryEntryOwnership } from '../../hooks/useHistoryEntryOwnership';
import { savePlannerSettings } from '../../hooks/usePlannerSettings';
import { resizeImage } from './imageUtils';
import { IndexedRepository } from './ContextRepositoriesSection';
import { getDraftConfigSnapshot, getHydratedDraftConfigSnapshot, getPersistedDraftSettings, matchesDraftConfig, type PersistedDraftSettings, serializePersistedDraftSettings } from './setupWizardDraftConfig';
import { buildGenerationPayload } from './setupWizardPayloads';
import { PROMPT_SAVE_DEBOUNCE, truncateToSentences } from './setupWizardPrompt';
import type { RepoSelection } from '../RepositorySelector';
import type { InstanceCatalogAgent } from '@propr/shared';

export {
  useAutoDraftCreation,
  constructDraftWithPlan,
  getDraftSetupPersistenceWarning,
  getBaseBranchPersistenceWarning,
  persistDraftSetupSnapshot,
  persistResolvedBaseBranch
} from './useAutoDraftCreation';
export { usePreviewTrace } from './usePreviewTrace';
export { useDraftCreation } from './useDraftCreation';
export { getDraftSetupSnapshot } from './setupWizardPayloads';

export interface Repo { name: string; enabled: boolean; baseBranch?: string; starred?: boolean; iconPath?: string | null; }
export interface PlannerConfig { peerReview?: { enabled?: boolean; panelSize?: number; maxCycles?: number }; mode?: 'generate' | 'import'; prompt: string; baseBranch: string; granularity: Granularity; contextLevel: number; compress: boolean; files: PlannerAttachment[]; contextRepositories: { repository: string; branch?: string }[]; generationModel: string | null; manualFiles: string[]; excludedFiles: string[]; }

export interface PromptPersistedUpdate { draftId: string; initial_prompt: string; name: string; }
interface RepoInfoState { isLoading: boolean; error: string | null; }
interface GenerationHandlersParams { draft: PlannerDraft | undefined; config: PlannerConfig; branchError: string | null; flushPrompt?: (draftId: string, prompt: string) => Promise<void>; contextHelpers: { isContextStale: boolean; clearCountdown: () => void; fetchPreview: () => Promise<boolean> }; startPolling: (runId?: string, mode?: PlannerConfig['mode']) => void; stopPolling: () => void; onGenerationStarted?: (runId: string, draftId: string, snapshot?: PlannerDraft) => void; setError: React.Dispatch<React.SetStateAction<string | null>>; setGenerationError: (error: string | null) => void; }
interface GenerateDisabledParams { isNewMode: boolean; isCreating: boolean; selectedRepo: string; promptTrimmed: string; hasAttachments?: boolean; reposLoading: boolean; isGenerating: boolean; branchError: string | null; repoInfoLoading: boolean; repoError: string | null; baseBranch: string; }

type PlannerConfigSetter = React.Dispatch<React.SetStateAction<PlannerConfig>>;

const SETTINGS_SAVE_DEBOUNCE = 1000;
const clearResolvedBaseBranch = (setConfig: PlannerConfigSetter) => setConfig(prev => prev.baseBranch ? { ...prev, baseBranch: '' } : prev);
const setResolvedBaseBranch = (setConfig: PlannerConfigSetter, baseBranch: string) => setConfig(prev => prev.baseBranch === baseBranch ? prev : { ...prev, baseBranch });

async function loadRepositories(savedLastRepository: string | undefined, savedLastBaseBranch: string | undefined): Promise<{ repos: Repo[]; selectedRepo: string; selectedBaseBranch: string }> {
  const [repoData, userPrefs, indexingData] = await Promise.all([
    getInstanceCatalog(),
    getUserRepoPreferences().catch(() => ({} as UserRepoPreferences)),
    getRepositoriesIndexingStatus().catch(() => ({ repositories: [] as RepositoryIndexingStatus[] }))
  ]);
  const indexingMap = new Map<string, RepositoryIndexingStatus>();
  for (const status of indexingData.repositories || []) indexingMap.set(getRepoStatusKey(status.full_name, status.branch), status);
  const validRepos = repoData.repositories.map(r => {
    const prefs = userPrefs[r.name];
    const indexingStatus = indexingMap.get(getRepoStatusKey(r.name, r.baseBranch));
    return {
      name: r.name,
      enabled: r.enabled,
      baseBranch: r.baseBranch,
      starred: prefs?.starred || false,
      iconPath: indexingStatus?.icon_path || null,
      iconRevision: indexingStatus?.last_indexed_hash || r.baseBranch || 'HEAD',
    };
  });
  const enabledRepos = validRepos.filter(r => r.enabled);
  const selectedRepoEntry = savedLastRepository
    ? enabledRepos.find(r => r.name === savedLastRepository && (r.baseBranch || '') === (savedLastBaseBranch || '')) || enabledRepos.find(r => r.name === savedLastRepository)
    : enabledRepos[0];
  return { repos: enabledRepos, selectedRepo: selectedRepoEntry?.name || '', selectedBaseBranch: selectedRepoEntry?.baseBranch || '' };
}
export async function loadIndexedRepositories(repoToExclude: string): Promise<IndexedRepository[]> {
  const data = await getRepositoriesIndexingStatus();
  return (data.repositories || []).filter((r: RepositoryIndexingStatus) => (r.indexing_status === 'completed' || r.indexing_status === 'indexing') && r.full_name !== repoToExclude).map((r: RepositoryIndexingStatus) => ({ full_name: r.full_name, branch: r.branch, indexing_status: r.indexing_status }));
}

async function processFileForUpload(file: File): Promise<File> { return file.type.startsWith('image/') ? resizeImage(file) : file; }

function useResolvedBaseBranch({ repository, configuredBaseBranch, shouldResolve, initialLoading, clearOnSkip = true, clearOnMissingRepository = true, setConfig }: { repository: string; configuredBaseBranch?: string; shouldResolve: boolean; initialLoading: boolean; clearOnSkip?: boolean; clearOnMissingRepository?: boolean; setConfig: PlannerConfigSetter; }) {
  const [state, setState] = useState<RepoInfoState>({ isLoading: initialLoading, error: null });
  const requestIdRef = useRef(0);
  useEffect(() => {
    requestIdRef.current += 1;
    const requestId = requestIdRef.current;
    if (!shouldResolve) {
      if (clearOnSkip) clearResolvedBaseBranch(setConfig);
      setState({ isLoading: false, error: null });
      return;
    }
    if (!repository) {
      setState({ isLoading: false, error: null });
      if (clearOnMissingRepository) clearResolvedBaseBranch(setConfig);
      return;
    }
    if (configuredBaseBranch) return void (setState({ isLoading: false, error: null }), setResolvedBaseBranch(setConfig, configuredBaseBranch));
    const [owner, repo] = repository.split('/');
    if (!owner || !repo) return void (setState({ isLoading: false, error: 'Invalid repository format' }), clearResolvedBaseBranch(setConfig));
    setState({ isLoading: true, error: null });
    getRepoBranches(owner, repo).then(data => {
      if (requestId !== requestIdRef.current) return;
      setState({ isLoading: false, error: null });
      setResolvedBaseBranch(setConfig, data.defaultBranch);
    }).catch(err => {
      if (requestId !== requestIdRef.current) return;
      console.error('Failed to load branches:', err);
      setState({ isLoading: false, error: (err as Error).message });
      clearResolvedBaseBranch(setConfig);
    });
  }, [repository, configuredBaseBranch, shouldResolve, clearOnSkip, clearOnMissingRepository, setConfig]);
  return state;
}

function useDebouncedDraftPersistence(savedValue: string, draftId: string | undefined) {
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isMountedRef = useRef(true);
  const lastSavedValueRef = useRef(savedValue);
  const previousDraftIdRef = useRef<string | undefined>(draftId);
  useEffect(() => { isMountedRef.current = true; return () => { isMountedRef.current = false; }; }, []);
  useEffect(() => {
    lastSavedValueRef.current = savedValue;
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
  }, [draftId, savedValue]);
  return { debounceTimerRef, isMountedRef, lastSavedValueRef, previousDraftIdRef };
}

export function useRepositoryLoader(shouldLoad: boolean, savedLastRepository: string | undefined, savedLastBaseBranch: string | undefined) {
  const [repos, setRepos] = useState<Repo[]>([]);
  const [selectedRepo, setSelectedRepo] = useState('');
  const [selectedBaseBranch, setSelectedBaseBranch] = useState('');
  const [reposLoading, setReposLoading] = useState(shouldLoad);
  const [loadError, setLoadError] = useState<string | null>(null);
  const setSelectedRepository = useCallback((repo: string, selection?: string | RepoSelection) => { setSelectedRepo(repo); setSelectedBaseBranch(typeof selection === 'string' ? selection : selection?.baseBranch || ''); }, []);
  useEffect(() => {
    if (!shouldLoad) return;
    setReposLoading(true);
    loadRepositories(savedLastRepository, savedLastBaseBranch).then(({ repos: loadedRepos, selectedRepo: defaultRepo, selectedBaseBranch: defaultBaseBranch }) => {
      setRepos(loadedRepos);
      setSelectedRepo(defaultRepo);
      setSelectedBaseBranch(defaultBaseBranch);
    }).catch(err => {
      console.error('Failed to load repositories:', err);
      setLoadError('Failed to load repositories');
    }).finally(() => setReposLoading(false));
  }, [shouldLoad, savedLastRepository, savedLastBaseBranch]);
  return { repos, selectedRepo, selectedBaseBranch, setSelectedRepository, reposLoading, loadError };
}

// New-mode resolver only: when disabled (edit mode) it must not touch config, since the draft's branch is owned by useRepoInfoLoader
// and a late repository catalog load would otherwise clear it (#2932).
export function useBranchesLoader(selectedRepo: string, selectedBaseBranch: string, setConfig: PlannerConfigSetter, enabled = true) { return useResolvedBaseBranch({ repository: selectedRepo, configuredBaseBranch: selectedBaseBranch, shouldResolve: enabled, initialLoading: false, clearOnSkip: false, setConfig }); }
export function useRepoInfoLoader(isNewMode: boolean, draft: PlannerDraft | undefined, setConfig: PlannerConfigSetter) {
  return useResolvedBaseBranch({ repository: draft?.repository || '', configuredBaseBranch: getDraftConfigSnapshot(draft)?.baseBranch, shouldResolve: !isNewMode, initialLoading: !isNewMode, clearOnSkip: true, clearOnMissingRepository: false, setConfig });
}

export function useAgentsLoader() {
  const [agents, setAgents] = useState<InstanceCatalogAgent[]>([]);
  useEffect(() => { getInstanceCatalog().then(data => setAgents(data.agents)).catch(err => console.error('Failed to load agents:', err)); }, []);
  return agents;
}

export function useIndexedRepositoriesLoader(draftRepository: string | undefined, selectedRepo: string) {
  const [availableRepos, setAvailableRepos] = useState<IndexedRepository[]>([]);
  useEffect(() => {
    const repo = draftRepository || selectedRepo;
    if (repo) loadIndexedRepositories(repo).then(setAvailableRepos).catch(err => console.error('Failed to load indexed repos:', err));
  }, [draftRepository, selectedRepo]);
  return availableRepos;
}

export function usePlannerSettingsPersistence(config: PlannerConfig, draftRepository: string | undefined, draftBaseBranch: string | undefined, selectedRepo: string, selectedBaseBranch: string) {
  useEffect(() => { savePlannerSettings({ lastGranularity: config.granularity, lastContextLevel: config.contextLevel }); }, [config.granularity, config.contextLevel]);
  useEffect(() => { const repo = draftRepository || selectedRepo; const baseBranch = draftRepository ? draftBaseBranch : selectedBaseBranch || null; if (repo) savePlannerSettings({ lastRepository: repo, lastBaseBranch: baseBranch || null }); }, [draftBaseBranch, draftRepository, selectedRepo, selectedBaseBranch]);
}

export function useFileHandling(isNewMode: boolean, draft: PlannerDraft | undefined, setConfig: PlannerConfigSetter, setError: React.Dispatch<React.SetStateAction<string | null>>, importing = false) {
  const [localFiles, setLocalFiles] = useState<File[]>([]);
  const [isUploading, setIsUploading] = useState(false);
  const [failedUploads, setFailedUploads] = useState<File[]>([]);
  const claimHistoryEntry = useHistoryEntryOwnership();
  const currentDraftId = useRef(draft?.draft_id);
  currentDraftId.current = draft?.draft_id;
  useEffect(() => { setFailedUploads([]); }, [draft?.draft_id]);
  const dismissUpload = useCallback((file: File) => {
    setFailedUploads(prev => prev.filter(item => item !== file));
    setError(null);
  }, [setError]);
  const handleUpload = useCallback(async (file: File) => {
    setIsUploading(true);
    setError(null);
    const stillInComposer = claimHistoryEntry();
    let target = draft?.draft_id;
    try {
      if (importing && file.type.startsWith('image/')) throw new Error('Upload a text file to import a plan.');
      const processedFile = await processFileForUpload(file);
      // The initial autosave may have finished while an image was being processed.
      if (isNewMode) target = currentDraftId.current;
      if (target !== currentDraftId.current || !stillInComposer(target ? `/studio/${target}` : undefined)) return;
      if (!target) setLocalFiles(prev => [...prev, processedFile]);
      else {
        const uploadedFile = await uploadAttachment(target, processedFile);
        if (!uploadedFile?.id) throw new Error('No upload confirmation received.');
        if (target !== currentDraftId.current) return;
        setFailedUploads(prev => prev.filter(item => item !== file));
        setConfig(prev => ({ ...prev, files: [...prev.files, uploadedFile] }));
      }
    } catch (err) {
      if (target !== currentDraftId.current) return;
      if (target) setFailedUploads(prev => prev.includes(file) ? prev : [...prev, file]);
      setError((err as Error).message || 'Failed to upload file');
    } finally {
      setIsUploading(false);
    }
  }, [isNewMode, draft, setConfig, setError, importing, claimHistoryEntry]);
  const handleRemoveFile = useCallback(async (attachmentId: string) => {
    if (!draft) return;
    try {
      await removeAttachment(draft.draft_id, attachmentId);
      setConfig(prev => ({ ...prev, files: prev.files.filter(file => file.id !== attachmentId) }));
    } catch (err) {
      setError((err as Error).message || 'Failed to remove file');
    }
  }, [draft, setConfig, setError]);
  const handleRemoveLocalFile = useCallback((fileIndex: number) => setLocalFiles(prev => prev.filter((_, index) => index !== fileIndex)), []);
  const handlePaste = useCallback(async (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    if (importing) return;
    const imageItem = Array.from(event.clipboardData?.items || []).find(item => item.type.startsWith('image/'));
    if (!imageItem) return;
    event.preventDefault();
    const blob = imageItem.getAsFile();
    if (!blob) return;
    try {
      // Claim the composer before asynchronous resizing, just as for the file picker.
      await handleUpload(new File([blob], `pasted-image-${Date.now()}.png`, { type: blob.type }));
    } catch (err) {
      setError('Failed to process pasted image');
      console.error('Paste error:', err);
    }
  }, [handleUpload, setError, importing]);
  return { localFiles, isUploading, failedUploads, hasPendingUploads: isUploading || failedUploads.length > 0, dismissUpload, handleUpload, handleRemoveFile, handleRemoveLocalFile, handlePaste };
}
const savePromptDirectly = async (draftId: string, prompt: string) => { const trimmed = prompt.trim(); await updateDraft(draftId, { initial_prompt: trimmed, name: truncateToSentences(trimmed) }); };

export function useGenerationHandlers({ draft, config, branchError, flushPrompt = savePromptDirectly, contextHelpers, startPolling, stopPolling, onGenerationStarted, setError, setGenerationError }: GenerationHandlersParams) {
  const [isStartingGeneration, setIsStartingGeneration] = useState(false);
  const isStartingGenerationRef = useRef(false);
  const contextHelpersRef = useRef(contextHelpers);
  contextHelpersRef.current = contextHelpers;
  // The wizard survives /studio/:a → /studio/:b, so an acknowledgement can arrive for a draft no longer shown.
  const currentDraftIdRef = useRef(draft?.draft_id);
  currentDraftIdRef.current = draft?.draft_id;
  const handleGenerateForExistingDraft = useCallback(async () => {
    if (!draft || isStartingGenerationRef.current) return;
    if (branchError) return void setError('Please fix the branch name before generating');
    isStartingGenerationRef.current = true;
    setIsStartingGeneration(true);
    setError(null);
    setGenerationError(null);
    try {
      await flushPrompt(draft.draft_id, config.prompt);
      const latestContextHelpers = contextHelpersRef.current;
      if (config.mode !== 'import' && latestContextHelpers.isContextStale) {
        latestContextHelpers.clearCountdown();
        const previewReady = await latestContextHelpers.fetchPreview();
        if (!previewReady) {
          setError('Context preview did not complete. Please refresh it before generating.');
          return;
        }
      }
      const generation = await generatePlan(draft.draft_id, buildGenerationPayload(config));
      if (currentDraftIdRef.current !== draft.draft_id) return;
      onGenerationStarted?.(generation.runId, draft.draft_id, draft);
      if (config.mode === 'import') startPolling(generation.runId, 'import');
      else startPolling(generation.runId);
    } catch (err) {
      stopPolling();
      setError((err as Error).message || 'Failed to start plan generation');
    } finally {
      isStartingGenerationRef.current = false;
      setIsStartingGeneration(false);
    }
  }, [draft, config, branchError, flushPrompt, startPolling, stopPolling, onGenerationStarted, setError, setGenerationError]);
  const handleAbortGeneration = useCallback(async () => {
    if (!draft) return;
    try {
      await abortGeneration(draft.draft_id);
      stopPolling();
    } catch (err) {
      setError((err as Error).message || 'Failed to abort generation');
    }
  }, [draft, stopPolling, setError]);
  return { isStartingGeneration, handleGenerateForExistingDraft, handleAbortGeneration };
}
export function computeIsGenerateDisabled(params: GenerateDisabledParams): boolean {
  const hasSource = !!params.promptTrimmed || params.hasAttachments;
  if (params.isNewMode) return params.isCreating || !params.selectedRepo || !hasSource || params.reposLoading || params.repoInfoLoading || !!params.repoError || !params.baseBranch;
  return params.isCreating || params.isGenerating || !!params.branchError || params.repoInfoLoading || !!params.repoError || !hasSource || !params.baseBranch;
}

export function computeCanExport(isNewMode: boolean, promptTrimmed: string, baseBranch: string): boolean { return !isNewMode && !!(promptTrimmed && baseBranch); }
export function useAutoResize(textareaRef: React.RefObject<HTMLTextAreaElement | null>) {
  return useCallback(() => {
    const element = textareaRef.current;
    if (element) { element.style.height = 'auto'; element.style.height = `${Math.max(element.scrollHeight, 160)}px`; }
  }, [textareaRef]);
}

export function useDraftContextConfigSync(
  draft: PlannerDraft | undefined,
  setConfig: PlannerConfigSetter,
  preserveLocalPromptOnInitialDraft = false,
) {
  const draftSnapshot = getHydratedDraftConfigSnapshot(draft);
  const previousDraftIdRef = useRef<string | undefined>(undefined);
  const mountedWithoutDraftRef = useRef(!draft);
  useEffect(() => {
    if (!draftSnapshot) return;
    const draftChanged = previousDraftIdRef.current !== draft?.draft_id;
    const isInitialInPlaceDraft = preserveLocalPromptOnInitialDraft
      && mountedWithoutDraftRef.current
      && previousDraftIdRef.current === undefined;
    previousDraftIdRef.current = draft?.draft_id;
    mountedWithoutDraftRef.current = false;
    if (!draftChanged) return;
    setConfig(prev => {
      const nextConfig = isInitialInPlaceDraft
        ? { ...draftSnapshot, prompt: prev.prompt }
        : draftSnapshot;
      return matchesDraftConfig(prev, nextConfig) ? prev : nextConfig;
    });
  }, [draft?.draft_id, draftSnapshot, preserveLocalPromptOnInitialDraft, setConfig]);
}

export function useSetupWizardEffects({ autoResize, prompt, mode, generationError, repoLoadError, autoCreateError, autoCreateWarning, baseBranchPersistenceWarning, addToast, setError }: { autoResize: () => void; prompt: string; mode?: PlannerConfig['mode']; generationError: string | null; repoLoadError: string | null; autoCreateError?: string | null; autoCreateWarning?: string | null; baseBranchPersistenceWarning?: string | null; addToast: ({ type, message }: { type: 'error' | 'warning'; message: string }) => void; setError: React.Dispatch<React.SetStateAction<string | null>>; }) {
  useEffect(() => { autoResize(); }, [prompt, mode, autoResize]);
  useEffect(() => { if (generationError) addToast({ type: 'error', message: `Plan generation failed: ${generationError}` }); }, [generationError, addToast]);
  useEffect(() => { if (repoLoadError) setError(repoLoadError); }, [repoLoadError, setError]);
  useEffect(() => { if (autoCreateError) addToast({ type: 'error', message: autoCreateError }); }, [autoCreateError, addToast]);
  useEffect(() => { if (autoCreateWarning) addToast({ type: 'warning', message: autoCreateWarning }); }, [autoCreateWarning, addToast]);
  useEffect(() => { if (baseBranchPersistenceWarning) addToast({ type: 'warning', message: baseBranchPersistenceWarning }); }, [baseBranchPersistenceWarning, addToast]);
}

export function usePromptPersistence(
  draftId: string | undefined,
  prompt: string,
  initialPrompt: string | undefined,
  options: boolean | { persistOnInitialDraft?: boolean; preserveWhitespace?: boolean } = false,
  onPersisted?: (update: PromptPersistedUpdate) => void,
) {
  const { persistOnInitialDraft = false, preserveWhitespace = false } =
    typeof options === 'boolean' ? { persistOnInitialDraft: options } : options;
  const savedPrompt = preserveWhitespace ? prompt : prompt.trim();
  const { debounceTimerRef, isMountedRef, lastSavedValueRef, previousDraftIdRef } = useDebouncedDraftPersistence(preserveWhitespace ? initialPrompt || '' : (initialPrompt || '').trim(), draftId);
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  // Kept in a ref so an inline callback does not recreate enqueuePromptSave
  const onPersistedRef = useRef(onPersisted);
  onPersistedRef.current = onPersisted;
  const enqueuePromptSave = useCallback((targetDraftId: string, value: string) => {
    const save = saveQueueRef.current.then(async () => {
      const name = truncateToSentences(value) || (preserveWhitespace ? 'Imported plan' : '');
      await updateDraft(targetDraftId, { initial_prompt: value, name });
      lastSavedValueRef.current = value;
      onPersistedRef.current?.({ draftId: targetDraftId, initial_prompt: value, name });
    });
    saveQueueRef.current = save.catch(() => undefined);
    return save;
  }, [lastSavedValueRef, preserveWhitespace]);
  const flushPrompt = useCallback((targetDraftId: string, value: string) => {
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = null;
    return enqueuePromptSave(targetDraftId, preserveWhitespace ? value : value.trim());
  }, [debounceTimerRef, enqueuePromptSave, preserveWhitespace]);
  useEffect(() => {
    if (!draftId) return;
    const previousDraftId = previousDraftIdRef.current;
    const draftChanged = previousDraftId !== draftId;
    const shouldPersistInitialDraft = persistOnInitialDraft && previousDraftId === undefined;
    previousDraftIdRef.current = draftId;
    if ((draftChanged && !shouldPersistInitialDraft) || savedPrompt === lastSavedValueRef.current) return;
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    const timeoutId = setTimeout(async () => {
      if (!isMountedRef.current) return;
      try {
        await enqueuePromptSave(draftId, savedPrompt);
      } catch (err) {
        console.error('Failed to persist prompt:', err);
      }
    }, PROMPT_SAVE_DEBOUNCE);
    debounceTimerRef.current = timeoutId;
    return () => {
      clearTimeout(timeoutId);
      if (debounceTimerRef.current === timeoutId) debounceTimerRef.current = null;
    };
  }, [draftId, savedPrompt, persistOnInitialDraft, enqueuePromptSave, debounceTimerRef, isMountedRef, lastSavedValueRef, previousDraftIdRef]);
  return { flushPrompt };
}
export function useDraftSettingsPersistence(draftId: string | undefined, config: PlannerConfig, draft: PlannerDraft | undefined) {
  const { mode, baseBranch, granularity, contextLevel, compress, contextRepositories, peerReview, generationModel, manualFiles, excludedFiles } = config;
  const serverSettings = draft ? getPersistedDraftSettings({ ...config, ...(getDraftConfigSnapshot(draft) ?? {}) }) : null;
  const serializedSettings = serializePersistedDraftSettings(getPersistedDraftSettings(config));
  const { debounceTimerRef, isMountedRef, lastSavedValueRef, previousDraftIdRef } = useDebouncedDraftPersistence(serverSettings ? serializePersistedDraftSettings(serverSettings) : '', draftId);
  useEffect(() => {
    if (!draftId) return;
    const draftChanged = previousDraftIdRef.current !== draftId;
    previousDraftIdRef.current = draftId;
    if (draftChanged || serializedSettings === lastSavedValueRef.current) return;
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    const settings = mode === 'import'
      ? { mode, baseBranch, peerReview, generationModel }
      : { baseBranch, granularity, contextLevel, compress, contextRepositories, peerReview, generationModel, manualFiles, excludedFiles };
    const timeoutId = setTimeout(async () => {
      if (!isMountedRef.current) return;
      try {
        await updateDraft(draftId, { context_config: settings } as Parameters<typeof updateDraft>[1] & { context_config: PersistedDraftSettings });
        lastSavedValueRef.current = serializedSettings;
      } catch (err) {
        console.error('Failed to persist draft settings:', err);
      }
    }, SETTINGS_SAVE_DEBOUNCE);
    debounceTimerRef.current = timeoutId;
    return () => {
      clearTimeout(timeoutId);
      if (debounceTimerRef.current === timeoutId) debounceTimerRef.current = null;
    };
  }, [mode, baseBranch, granularity, contextLevel, compress, contextRepositories, peerReview, generationModel, manualFiles, excludedFiles, draftId, serializedSettings, debounceTimerRef, isMountedRef, lastSavedValueRef, previousDraftIdRef]);
}
