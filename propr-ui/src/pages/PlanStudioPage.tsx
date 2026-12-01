import React, { useState, useCallback, useEffect, useMemo } from 'react';
import { useParams, useLocation, useNavigate } from 'react-router-dom';
import { motion } from 'framer-motion';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { NOT_FOUND_TITLE, NotFound } from '../components/NotFound';
import { isNotFoundMessage } from '../utils/notFound';
import { replaceUiPathInPlace } from '../config/runtimeMode';
import { useHistoryEntryOwnership } from '../hooks/useHistoryEntryOwnership';
import { useDraft } from '../hooks/useDraft';
import { useGenerationPolling } from '../hooks/useGenerationPolling';
import SetupWizard from '../components/TaskPlanner/SetupWizard';
import PlanEditor from '../components/TaskPlanner/PlanEditor';
import ApprovedPlanView from '../components/TaskPlanner/ApprovedPlanView';
import { GenerationProgress } from '../components/TaskPlanner/GenerationProgress';
import { GenerationTelemetry } from '../components/TaskPlanner/GenerationTelemetry';
import { getDraftContextConfig } from '../components/TaskPlanner/setupWizardDraftConfig';
import { StudioPhaseSwitcher } from '../components/TaskPlanner/StudioStepper';
import { StudioStageContext, type StudioStage } from '../components/TaskPlanner/studioStageContext';
import { PlannerDraft, DraftWithPlan } from '../api/plannerApi';
import { getDraftDisplayName } from '../components/TaskPlanner/planDisplayName';
import type { PromptPersistedUpdate } from '../components/TaskPlanner/setupWizardHooks';
import {
  parsePlanNotificationIntent,
  removeNotificationIntent,
  type PlanNotificationIntent,
} from '../utils/notificationIntents';

interface LocationState {
  initialDraft?: DraftWithPlan;
  initialBaseBranch?: string;
}

interface PlanStudioPageProps {
  isNew?: boolean;
}

const getStageFromStatus = (status: string | undefined): StudioStage => {
  if (!status) return 'draft';

  switch (status) {
    case 'draft':
    case 'generating':
      return 'draft';
    case 'review':
    case 'refining':
      return 'review';
    case 'approved':
    case 'executed':
    case 'executing':
    case 'pr_created':
    case 'merged':
      return 'execute';
    case 'failed':
      return 'draft';
    default:
      return 'draft';
  }
};

const getTaskTitle = (draft: PlannerDraft): string => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const draftAny = draft as any;
  return draftAny?.task_title || draftAny?.title || getDraftDisplayName(draftAny, 'Untitled Task');
};

const LoadingView: React.FC<{ isNew: boolean }> = ({ isNew }) => (
  <div className="flex items-center justify-center min-h-[400px]">
    <div className="text-center">
      <div className="animate-spin h-8 w-8 border-4 border-indigo-600 border-t-transparent rounded-full mx-auto mb-4" />
      <p className="text-gray-600">{isNew ? 'Creating new plan...' : 'Loading draft...'}</p>
    </div>
  </div>
);

/**
 * A plan id that does not exist, or is not a valid id at all, is not found;
 * any other failed read says what went wrong. Both lead back to Plans.
 */
const ErrorView: React.FC<{ error: string | null; notFound: boolean }> = ({ error, notFound }) => (
  <NotFound
    title={notFound ? 'Plan not found' : 'Couldn’t load this plan'}
    message={notFound ? 'This plan does not exist, or it has been deleted.' : error || 'The plan could not be read.'}
    backTo="/plans" backLabel="Back to plans" setsDocumentTitle={false}
  />
);

/**
 * Page frame for every studio phase. The phases sit in each view's own title row (see
 * StudioPhaseSwitcher) at every width, so there is no separate stepper band.
 */
