import React, { useState, useRef, useCallback, useMemo } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { PlannerDraft, createDraft, GenerationTrace, getRepoBranches } from '../../api/proprApi';
import { getPlannerSettings } from '../../hooks/usePlannerSettings';
import { useGenerationPolling } from '../../hooks/useGenerationPolling';
import { useContextExport } from '../../hooks/useContextExport';
import { useContextRefresh } from '../../hooks/useContextRefresh';
import { useIsMobile } from '../../hooks/useIsMobile';
import { useToast } from '../ui/useToast';
import { useDemoMode } from '../../contexts/DemoModeContext';
import { SetupWizardLeftPane } from './SetupWizardLeftPane';
import { SetupWizardRightPane } from './SetupWizardRightPane';
import { SetupComposerFooter, MobileGenerateDock } from './SetupComposerFooter';
import { ContextLevelSlider } from './ContextLevelSlider';
import { ContextRepositoriesSection } from './ContextRepositoriesSection';
import { CostPreview } from './CostPreview';
import { SmartFileSelection } from './SmartFileSelection';
import { GenerateButtonContent, ModelSelector } from './SetupWizardComponents';
import { getEstimatedIssueText } from './setupWizardUtils';
import { useSelectedModelMaxTokens } from './useSelectedModelMaxTokens';
import type { RepoSelection } from '../RepositorySelector';
import {
  PlannerConfig,
  useRepositoryLoader,
  useBranchesLoader,
  useRepoInfoLoader,
  useAgentsLoader,
  useIndexedRepositoriesLoader,
  usePlannerSettingsPersistence,
  useFileHandling,
  useGenerationHandlers,
  useDraftCreation,
  useAutoDraftCreation,
  constructDraftWithPlan,
  persistDraftSetupSnapshot,
  getDraftSetupPersistenceWarning,
  usePromptPersistence,
  useDraftSettingsPersistence,
  computeIsGenerateDisabled,
  computeCanExport,
  useAutoResize,
  useDraftContextConfigSync,
  usePreviewTrace,
  useSetupWizardEffects, type PromptPersistedUpdate
} from './setupWizardHooks';
import { getDraftSetupSnapshot } from './setupWizardPayloads';
import { getDraftContextConfig } from './setupWizardDraftConfig';

interface SetupWizardProps {
  draft?: PlannerDraft;
  onGenerateComplete: () => void;
  onDraftCreated?: (draftId: string) => void;
  onDraftCreatedInPlace?: (draft: PlannerDraft) => void;
  onGenerationStarted?: (runId: string, draftId: string, snapshot?: PlannerDraft) => void;
  onDraftMetadataPersisted?: (update: PromptPersistedUpdate) => void;
}

type SetupWizardContentProps = { isNewMode: boolean; draft: PlannerDraft | undefined; config: PlannerConfig; setConfig: React.Dispatch<React.SetStateAction<PlannerConfig>>; repoLoader: ReturnType<typeof useRepositoryLoader>; newModeBranches: ReturnType<typeof useBranchesLoader>; repoInfo: ReturnType<typeof useRepoInfoLoader>; fileHandling: ReturnType<typeof useFileHandling>; generationPolling: ReturnType<typeof useGenerationPolling>; contextExport: ReturnType<typeof useContextExport>; contextRefresh: ReturnType<typeof useContextRefresh>; generationHandlers: ReturnType<typeof useGenerationHandlers>; autoResize: () => void; textareaRef: React.RefObject<HTMLTextAreaElement | null>; fileInputRef: React.RefObject<HTMLInputElement | null>; error: string | null; branchError: string | null; isCreating: boolean; initialConfiguredBaseBranch: string; handleRepoChangeInEditMode: (repo: string, selection?: RepoSelection) => Promise<void>; handleFileInputChange: (e: React.ChangeEvent<HTMLInputElement>) => Promise<void>; handleExportContext: () => void; handleGenerate: () => Promise<void>; handleManualRefresh: () => Promise<void>; agents: ReturnType<typeof useAgentsLoader>; availableRepos: ReturnType<typeof useIndexedRepositoriesLoader>; previewTrace?: GenerationTrace };

