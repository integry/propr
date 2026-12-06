import { formatModelName } from '../../utils/modelDisplay';
import React, { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { ChevronDown, ChevronUp, CheckCircle, AlertCircle } from 'lucide-react';
import { AgentModelPair, PlanIssue } from '../../api/planIssuesApi';
import { PlanTask, type EpicOnComplete, type UltrafixValidationSetting } from '../../api/plannerApi';
import PlanIssueRow from './PlanIssueRow';
import { ListSkeleton } from '../ui/Skeleton';
import SequentialWarningDialog from './SequentialWarningDialog';
import { PlanPreflightPromptDialog } from './PlanPreflightDialog';
import { usePlanIssuesManager, type IssueCreationProgress } from './usePlanIssuesManager';
import { IssueCreationProgressIndicator } from './IssueCreationProgressIndicator';
import { ExecutionOptionsToolbar, TasksBeingCreated } from './PlanIssuesManagerToolbar';
import PlanIntentConfirmationDialog from './PlanIntentConfirmationDialog';
import ExecuteAllBar from './ExecuteAllBar';
import { PlanSpendSection } from './PlanSpendCeilingPanel';
import { issueSpendUsd, usePlanSpendRead, type PlanPauseState } from './planSpend';
import { useExecuteAll } from './useExecuteAll';
import {
  describePlanPrBehavior,
  type PlanNotificationIntent,
} from '../../utils/notificationIntents';

// Phones get one edge-to-edge stream of hairline-separated rows; wider screens keep the bordered matrix.
const ISSUE_LIST_CLASS_NAME = '-mx-4 divide-y divide-slate-100 border-y border-slate-100 md:mx-0 md:rounded-md md:border md:border-slate-200';

interface PlanIssuesManagerProps {
  draftId: string;
  repository: string;
  tasks: PlanTask[];
  onRefresh?: () => void;
  onViewPlanClick?: () => void;
  onIssuesChange?: (issues: PlanIssue[]) => void;
  /** Reports the issue counts (queued, skipped, blocked, in review, running, merged) for the footer. */
  onCountsChange?: (counts: import('./approvedPlanFooterStats').FooterStats) => void;
  refreshKey?: number;
  useEpic?: boolean;
  autoMerge?: boolean;
  runUltrafix?: boolean;
  ultrafixGoal?: number | null;
  ultrafixMaxCycles?: number | null;
  onUseEpicChange?: (value: boolean) => void; epicOnComplete?: EpicOnComplete; onEpicOnCompleteChange?: (value: EpicOnComplete) => void;
  onAutoMergeChange?: (value: boolean) => void;
  onRunUltrafixChange?: (value: boolean) => void;
  onUltrafixGoalChange?: (value: number | null) => void;
  onUltrafixMaxCyclesChange?: (value: number | null) => void;
  /** The plan's Ultrafix validation mode; null: the instance setting. */
  ultrafixValidation?: UltrafixValidationSetting | null;
  onUltrafixValidationChange?: (value: UltrafixValidationSetting | null) => void;
  draftStatus?: string;
  onCreationComplete?: (createdCount: number, failedCount: number) => void;
  /** Reports live issue-creation progress so the surrounding view can summarise and guard it. */
  onCreationProgressChange?: (progress: IssueCreationProgress) => void;
  isSavingExecutionSettings?: boolean;
  isReadOnly?: boolean;
  notificationIntent?: PlanNotificationIntent | null;
  onNotificationIntentConsumed?: () => void;
  /** Reports the pause state read with the spend (a spend-ceiling pause happens on the server). */
  onPauseStateChange?: (pause: PlanPauseState) => void;
}

interface ExecutionIntentDetails {
  issue: PlanIssue | null;
  models?: AgentModelPair[];
  hasSelection: boolean;
  canExecute: boolean;
  selectionSummary: string;
  unavailableReason: string | null;
}

function buildExecutionIntentDetails(options: {
  issue: PlanIssue | null;
  multiMode: boolean;
  selectedModels: AgentModelPair[];
  settingsSaving: boolean;
  readOnly: boolean;
}): ExecutionIntentDetails {
  const models = options.multiMode && options.selectedModels.length > 0
    ? options.selectedModels
    : undefined;
  const hasSelection = Boolean(models?.length || options.issue?.agent_alias);
  let selectionSummary = 'No agent/model selected';
  if (models) {
    selectionSummary = models.map(model => `${model.agent_alias} / ${formatModelName(model.model_name)}`).join(', ');
  } else if (options.issue?.agent_alias) {
    selectionSummary = `${options.issue.agent_alias} / ${options.issue.model_name ? formatModelName(options.issue.model_name) : 'default model'}`;
  }

  let unavailableReason: string | null = null;
  if (!options.issue) {
    unavailableReason = 'There is no eligible pending issue to start. Resolve active or out-of-sequence work first.';
  } else if (!hasSelection) {
    unavailableReason = 'Select an agent/model for the next issue before starting agent work.';
  } else if (options.settingsSaving) {
    unavailableReason = 'Wait for the execution settings to finish saving.';
  }

  return {
    issue: options.issue,
    models,
    hasSelection,
    canExecute: Boolean(options.issue) && hasSelection && !options.settingsSaving && !options.readOnly,
    selectionSummary,
    unavailableReason,
  };
}

// The batch bar follows the created issues, not plan_json: a revised or unparsable plan must not
// leave an epic without any start affordance once the row buttons are hidden.
const BATCH_MIN_ISSUES = 2;
const showRowImplementButton = (useEpic: boolean | undefined, issueCount: number) => !useEpic || issueCount < BATCH_MIN_ISSUES;

/**
 * The server heads a chained batch with the earliest pending issue (by creation order) and lets
 * closed predecessors fall out of the sequence, so the batch must not wait on the first unmerged row.
 */
function findBatchHeadIssue(issues: PlanIssue[]): PlanIssue | null {
  return issues
    .filter(issue => issue.status === 'pending')
    .reduce<PlanIssue | null>((head, issue) => (head === null || issue.id < head.id ? issue : head), null);
}

export const PlanIssuesManager: React.FC<PlanIssuesManagerProps> = ({
  draftId, repository, tasks, onRefresh, onViewPlanClick, onIssuesChange, onCountsChange,
  refreshKey,
  useEpic, autoMerge, runUltrafix, ultrafixGoal, ultrafixMaxCycles,
  onUseEpicChange, onAutoMergeChange, epicOnComplete, onEpicOnCompleteChange, onRunUltrafixChange, onUltrafixGoalChange, onUltrafixMaxCyclesChange,
  ultrafixValidation, onUltrafixValidationChange,
  draftStatus, onCreationComplete, onCreationProgressChange,
  isSavingExecutionSettings = false,
  isReadOnly = false,
  notificationIntent = null,
  onNotificationIntentConsumed,
  onPauseStateChange,
}) => {
  const [showMerged, setShowMerged] = useState(false);

  const [showSequenceWarning, setShowSequenceWarning] = useState(false);
  const [pendingImplementIssue, setPendingImplementIssue] = useState<number | null>(null);
  const [pendingImplementModels, setPendingImplementModels] = useState<AgentModelPair[] | undefined>(undefined);
  const [showExecutionIntentDialog, setShowExecutionIntentDialog] = useState(false);
  const hasInitializedMergedView = useRef(false);

  const {
    issues, agents, loading, error, clearError, implementingIssue,
    queuedIssueNumbers, queueingRemaining, handleQueueRemaining, chainExecution,
    queueRowProps, issueCounts,
    issueTitles, issueTaskMap, activeIssues, mergedIssues,
    pendingCount, firstPendingIssueNumber,
    globalAgent, globalModel, globalIsMulti, globalSelectedModels, applyingGlobal,
    issueMultiModeMap, issueSelectedModelsMap,
    issueCreationProgress, resetIssueCreationProgress,
    handleImplementIssue, handleGlobalAgentChange, handleGlobalModelChange,
    handleGlobalMultiToggle, handleGlobalMultiModelChange, handleApplyToAll,
    handleAgentChange, handleModelChange,
    handleIssueMultiToggle, handleIssueMultiModelChange,
    handleRefresh, getUnmergedIssuesBefore, preflightPrompt,
  } = usePlanIssuesManager({ draftId, tasks, onRefresh, useEpic, autoMerge, draftStatus, onCreationComplete });

  useEffect(() => { onCreationProgressChange?.(issueCreationProgress); }, [issueCreationProgress, onCreationProgressChange]);
  const spendRead = usePlanSpendRead(draftId, issues, refreshKey, onPauseStateChange);
  const { spend } = spendRead;

  const handleImplementWithWarning = useCallback((issueNumber: number, models?: AgentModelPair[]) => {
    if (isReadOnly) return;
    setPendingImplementIssue(issueNumber);
    setPendingImplementModels(models);
    setShowSequenceWarning(true);
  }, [isReadOnly]);

  const handleCloseWarning = useCallback(() => { setShowSequenceWarning(false); setPendingImplementIssue(null); setPendingImplementModels(undefined); }, []);

  const handleProceedAnyway = useCallback(async () => {
    if (isReadOnly) return;
    if (pendingImplementIssue !== null) {
      setShowSequenceWarning(false);
      await handleImplementIssue(pendingImplementIssue, pendingImplementModels);
      setPendingImplementIssue(null);
      setPendingImplementModels(undefined);
    }
  }, [isReadOnly, pendingImplementIssue, pendingImplementModels, handleImplementIssue]);

  const warningUnmergedIssues = useMemo(() => {
    if (pendingImplementIssue === null) return [];
    return getUnmergedIssuesBefore(pendingImplementIssue);
  }, [pendingImplementIssue, getUnmergedIssuesBefore]);

  useEffect(() => { onIssuesChange?.(issues); }, [issues, onIssuesChange]);
  useEffect(() => { onCountsChange?.(issueCounts); }, [issueCounts, onCountsChange]);

  useEffect(() => {
    if (refreshKey !== undefined && refreshKey > 0) handleRefresh();
  }, [refreshKey, handleRefresh]);

  useEffect(() => {
    if (!loading && issues.length > 0 && !hasInitializedMergedView.current) {
      hasInitializedMergedView.current = true;
      if (activeIssues.length === 0 && mergedIssues.length > 0) setShowMerged(true);
    }
  }, [loading, issues.length, activeIssues.length, mergedIssues.length]);

  const intentIssue = useMemo(
    () => activeIssues.find(issue => issue.status === 'pending' && issue.issue_number === firstPendingIssueNumber) ?? null,
    [activeIssues, firstPendingIssueNumber],
  );
  const executionIntent = useMemo(() => buildExecutionIntentDetails({
    issue: intentIssue,
    multiMode: intentIssue ? Boolean(issueMultiModeMap[intentIssue.issue_number]) : false,
    selectedModels: intentIssue ? issueSelectedModelsMap[intentIssue.issue_number] ?? [] : [],
    settingsSaving: isSavingExecutionSettings,
    readOnly: isReadOnly,
  }), [intentIssue, isReadOnly, isSavingExecutionSettings, issueMultiModeMap, issueSelectedModelsMap]);

  const batchHeadIssue = useMemo(() => findBatchHeadIssue(activeIssues), [activeIssues]);
  const batchIntent = useMemo(() => buildExecutionIntentDetails({
    issue: batchHeadIssue,
    multiMode: batchHeadIssue ? Boolean(issueMultiModeMap[batchHeadIssue.issue_number]) : false,
    selectedModels: batchHeadIssue ? issueSelectedModelsMap[batchHeadIssue.issue_number] ?? [] : [],
    settingsSaving: isSavingExecutionSettings,
    readOnly: isReadOnly,
  }), [batchHeadIssue, isReadOnly, isSavingExecutionSettings, issueMultiModeMap, issueSelectedModelsMap]);

  useEffect(() => {
    if (loading || notificationIntent !== 'approve_execute') return;
    setShowExecutionIntentDialog(true);
    onNotificationIntentConsumed?.();
  }, [loading, notificationIntent, onNotificationIntentConsumed]);

  const { hasInFlightIssues, handleExecuteAll, batchLocked, batchBusy } = useExecuteAll({
    issues, executionIntent: batchIntent, isReadOnly, isSavingExecutionSettings, implementingIssue, queueingRemaining,
    handleImplementIssue, handleQueueRemaining,
  });

  const issueCount = activeIssues.length + mergedIssues.length;
  // The toolbar selection starts at the catalog default and is what "Reset to default" restores.
  const planDefaultSelection = useMemo(
    () => ({ agentAlias: globalAgent, modelName: globalModel }),
    [globalAgent, globalModel],
  );

  const handleConfirmExecutionIntent = useCallback(() => {
    if (!executionIntent.canExecute || !executionIntent.issue) return;
    setShowExecutionIntentDialog(false);
    void handleImplementIssue(executionIntent.issue.issue_number, executionIntent.models);
  }, [executionIntent, handleImplementIssue]);

  const executionIntentDialog = (
    <PlanIntentConfirmationDialog
      isOpen={showExecutionIntentDialog}
      mode="execute"
      repository={repository}
      issueCount={issues.length}
      agentModelSelection={executionIntent.selectionSummary}
      prBehavior={describePlanPrBehavior(useEpic, autoMerge)}
      isLoading={implementingIssue !== null}
      confirmDisabled={!executionIntent.canExecute || implementingIssue !== null}
      readOnly={isReadOnly}
      unavailableReason={executionIntent.unavailableReason}
      onClose={() => { if (implementingIssue === null) setShowExecutionIntentDialog(false); }}
      onConfirm={handleConfirmExecutionIntent}
    />
  );

  if (loading) {
    return (
      <ListSkeleton rows={4} layout="row" label="Loading issues…" className="py-3" data-testid="plan-issues-skeleton" />
    );
  }

  // Show empty state only if no issues AND not currently creating
  if (issues.length === 0 && issueCreationProgress.status === 'idle') {
    return (
      <>
        <div className="text-center py-8 text-gray-500">
          <AlertCircle className="mx-auto mb-2 text-gray-400" size={24} />
          <p>No issues found for this plan.</p>
          {onViewPlanClick && (
            <button
              onClick={onViewPlanClick}
              className="inline-flex items-center gap-1.5 mt-4 px-3 py-1.5 text-sm font-medium rounded-md bg-white text-gray-900 shadow-sm border border-gray-200 hover:bg-gray-50 transition-colors"
            >
              <CheckCircle size={14} />
              View Plan
            </button>
          )}
        </div>
        {executionIntentDialog}
      </>
    );
  }

  return (
    <div className="space-y-4">
      {error && (
        <div className="flex items-center gap-2 p-3 bg-red-50 text-red-700 text-sm rounded-lg border border-red-200">
          <AlertCircle size={16} />
          {error}
          <button onClick={clearError} className="ml-auto text-red-500 hover:text-red-700">Dismiss</button>
        </div>
      )}
      <AnimatePresence>
        {issueCreationProgress.status !== 'idle' && (
          <IssueCreationProgressIndicator
            progress={issueCreationProgress}
            onDismiss={issueCreationProgress.status !== 'in_progress' ? resetIssueCreationProgress : undefined}
          />
        )}
      </AnimatePresence>
      {issues.length === 0 && issueCreationProgress.status === 'in_progress' && (
        <TasksBeingCreated tasks={tasks} issueCreationProgress={issueCreationProgress} />
      )}
      {pendingCount > 0 && (
        <ExecutionOptionsToolbar
          agents={agents}
          globalAgent={globalAgent}
          globalModel={globalModel}
          globalIsMulti={globalIsMulti}
          globalSelectedModels={globalSelectedModels}
          applyingGlobal={applyingGlobal}
          handleGlobalAgentChange={handleGlobalAgentChange}
          handleGlobalModelChange={handleGlobalModelChange}
          handleGlobalMultiToggle={handleGlobalMultiToggle}
          handleGlobalMultiModelChange={handleGlobalMultiModelChange}
          handleApplyToAll={handleApplyToAll}
          autoMerge={autoMerge}
          onAutoMergeChange={onAutoMergeChange}
          useEpic={useEpic}
          onUseEpicChange={onUseEpicChange} epicOnComplete={epicOnComplete} onEpicOnCompleteChange={onEpicOnCompleteChange}
          runUltrafix={runUltrafix}
          onRunUltrafixChange={onRunUltrafixChange}
          ultrafixGoal={ultrafixGoal}
          onUltrafixGoalChange={onUltrafixGoalChange}
          ultrafixMaxCycles={ultrafixMaxCycles}
          onUltrafixMaxCyclesChange={onUltrafixMaxCyclesChange}
          ultrafixValidation={ultrafixValidation}
          onUltrafixValidationChange={onUltrafixValidationChange}
          tasks={tasks}
          disableImplementation={isSavingExecutionSettings || isReadOnly}
        />
      )}
      <PlanSpendSection draftId={draftId} read={spendRead} isReadOnly={isReadOnly} />
      {activeIssues.length > 0 && (
        <div className={ISSUE_LIST_CLASS_NAME} data-testid="plan-execution-matrix">
          {activeIssues.map(issue => (
            <PlanIssueRow
              key={issue.id}
              issue={issue}
              issueTitle={issueTitles[issue.issue_number]}
              agents={agents}
              onImplement={handleImplementIssue}
              onAgentChange={handleAgentChange}
              onModelChange={handleModelChange}
              implementing={implementingIssue === issue.issue_number}
              disableImplementation={isSavingExecutionSettings || isReadOnly}
              isFirstPending={issue.status === 'pending' && (!chainExecution || issue.issue_number === firstPendingIssueNumber)}
              isQueued={queuedIssueNumbers.has(issue.issue_number)}
              defaultSelection={planDefaultSelection}
              showImplementButton={showRowImplementButton(useEpic, issueCount) && !queuedIssueNumbers.has(issue.issue_number)}
              implementButtonLabel={useEpic ? 'Implement Epic' : 'Implement'}
              onImplementWithWarning={handleImplementWithWarning}
              inheritedIsMulti={issueMultiModeMap[issue.issue_number]}
              inheritedSelectedModels={issueSelectedModelsMap[issue.issue_number]}
              onMultiToggle={(isMulti) => handleIssueMultiToggle(issue.issue_number, isMulti)}
              onMultiModelChange={(models) => handleIssueMultiModelChange(issue.issue_number, models)}
              task={issueTaskMap[issue.issue_number]}
              draftId={draftId}
              spendUsd={issueSpendUsd(spend, issue.issue_number)}
              {...queueRowProps(issue, isReadOnly)}
            />
          ))}
        </div>
      )}
      <ExecuteAllBar
        remainingCount={pendingCount - queuedIssueNumbers.size}
        queuedCount={issueCounts.queued} skippedCount={issueCounts.skipped} blockedCount={issueCounts.blocked}
        taskCount={issueCount}
        useEpic={useEpic}
        autoMerge={autoMerge}
        hasRunningIssues={hasInFlightIssues}
        canExecute={batchIntent.canExecute}
        readOnly={isReadOnly}
        locked={batchLocked}
        unavailableReason={batchIntent.unavailableReason}
        executing={batchBusy}
        onExecuteAll={handleExecuteAll}
      />
      {mergedIssues.length > 0 && (
        <div className="border-t border-gray-200 pt-4 mt-4">
          <button
            onClick={() => setShowMerged(!showMerged)}
            className="flex items-center gap-2 text-sm font-medium text-gray-600 hover:text-gray-800 transition-colors"
          >
            <CheckCircle size={16} className="text-slate-400" />
            <span>Completed Issues ({mergedIssues.length})</span>
            {showMerged ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
          </button>

          <AnimatePresence>
            {showMerged && (
              <motion.div
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: 'auto' }}
                exit={{ opacity: 0, height: 0 }}
                transition={{ duration: 0.2 }}
                className={`mt-3 overflow-hidden ${ISSUE_LIST_CLASS_NAME}`}
              >
                {mergedIssues.map(issue => (
                  <PlanIssueRow
                    key={issue.id}
                    issue={issue}
                    issueTitle={issueTitles[issue.issue_number]}
                    agents={agents}
                    onImplement={handleImplementIssue}
                    onAgentChange={handleAgentChange}
                    onModelChange={handleModelChange}
                    implementing={false}
                    disableImplementation={isSavingExecutionSettings || isReadOnly}
                    task={issueTaskMap[issue.issue_number]}
                    draftId={draftId}
                    spendUsd={issueSpendUsd(spend, issue.issue_number)}
                    {...queueRowProps(issue, isReadOnly)}
                  />
                ))}
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      )}

      <SequentialWarningDialog
        isOpen={showSequenceWarning}
        onClose={handleCloseWarning}
        onProceed={handleProceedAnyway}
        unmergedIssues={warningUnmergedIssues}
      />
      <PlanPreflightPromptDialog prompt={preflightPrompt} />
      {executionIntentDialog}
    </div>
  );
};

export default PlanIssuesManager;