const StudioShell: React.FC<{ currentStage: StudioStage; intro?: React.ReactNode; children: React.ReactNode }> = ({ currentStage, intro, children }) => (
  <StudioStageContext.Provider value={currentStage}>
    <div className="planner-studio-viewport flex flex-col">
      {intro && <div className="bg-gray-100 px-4 py-2 md:px-6 md:py-3 border-b border-gray-300">{intro}</div>}

      {/* Scrollable Canvas */}
      <div className="flex-1 overflow-auto bg-white">
        {children}
      </div>
    </div>
  </StudioStageContext.Provider>
);

const GeneratingView: React.FC<{ currentStage: StudioStage; draft: PlannerDraft; onRefetch: () => void }> = ({ currentStage, draft, onRefetch }) => {
  const { generationTrace, generationError, startPolling, stopPolling } = useGenerationPolling({
    draftId: draft.draft_id,
    onComplete: onRefetch,
  });

  const importing = getDraftContextConfig(draft)?.mode === 'import';
  useEffect(() => {
    if (importing) startPolling(draft.generation_trace?.runId, 'import');
    else startPolling(draft.generation_trace?.runId);
    return () => stopPolling();
  }, [draft.generation_trace?.runId, importing, startPolling, stopPolling]);

  useEffect(() => {
    if (importing && generationError) onRefetch();
  }, [generationError, importing, onRefetch]);

  // Use the trace from the hook if available, otherwise fall back to draft's trace
  const displayTrace = generationTrace || draft.generation_trace;
  const taskTitle = getTaskTitle(draft);

  return (
    <StudioShell currentStage={currentStage}>
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        className="h-full flex flex-col"
      >
        <div className="flex items-center justify-between gap-2 px-4 md:px-6 py-3 border-b border-gray-100">
          <div className="flex items-center gap-2 md:gap-4 min-w-0">
            <div className="text-sm text-gray-500 truncate max-w-md">{taskTitle}</div>
            <span className="px-2 py-1 rounded text-xs font-medium bg-yellow-100 text-yellow-700 flex items-center gap-1 flex-shrink-0">
              <motion.span
                animate={{ opacity: [1, 0.5, 1] }}
                transition={{ duration: 1.5, repeat: Infinity }}
                className="w-2 h-2 bg-yellow-500 rounded-full"
              />
              {importing ? 'Importing' : 'Generating'}
            </span>
          </div>
          <StudioPhaseSwitcher />
        </div>

        <div className="flex min-h-0 flex-1 flex-col px-4 py-4 md:px-6">
          <GenerationProgress trace={displayTrace} hideCompletedSteps={false} />
          {/* The scan takes minutes; the rest of the canvas shows what it is finding as it goes. */}
          {!importing && <GenerationTelemetry trace={displayTrace} preview={getDraftContextConfig(draft)?.lastPreview} className="mt-4 md:min-h-[240px] md:flex-1" />}
        </div>
      </motion.div>
    </StudioShell>
  );
};

interface IntentAwareViewProps {
  notificationIntent: PlanNotificationIntent | null;
  onNotificationIntentConsumed: () => void;
}

const ApprovedView: React.FC<{
  currentStage: StudioStage;
  draft: DraftWithPlan;
  onRefetch: () => void;
} & IntentAwareViewProps> = ({
  currentStage,
  draft,
  onRefetch,
  notificationIntent,
  onNotificationIntentConsumed,
}) => (
  <StudioShell currentStage={currentStage}>
    <ApprovedPlanView
      draft={draft}
      onRefetch={onRefetch}
      notificationIntent={notificationIntent}
      onNotificationIntentConsumed={onNotificationIntentConsumed}
    />
  </StudioShell>
);

const ReviewView: React.FC<{
  currentStage: StudioStage;
  draft: DraftWithPlan;
  onRefetch: () => void;
} & IntentAwareViewProps> = ({
  currentStage,
  draft,
  onRefetch,
  notificationIntent,
  onNotificationIntentConsumed,
}) => (
  <StudioShell currentStage={currentStage}>
    <PlanEditor
      draft={draft}
      originalPrompt={draft.initial_prompt}
      onFinalize={onRefetch}
      onBackToSetup={onRefetch}
      notificationIntent={notificationIntent}
      onNotificationIntentConsumed={onNotificationIntentConsumed}
    />
  </StudioShell>
);