function getContentModeValues({ isNewMode, draft, repoLoader, newModeBranches, repoInfo, initialConfiguredBaseBranch, handleRepoChangeInEditMode }: Pick<SetupWizardContentProps, 'isNewMode' | 'draft' | 'repoLoader' | 'newModeBranches' | 'repoInfo' | 'initialConfiguredBaseBranch' | 'handleRepoChangeInEditMode'>) {
  const draftContextConfig = getDraftContextConfig(draft);
  return {
    repository: draft?.repository ?? repoLoader.selectedRepo,
    isRepoLoading: isNewMode ? newModeBranches.isLoading : repoInfo.isLoading,
    repoError: isNewMode ? newModeBranches.error : repoInfo.error,
    onRepoChange: isNewMode
      ? (repo: string, selection?: RepoSelection) => repoLoader.setSelectedRepository(repo, selection)
      : handleRepoChangeInEditMode,
    selectedBaseBranch: isNewMode ? repoLoader.selectedBaseBranch : initialConfiguredBaseBranch,
    configuredBaseBranch: draftContextConfig?.baseBranch
  };
}

function getGenerateDisabledState(props: SetupWizardContentProps, promptTrimmed: string, isDemoMode: boolean, modeValues: ReturnType<typeof getContentModeValues>) {
  return isDemoMode || (props.config.mode !== 'import' && props.contextRefresh.preview.isLoading)
    || (props.config.mode === 'import' && props.fileHandling.isUploading)
    || computeIsGenerateDisabled({
    isNewMode: props.isNewMode,
    isCreating: props.isCreating,
    selectedRepo: props.repoLoader.selectedRepo,
    promptTrimmed,
    hasAttachments: props.config.mode === 'import' && (props.isNewMode ? props.fileHandling.localFiles.length : props.config.files.length) > 0,
    reposLoading: props.repoLoader.reposLoading,
    isGenerating: props.generationPolling.isGenerating || props.generationHandlers.isStartingGeneration,
    branchError: props.branchError,
    repoInfoLoading: modeValues.isRepoLoading,
    repoError: modeValues.repoError,
    baseBranch: props.config.baseBranch
  });
}

const shouldShowPreviewProgress = (isGenerating: boolean, isMobile: boolean) => !isGenerating || !isMobile;