const DraftView: React.FC<{ currentStage: StudioStage; draft: PlannerDraft; onRefetch: () => void; onGenerationStarted: (runId: string, draftId: string, snapshot?: PlannerDraft) => void; onDraftMetadataPersisted?: (update: PromptPersistedUpdate) => void }> = ({ currentStage, draft, onRefetch, onGenerationStarted, onDraftMetadataPersisted }) => (
  <StudioShell currentStage={currentStage}>
    <SetupWizard
      draft={draft}
      onGenerateComplete={onRefetch}
      onGenerationStarted={onGenerationStarted}
      onDraftMetadataPersisted={onDraftMetadataPersisted}
    />
  </StudioShell>
);

const getNewDraftTitle = (search: string): string =>
  new URLSearchParams(search).get('mode') === 'task' ? 'New Task' : 'New Plan';

const getDocumentTitle = (draft: PlannerDraft | null): string => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const draftAny = draft as any;
  return getDraftDisplayName(draftAny, draftAny?.task_title || draft?.repository || 'Plans');
};

/**
 * A draft that the read did not return (no error) or that the API does not
 * know (including an id that is not a valid UUID) is not found.
 */
const isDraftNotFound = (loading: boolean, draft: PlannerDraft | null, error: string | null): boolean =>
  !loading && !draft && (!error || isNotFoundMessage(error));

type StudioTitleInput = { isNew: boolean; search: string; loading: boolean; error: string | null } &
  Record<'inPlaceDraft' | 'titleDraft' | 'draft', PlannerDraft | null>;
const getStudioDocumentTitle = ({ isNew, inPlaceDraft, search, titleDraft, loading, draft, error }: StudioTitleInput): string => {
  if (isNew) return inPlaceDraft ? getDocumentTitle(titleDraft) : getNewDraftTitle(search);
  return isDraftNotFound(loading, draft, error) ? NOT_FOUND_TITLE : getDocumentTitle(titleDraft);
};

const isApprovedStatus = (status: string | undefined): boolean => {
  return status === 'approved' || status === 'executed' || status === 'executing' || status === 'pr_created' || status === 'merged';
};

const isReviewStatus = (status: string | undefined): boolean => {
  return status === 'review' || status === 'refining';
};

const isDraftStatus = (status: string | undefined): boolean => {
  return !status || status === 'draft' || status === 'failed';
};

const isGeneratingStatus = (status: string | undefined): boolean => {
  return status === 'generating';
};

// New Draft View - for /studio/new route
// Now accepts optional draft and callbacks to support seamless auto-save without navigation
const NewDraftView: React.FC<{
  singleTask?: boolean;
  draft?: PlannerDraft;
  onDraftCreated?: (draft: PlannerDraft) => void;
  onRefetch?: () => void;
  onGenerationStarted?: (runId: string, draftId: string, snapshot?: PlannerDraft) => void;
  onDraftMetadataPersisted?: (update: PromptPersistedUpdate) => void;
}> = ({ draft, onDraftCreated, onRefetch, onGenerationStarted, onDraftMetadataPersisted, singleTask }) => (
  <StudioShell
    currentStage="draft"
    intro={singleTask && <div><h1 className="text-lg font-semibold">New Task</h1><p className="text-sm text-slate-600">Describe one task, review the generated plan, then create and run its issue.</p></div>}
  >
    <SetupWizard
      draft={draft}
      onGenerateComplete={onRefetch || (() => {})}
      onDraftCreatedInPlace={onDraftCreated}
      onGenerationStarted={onGenerationStarted}
      onDraftMetadataPersisted={onDraftMetadataPersisted}
    />
  </StudioShell>
);