const SetupWizardContent: React.FC<SetupWizardContentProps> = (props) => {
  const { isNewMode, draft, config, setConfig, repoLoader, newModeBranches, repoInfo, fileHandling, generationPolling, contextExport, contextRefresh, generationHandlers, autoResize, textareaRef, fileInputRef, error, branchError, isCreating, initialConfiguredBaseBranch, handleRepoChangeInEditMode, handleFileInputChange, handleExportContext, handleGenerate, handleManualRefresh, agents, availableRepos, previewTrace } = props;
  const { isDemoMode } = useDemoMode();
  const modeValues = getContentModeValues({ isNewMode, draft, repoLoader, newModeBranches, repoInfo, initialConfiguredBaseBranch, handleRepoChangeInEditMode });
  const importing = config.mode === 'import';
  const promptTrimmed = config.prompt.trim();
  const setPrompt = updateConfigField(setConfig, 'prompt');
  const setContextLevel = updateConfigField(setConfig, 'contextLevel');
  const setGranularity = updateConfigField(setConfig, 'granularity');
  const isGenerateDisabled = getGenerateDisabledState(props, promptTrimmed, isDemoMode, modeValues);
  const canExport = computeCanExport(isNewMode, promptTrimmed, config.baseBranch);
  const handleModelChange = updateConfigField(setConfig, 'generationModel');
  const handleAddContextRepo = appendConfigArrayValue(setConfig, 'contextRepositories');
  const handleRemoveContextRepo = (repository: string) =>
    setConfig(prev => ({
      ...prev,
      contextRepositories: prev.contextRepositories.filter(value => value.repository !== repository)
    }));
  const handleAddManualFile = appendConfigArrayValue(setConfig, 'manualFiles');
  const handleRemoveManualFile = (filePath: string) =>
    setConfig(prev => ({ ...prev, manualFiles: prev.manualFiles.filter(value => value !== filePath) }));
  const handleExcludeFile = appendConfigArrayValue(setConfig, 'excludedFiles');
  const isGenerating = generationPolling.isGenerating || generationHandlers.isStartingGeneration;
  const isMobile = useIsMobile(768);
  const showPreviewProgress = shouldShowPreviewProgress(isGenerating, isMobile);
  const smartSelection = contextRefresh.preview.data?.smartSelection;
  // The selected model's window is known before the preview returns, and stays right while a model change refreshes it.
  const modelMaxTokens = useSelectedModelMaxTokens(config.generationModel, contextRefresh.preview.data?.stats.modelMaxContextTokens);
  // On a phone the context pane's controls become rows of the one settings group under the prompt.
  const mobileSettingsRows = isMobile && !importing ? [
    <ContextLevelSlider key="scope" compact value={config.contextLevel} onChange={setContextLevel} modelMaxTokens={modelMaxTokens} />,
    <ContextRepositoriesSection key="repos" compact repositories={config.contextRepositories} availableRepos={availableRepos} onAdd={handleAddContextRepo} onRemove={handleRemoveContextRepo} />,
    // The cost states draw their own top rule for the desktop pane; the group's divider replaces it here.
    <div key="cost" data-testid="setup-cost-row" className="text-xs [&>div:first-child]:border-t-0 [&>div:first-child]:pt-0">
      <CostPreview
        preview={contextRefresh.preview}
        contextRepositories={config.contextRepositories}
        isContextStale={contextRefresh.isContextStale}
        timeUntilRefresh={contextRefresh.timeUntilRefresh}
        onManualRefresh={promptTrimmed ? handleManualRefresh : undefined}
        isNewMode={isNewMode}
        previewTrace={previewTrace}
        showPreviewProgress={showPreviewProgress}
      />
    </div>,
  ] : [];
  const generateAction = {
    onGenerate: isDemoMode ? undefined : handleGenerate,
    generateDisabled: isGenerateDisabled,
    generateLabel: isDemoMode ? 'Read-only demo' : importing
      ? isCreating || isGenerating ? 'Importing plan…' : 'Import plan'
      : <GenerateButtonContent isNewMode={isNewMode} isCreating={isCreating} isGenerating={isGenerating} issueCountText={getEstimatedIssueText(config.granularity)} />,
    generateTitle: isDemoMode ? 'Demo mode is read-only' : undefined,
  };
  const composerFooter = (
    <SetupComposerFooter
      stacked={isMobile}
      importing={importing}
      extraSettingsRows={mobileSettingsRows}
      granularity={config.granularity}
      onGranularityChange={setGranularity}
      modelSelector={<ModelSelector agents={agents} generationModel={config.generationModel} onModelChange={handleModelChange} disabled={isGenerating || (importing && isCreating)} fullWidth={isMobile} hideLabel={isMobile} wrapLabel />}
      onExport={handleExportContext}
      isExporting={contextExport.isExporting}
      exportDisabled={contextExport.isExporting || contextRefresh.preview.isLoading || !canExport}
      {...generateAction}
    />
  );
  return (
    <div className="h-full flex flex-col bg-white">
      <div className="flex-1 flex flex-col md:flex-row min-h-0 overflow-auto">
        <SetupWizardLeftPane
          isNewMode={isNewMode}
          importing={importing}
          onModeChange={isNewMode && !isDemoMode ? updateConfigField(setConfig, 'mode') : undefined}
          modeChangeDisabled={isCreating}
          repository={modeValues.repository}
          repos={repoLoader.repos}
          selectedRepo={repoLoader.selectedRepo}
          selectedBaseBranch={modeValues.selectedBaseBranch}
          configuredBaseBranch={modeValues.configuredBaseBranch}
          onRepoChange={importing && isCreating ? undefined : modeValues.onRepoChange}
          reposLoading={repoLoader.reposLoading}
          baseBranch={config.baseBranch}
          isRepoLoading={modeValues.isRepoLoading}
          branchError={branchError}
          repoError={modeValues.repoError}
          prompt={config.prompt}
          onPromptChange={setPrompt}
          textareaRef={textareaRef}
          autoResize={autoResize}
          onPaste={fileHandling.handlePaste}
          files={config.files}
          localFiles={fileHandling.localFiles}
          draftId={draft?.draft_id}
          onRemoveFile={fileHandling.handleRemoveFile}
          onRemoveLocalFile={fileHandling.handleRemoveLocalFile}
          isUploading={fileHandling.isUploading}
          fileInputRef={fileInputRef}
          onFileInputChange={handleFileInputChange}
          error={error}
          generationError={generationPolling.generationError || (draft?.status === 'failed' ? draft.generation_trace?.error ?? null : null)}
          isGenerating={isGenerating || (importing && isCreating)}
          showGenerationProgress={generationPolling.isGenerating}
          generationTrace={generationPolling.generationTrace}
          onAbort={generationHandlers.handleAbortGeneration}
          hideManualFileSelector={importing}
          manualFiles={config.manualFiles}
          onAddManualFile={handleAddManualFile}
          onRemoveManualFile={handleRemoveManualFile}
          composerFooter={isMobile ? undefined : composerFooter}
        />
        {!importing && !isMobile && <SetupWizardRightPane
          contextLevel={config.contextLevel}
          onContextLevelChange={setContextLevel}
          modelMaxTokens={modelMaxTokens}
          smartSelection={smartSelection}
          isPreviewLoading={contextRefresh.preview.isLoading}
          contextRepositories={config.contextRepositories}
          availableRepos={availableRepos}
          onAddContextRepo={handleAddContextRepo}
          onRemoveContextRepo={handleRemoveContextRepo}
          preview={contextRefresh.preview}
          isContextStale={contextRefresh.isContextStale}
          timeUntilRefresh={contextRefresh.timeUntilRefresh}
          onManualRefresh={promptTrimmed ? handleManualRefresh : undefined}
          isNewMode={isNewMode}
          previewTrace={previewTrace}
          showPreviewProgress={showPreviewProgress}
          onExcludeFile={handleExcludeFile}
        />}
        {/* A phone runs the form edge to edge on the white page: prompt, settings rows, then the files found. */}
        {isMobile && <div data-testid="composer-footer">{composerFooter}</div>}
        {!importing && isMobile && !!smartSelection?.length && (
          <div className="border-b border-slate-100">
            <SmartFileSelection smartSelection={smartSelection} onExcludeFile={handleExcludeFile} />
          </div>
        )}
      </div>
      {isMobile && <MobileGenerateDock {...generateAction} />}
    </div>
  );
};

interface LocationState { initialPrompt?: string; initialRepository?: string; initialBaseBranch?: string; baseBranchPersistenceWarning?: string | null; todoIds?: string[]; }
const ensureArray = <T,>(value: T[] | unknown): T[] => Array.isArray(value) ? value : [];
const updateConfigField = <K extends keyof PlannerConfig>(setConfig: React.Dispatch<React.SetStateAction<PlannerConfig>>, key: K) => (value: PlannerConfig[K]) => setConfig(prev => ({ ...prev, [key]: value }));
const appendConfigArrayValue = <K extends 'contextRepositories' | 'manualFiles' | 'excludedFiles'>(setConfig: React.Dispatch<React.SetStateAction<PlannerConfig>>, key: K) => (value: PlannerConfig[K][number]) => setConfig(prev => ({ ...prev, [key]: [...prev[key], value] }));
interface RepoChangeHandlerParams { draft: PlannerDraft | undefined; config: PlannerConfig; locationTodoIds?: string[]; navigate: ReturnType<typeof useNavigate>; onDraftCreated?: (draftId: string) => void; setError: React.Dispatch<React.SetStateAction<string | null>>; setIsCreating: React.Dispatch<React.SetStateAction<boolean>>; }

function isLatestRepoChange(requestId: number, requestIdRef: React.MutableRefObject<number>) {
  return requestId === requestIdRef.current;
}

function shouldSkipRepoDraftCreation(newRepo: string, resolvedBaseBranch: string, draft: PlannerDraft | undefined, config: PlannerConfig) {
  return newRepo === draft?.repository && resolvedBaseBranch === config.baseBranch;
}

async function resolveRepoBaseBranch(newRepo: string, selection?: RepoSelection) {
  if (selection?.baseBranch) return selection.baseBranch;
  const [owner, repo] = newRepo.split('/');
  if (!owner || !repo) throw new Error('Invalid repository format');
  const repoInfo = await getRepoBranches(owner, repo);
  return repoInfo.defaultBranch;
}