interface DraftViewOptions extends IntentAwareViewProps {
  draft: PlannerDraft;
  currentStage: StudioStage;
  refetch: () => void;
  onGenerationStarted: (runId: string, draftId: string, snapshot?: PlannerDraft) => void;
  onDraftMetadataPersisted: (update: PromptPersistedUpdate) => void;
}

// Helper to render the appropriate view based on draft status
const renderDraftView = ({
  draft,
  currentStage,
  refetch,
  onGenerationStarted,
  onDraftMetadataPersisted,
  notificationIntent,
  onNotificationIntentConsumed,
}: DraftViewOptions): React.ReactElement => {
  if (isGeneratingStatus(draft.status)) {
    return <GeneratingView currentStage={currentStage} draft={draft} onRefetch={refetch} />;
  }

  if (isApprovedStatus(draft.status)) {
    return (
      <ApprovedView
        currentStage={currentStage}
        draft={draft as DraftWithPlan}
        onRefetch={refetch}
        notificationIntent={notificationIntent}
        onNotificationIntentConsumed={onNotificationIntentConsumed}
      />
    );
  }

  if (isReviewStatus(draft.status)) {
    return (
      <ReviewView
        currentStage={currentStage}
        draft={draft as DraftWithPlan}
        onRefetch={refetch}
        notificationIntent={notificationIntent}
        onNotificationIntentConsumed={onNotificationIntentConsumed}
      />
    );
  }

  return <DraftView currentStage={currentStage} draft={draft} onRefetch={refetch} onGenerationStarted={onGenerationStarted} onDraftMetadataPersisted={onDraftMetadataPersisted} />;
};

interface StudioIntentRouting {
  draftId?: string;
  pathname: string;
  search: string;
  hash: string;
  state: unknown;
  navigate: ReturnType<typeof useNavigate>;
}

function useStudioNotificationIntent({
  draftId,
  pathname,
  search,
  hash,
  state,
  navigate,
}: StudioIntentRouting): [
  { draftId: string; value: PlanNotificationIntent } | null,
  () => void,
] {
  const [notificationIntent, setNotificationIntent] = useState<{
    draftId: string;
    value: PlanNotificationIntent;
  } | null>(null);

  useEffect(() => {
    const parsed = parsePlanNotificationIntent(search);
    if (!parsed || !draftId) return;
    setNotificationIntent({ draftId, value: parsed });
    navigate({ pathname, search: removeNotificationIntent(search), hash }, {
      replace: true,
      state,
    });
  }, [draftId, hash, navigate, pathname, search, state]);

  const consume = useCallback(() => setNotificationIntent(null), []);
  return [notificationIntent, consume];
}

function intentForDraft(
  pending: { draftId: string; value: PlanNotificationIntent } | null,
  draftId: string,
): PlanNotificationIntent | null {
  return pending?.draftId === draftId ? pending.value : null;
}