async function persistDraftSetupWarning(draftId: string, config: PlannerConfig, resolvedBaseBranch: string) {
  const draftSetupSnapshot = getDraftSetupSnapshot({ ...config, baseBranch: resolvedBaseBranch });
  try {
    await persistDraftSetupSnapshot(draftId, draftSetupSnapshot);
    return { draftSetupSnapshot, warning: null };
  } catch (err) {
    console.error('Failed to persist draft setup snapshot:', err);
    return {
      draftSetupSnapshot,
      warning: getDraftSetupPersistenceWarning(resolvedBaseBranch)
    };
  }
}

interface RepoChangeExecutionParams { newRepo: string; resolvedBaseBranch: string; config: PlannerConfig; draft: PlannerDraft | undefined; locationTodoIds?: string[]; navigate: ReturnType<typeof useNavigate>; onDraftCreated?: (draftId: string) => void; }

async function createDraftForRepoChange({ newRepo, resolvedBaseBranch, config, draft, locationTodoIds, navigate, onDraftCreated }: RepoChangeExecutionParams) {
  if (shouldSkipRepoDraftCreation(newRepo, resolvedBaseBranch, draft, config)) return false;
  const importing = config.mode === 'import';
  const newDraft = await createDraft(newRepo, importing ? config.prompt : config.prompt.trim() || 'Untitled', {
    todoIds: locationTodoIds, ...(importing && { mode: 'import' as const }),
  });
  const { draftSetupSnapshot, warning: baseBranchPersistenceWarning } = await persistDraftSetupWarning(newDraft.draft_id, config, resolvedBaseBranch);
  onDraftCreated?.(newDraft.draft_id);
  navigate(`/studio/${newDraft.draft_id}`, {
    replace: true,
    state: {
      initialDraft: constructDraftWithPlan(newDraft, draftSetupSnapshot),
      initialRepository: newRepo,
      initialBaseBranch: resolvedBaseBranch,
      baseBranchPersistenceWarning,
      todoIds: locationTodoIds
    }
  });

  return true;
}

function useSetupWizardConfig(draft: PlannerDraft | undefined, locationState: LocationState | undefined, singleTask: boolean) {
  const savedSettings = useMemo(() => getPlannerSettings(), []);
  const draftContextConfig = getDraftContextConfig(draft);
  const initialConfiguredBaseBranch = draftContextConfig?.baseBranch ?? locationState?.initialBaseBranch ?? '';
  const [config, setConfig] = useState<PlannerConfig>(() => ({
    mode: draftContextConfig?.mode,
    prompt: draft?.initial_prompt ?? locationState?.initialPrompt ?? '',
    baseBranch: initialConfiguredBaseBranch,
    granularity: draftContextConfig?.granularity ?? (singleTask ? 'single' : savedSettings.lastGranularity),
    contextLevel: draftContextConfig?.contextLevel ?? savedSettings.lastContextLevel,
    compress: draftContextConfig?.compress ?? false,
    files: ensureArray(draft?.attachments),
    contextRepositories: ensureArray(draftContextConfig?.contextRepositories),
    generationModel: draftContextConfig?.generationModel ?? null,
    manualFiles: ensureArray(draftContextConfig?.manualFiles),
    excludedFiles: ensureArray(draftContextConfig?.excludedFiles)
  }));

  return { config, setConfig, savedSettings, draftContextConfig, initialConfiguredBaseBranch };
}

interface SetupWizardLoadersParams { isNewMode: boolean; draft: PlannerDraft | undefined; locationState: LocationState | undefined; savedSettings: ReturnType<typeof getPlannerSettings>; config: PlannerConfig; setConfig: React.Dispatch<React.SetStateAction<PlannerConfig>>; }

function useSetupWizardLoaders({ isNewMode, draft, locationState, savedSettings, config, setConfig }: SetupWizardLoadersParams, persistPromptOnInitialDraft: boolean, onDraftMetadataPersisted?: (update: PromptPersistedUpdate) => void) {
  const initialRepository = locationState?.initialRepository ?? savedSettings.lastRepository;
  const initialBaseBranch = locationState?.initialBaseBranch ?? savedSettings.lastBaseBranch;
  const repoLoader = useRepositoryLoader(true, initialRepository ?? undefined, initialBaseBranch ?? undefined);
  const newModeBranches = useBranchesLoader(repoLoader.selectedRepo, repoLoader.selectedBaseBranch, setConfig, isNewMode);
  const repoInfo = useRepoInfoLoader(isNewMode, draft, setConfig);
  const agents = useAgentsLoader();
  const importing = config.mode === 'import';
  const availableRepos = useIndexedRepositoriesLoader(importing ? undefined : draft?.repository, importing ? '' : repoLoader.selectedRepo);

  usePlannerSettingsPersistence(
    config,
    draft?.repository,
    getDraftContextConfig(draft)?.baseBranch,
    repoLoader.selectedRepo,
    repoLoader.selectedBaseBranch
  );
  const { flushPrompt } = usePromptPersistence(draft?.draft_id, config.prompt, draft?.initial_prompt, persistPromptOnInitialDraft, onDraftMetadataPersisted, importing);
  useDraftSettingsPersistence(draft?.draft_id, config, draft);

  return { repoLoader, newModeBranches, repoInfo, agents, availableRepos, flushPrompt };
}

function useRepoChangeInEditMode({ draft, config, locationTodoIds, navigate, onDraftCreated, setError, setIsCreating }: RepoChangeHandlerParams) {
  const requestIdRef = useRef(0);

  return useCallback(async (newRepo: string, selection?: RepoSelection) => {
    if (!newRepo) return;
    requestIdRef.current += 1;
    const requestId = requestIdRef.current;
    setIsCreating(true);
    setError(null);
    try {
      const resolvedBaseBranch = await resolveRepoBaseBranch(newRepo, selection);
      if (!isLatestRepoChange(requestId, requestIdRef)) return;
      const didCreateDraft = await createDraftForRepoChange({ newRepo, resolvedBaseBranch, config, draft, locationTodoIds, navigate, onDraftCreated });
      if (!isLatestRepoChange(requestId, requestIdRef)) return;
      if (!didCreateDraft) {
        if (isLatestRepoChange(requestId, requestIdRef)) setIsCreating(false);
      }
    } catch (err) {
      if (!isLatestRepoChange(requestId, requestIdRef)) return;
      setError((err as Error).message || 'Failed to change repository');
      setIsCreating(false);
    }
  }, [config, draft, locationTodoIds, navigate, onDraftCreated, setError, setIsCreating]);
}