const PlanStudioPage: React.FC<PlanStudioPageProps> = ({ isNew = false }) => {
  const { draftId } = useParams<{ draftId: string }>();
  const location = useLocation();
  const navigate = useNavigate();
  const locationState = location.state as LocationState | undefined;
  const initialDraft = locationState?.initialDraft;
  const [notificationIntent, handleNotificationIntentConsumed] = useStudioNotificationIntent({
    draftId,
    pathname: location.pathname,
    search: location.search,
    hash: location.hash,
    state: location.state,
    navigate,
  });

  // For /studio/new: track draft created in-place (without navigation)
  const [inPlaceDraft, setInPlaceDraft] = useState<PlannerDraft | null>(null);
  // Latest prompt metadata persisted by the setup wizard, used for the page title only
  const [metadataOverride, setMetadataOverride] = useState<PromptPersistedUpdate | null>(null);

  // Reset in-place draft when navigation occurs (detected via location.key change)
  // This ensures stale state doesn't persist when navigating between plans
  useEffect(() => {
    setInPlaceDraft(null);
    setMetadataOverride(null);
  }, [location.key]);

  const handleDraftMetadataPersisted = useCallback((update: PromptPersistedUpdate) => {
    setMetadataOverride(update);
  }, []);

  // The override only refreshes the title. It is deliberately not merged into the draft
  // passed to SetupWizard: changing initial_prompt there resets the debounced prompt save
  // and would drop the user's latest keystrokes.
  const applyMetadataOverride = useCallback((source: PlannerDraft | null): PlannerDraft | null => {
    if (!source || !metadataOverride) return source;
    if (metadataOverride.draftId !== source.draft_id || !isDraftStatus(source.status)) return source;
    return { ...source, initial_prompt: metadataOverride.initial_prompt, name: metadataOverride.name } as PlannerDraft;
  }, [metadataOverride]);

  // Handle draft created in-place (auto-save in new mode)
  // This updates the URL without navigation, preserving focus and avoiding flicker
  // A creation that resolves after the user left must not rewrite the entry they are on now.
  const claimHistoryEntry = useHistoryEntryOwnership();
  // Re-claimed per router entry: NewDraftView remounts on location.key, starting a new creation.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const isStillOnEntry = useMemo(() => claimHistoryEntry(), [claimHistoryEntry, location.key]);
  const handleDraftCreatedInPlace = useCallback((draft: PlannerDraft) => {
    if (!isStillOnEntry()) return;
    setInPlaceDraft(draft);
    // Update URL without triggering navigation - this keeps the component mounted
    replaceUiPathInPlace(`/studio/${draft.draft_id}`);
  }, [isStillOnEntry]);

  // Determine the effective draft ID for useDraft
  // When in new mode with an in-place draft, use that draft's ID
  const effectiveDraftId = isNew
    ? (inPlaceDraft?.draft_id || '')
    : (draftId || '');

  const { draft, loading, error, refetch, activateGenerationRun } = useDraft(
    effectiveDraftId,
    { initialData: isNew ? inPlaceDraft : initialDraft }
  );

  // Prefer the refetched draft over the one-time in-place snapshot so a server-side
  // (LLM-generated) name shows up as soon as it is fetched.
  const titleDraft = applyMetadataOverride(draft || inPlaceDraft);

  useDocumentTitle(getStudioDocumentTitle({ isNew, inPlaceDraft, search: location.search, titleDraft, loading, draft, error }));

  // Determine effective draft and status for rendering decisions
  // After refetch, 'draft' from useDraft contains the latest status
  const effectiveDraft = draft || inPlaceDraft;
  const currentStage = getStageFromStatus(effectiveDraft?.status);

  // Show the new draft setup page for /studio/new
  // Stay in setup view only while status is 'draft' - transition when plan is generated
  // Check effectiveDraft status to allow auto-transition after plan generation completes
  if (isNew && (!effectiveDraft || isDraftStatus(effectiveDraft.status))) {
    return (
      <NewDraftView
        key={location.key}
        singleTask={new URLSearchParams(location.search).get('mode') === 'task'}
        draft={inPlaceDraft || undefined}
        onDraftCreated={handleDraftCreatedInPlace}
        onRefetch={refetch}
        onGenerationStarted={activateGenerationRun}
        onDraftMetadataPersisted={handleDraftMetadataPersisted}
      />
    );
  }

  if (loading) {
    return <LoadingView isNew={false} />;
  }

  if (error || !draft) {
    return <ErrorView error={error} notFound={isDraftNotFound(false, null, error)} />;
  }

  const activeNotificationIntent = intentForDraft(notificationIntent, draft.draft_id);

  return renderDraftView({
    draft,
    currentStage,
    refetch,
    onGenerationStarted: activateGenerationRun,
    onDraftMetadataPersisted: handleDraftMetadataPersisted,
    notificationIntent: activeNotificationIntent,
    onNotificationIntentConsumed: handleNotificationIntentConsumed,
  });
};

export default PlanStudioPage;