export const SetupWizard: React.FC<SetupWizardProps> = ({ draft, onGenerateComplete, onDraftCreated, onDraftCreatedInPlace, onGenerationStarted, onDraftMetadataPersisted }) => {
  const navigate = useNavigate();
  const location = useLocation();
  const locationState = location.state as LocationState | undefined;
  const { addToast } = useToast();
  const isNewMode = !draft;
  const { config, setConfig, savedSettings, initialConfiguredBaseBranch } = useSetupWizardConfig(draft, locationState, new URLSearchParams(location.search).get('mode') === 'task');
  const [isCreating, setIsCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [branchError, setBranchError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  useDraftContextConfigSync(draft, setConfig, Boolean(onDraftCreatedInPlace));
  const { repoLoader, newModeBranches, repoInfo, agents, availableRepos, flushPrompt } = useSetupWizardLoaders({
    isNewMode,
    draft,
    locationState,
    savedSettings,
    config,
    setConfig
  }, Boolean(onDraftCreatedInPlace), onDraftMetadataPersisted);
  const importing = config.mode === 'import';
  const fileHandling = useFileHandling(isNewMode, draft, setConfig, setError, importing);
  const handleGenerateComplete = useCallback(() => {
    addToast({ type: 'success', message: importing ? 'Plan imported successfully' : 'Plan generated successfully' });
    onGenerateComplete();
  }, [addToast, importing, onGenerateComplete]);
  const draftId = draft?.draft_id ?? '';
  const generationPolling = useGenerationPolling({ draftId, onComplete: handleGenerateComplete });
  const contextExport = useContextExport(setError);
  const contextRefresh = useContextRefresh({ draftId: importing ? '' : draftId, config, onBranchError: setBranchError, autoRefresh: false });
  const previewTrace = usePreviewTrace(importing ? undefined : draft, importing ? '' : draftId, contextRefresh.preview.isLoading);
  const setupSnapshot = useMemo(() => getDraftSetupSnapshot(config), [config]);
  const generationHandlers = useGenerationHandlers({ draft, config, branchError, flushPrompt, contextHelpers: { isContextStale: contextRefresh.isContextStale, clearCountdown: contextRefresh.clearCountdown, fetchPreview: contextRefresh.fetchPreview },
    startPolling: generationPolling.startPolling, stopPolling: generationPolling.stopPolling, onGenerationStarted, setError, setGenerationError: generationPolling.setGenerationError });
  const todoIds = locationState?.todoIds;
  const { isAutoCreating, autoCreateError, autoCreateWarning, ensureDraftCreated, uploadPendingLocalFiles } = useAutoDraftCreation({ isNewMode, selectedRepo: repoLoader.selectedRepo, resolvedBaseBranch: config.baseBranch, setupSnapshot, prompt: config.prompt, localFiles: fileHandling.localFiles, onDraftCreated, onDraftCreatedInPlace, navigate, todoIds });
  // Generate shares autosave's single-flight creation so one click cannot persist a second draft
  const handleCreateDraftAndGenerate = useDraftCreation({
    selectedRepo: repoLoader.selectedRepo, config, localFiles: fileHandling.localFiles,
    ensureDraftCreated, uploadPendingLocalFiles, flushPrompt, onGenerationStarted, navigate, setError, setIsCreating
  });
  const autoResize = useAutoResize(textareaRef);
  const handleRepoChangeInEditMode = useRepoChangeInEditMode({ draft, config, locationTodoIds: locationState?.todoIds, navigate, onDraftCreated, setError, setIsCreating });
  const handleFileInputChange = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files?.length) {
      for (const file of Array.from(e.target.files)) {
        const textFile = importing && (!file.type || file.type === 'application/octet-stream') && /\.(txt|md|csv|json|log)$/i.test(file.name)
          ? new File([file], file.name, { type: 'text/plain' })
          : file;
        await fileHandling.handleUpload(textFile);
      }
    }
    if (fileInputRef.current) fileInputRef.current.value = '';
  }, [fileHandling, importing]);
  const handleExportContext = useCallback(() => {
    if (!draft || importing) return;
    contextExport.exportContext({ draftId: draft.draft_id, prompt: config.prompt, baseBranch: config.baseBranch, granularity: config.granularity, contextLevel: config.contextLevel, compress: config.compress, files: config.files });
  }, [contextExport, draft, config, importing]);
  const handleGenerate = useCallback(async () => { await (isNewMode ? handleCreateDraftAndGenerate() : generationHandlers.handleGenerateForExistingDraft()); }, [isNewMode, handleCreateDraftAndGenerate, generationHandlers]);
  const { handleManualRefresh: refreshContext } = contextRefresh;
  const handleManualRefresh = useCallback(async () => {
    // In new mode, persist the draft first and pass its ID directly since the draftId prop has not propagated yet
    const draftIdForPreview = isNewMode ? (await ensureDraftCreated())?.draft_id : draftId;
    if (draftIdForPreview) await refreshContext(draftIdForPreview);
  }, [isNewMode, ensureDraftCreated, draftId, refreshContext]);
  useSetupWizardEffects({ autoResize, prompt: config.prompt, mode: config.mode, generationError: generationPolling.generationError, repoLoadError: repoLoader.loadError, autoCreateError, autoCreateWarning, baseBranchPersistenceWarning: locationState?.baseBranchPersistenceWarning, addToast, setError });
  return (
    <SetupWizardContent
      isNewMode={isNewMode} draft={draft} config={config} setConfig={setConfig}
      repoLoader={repoLoader} newModeBranches={newModeBranches} repoInfo={repoInfo}
      fileHandling={fileHandling} generationPolling={generationPolling} contextExport={contextExport}
      contextRefresh={contextRefresh} generationHandlers={generationHandlers}
      autoResize={autoResize}
      textareaRef={textareaRef} fileInputRef={fileInputRef} error={error} branchError={branchError}
      isCreating={isCreating || isAutoCreating} initialConfiguredBaseBranch={initialConfiguredBaseBranch}
      handleRepoChangeInEditMode={handleRepoChangeInEditMode} handleFileInputChange={handleFileInputChange}
      handleExportContext={handleExportContext} handleGenerate={handleGenerate} handleManualRefresh={handleManualRefresh} agents={agents}
      availableRepos={availableRepos} previewTrace={previewTrace}
    />
  );
};

export default SetupWizard;
