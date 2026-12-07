import React, { useState, useMemo, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { motion } from 'framer-motion';
import { DraftWithPlan, deleteDraft } from '../../api/proprApi';
import DeletePlanDialog from './DeletePlanDialog';
import RevisePlanDialog from './RevisePlanDialog';
import PlanIssuesManager from './PlanIssuesManager';
import { PlanPrerequisitesPanel } from './PlanPrerequisitesPanel';
import { getDraftDisplayName } from './planDisplayName';
import { ApprovedPlanHeader } from './ApprovedPlanHeader';
import { PlanTask, reviseDraft, pauseDraft, resumeDraft, updateExecutionSettings, type EpicOnComplete, type UltrafixValidationSetting } from '../../api/plannerApi';
import { PlanIssue } from '../../api/planIssuesApi';
import { PlanFooterStats } from './ApprovedPlanFooter';
import { buildFooterStats, buildCreationFooterStats, type FooterStats } from './approvedPlanFooterStats';
import { IDLE_PROGRESS, type IssueCreationProgress } from './planIssuesManagerUtils';
import { useToast } from '../ui/useToast';
import { useDemoMode } from '../../contexts/DemoModeContext';
import type { PlanNotificationIntent } from '../../utils/notificationIntents';
import type { PlanPauseState } from './planSpend';

interface ApprovedPlanViewProps {
  draft: DraftWithPlan;
  onRefetch?: () => void;
  notificationIntent?: PlanNotificationIntent | null;
  onNotificationIntentConsumed?: () => void;
}
function parsePlanTasks(planJson: DraftWithPlan['plan_json']): PlanTask[] {
  if (typeof planJson === 'string') {
    try {
      const parsed = JSON.parse(planJson);
      return Array.isArray(parsed) ? parsed : [];
    } catch { return []; }
  }
  return Array.isArray(planJson) ? planJson : [];
}

/** The plan's stored execution settings, with the defaults for any it has not set. */
function initialExecutionSettings(config: DraftWithPlan['context_config']) {
  return {
    useEpic: config?.useEpic ?? false,
    autoMerge: config?.autoMerge ?? false,
    runUltrafix: config?.runUltrafix ?? false,
    ultrafixGoal: config?.ultrafixGoal ?? null,
    ultrafixMaxCycles: config?.ultrafixMaxCycles ?? null,
    ultrafixValidation: config?.ultrafixValidation ?? null,
  };
}

async function persistExecutionSetting(draftId: string, update: Parameters<typeof updateExecutionSettings>[1]): Promise<Awaited<ReturnType<typeof updateExecutionSettings>>> {
  return updateExecutionSettings(draftId, update);
}

/** The plan's stored epic finalization policy; absent means `none`. */
const storedEpicOnComplete = (draft: DraftWithPlan): EpicOnComplete => draft.context_config?.epicOnComplete ?? 'none';

export const ApprovedPlanView: React.FC<ApprovedPlanViewProps> = ({
  draft,
  onRefetch,
  notificationIntent = null,
  onNotificationIntentConsumed,
}) => {
  const navigate = useNavigate();
  const { addToast } = useToast();
  const { isDemoMode } = useDemoMode();
  const [issues, _setIssues] = useState<PlanIssue[]>([]);
  const [refreshKey, setRefreshKey] = useState(0);
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [showReviseDialog, setShowReviseDialog] = useState(false);
  const [isRevising, setIsRevising] = useState(false);
  const [isPaused, setIsPaused] = useState(draft.paused || false);
  // Why the plan is paused: `spend_ceiling` when its spend ceiling paused it, null for a manual pause.
  const [pauseReason, setPauseReason] = useState<string | null>(draft.paused ? draft.pause_reason ?? null : null);
  const [isPauseLoading, setIsPauseLoading] = useState(false);
  const [initialSettings] = useState(() => initialExecutionSettings(draft.context_config));
  const [useEpic, setUseEpic] = useState(initialSettings.useEpic);
  const [autoMerge, setAutoMerge] = useState(initialSettings.autoMerge);
  const [epicOnComplete, setEpicOnComplete] = useState<EpicOnComplete>(() => storedEpicOnComplete(draft));
  const [runUltrafix, setRunUltrafix] = useState(initialSettings.runUltrafix);
  const [ultrafixGoal, setUltrafixGoal] = useState<number | null>(initialSettings.ultrafixGoal);
  const [ultrafixMaxCycles, setUltrafixMaxCycles] = useState<number | null>(initialSettings.ultrafixMaxCycles);
  const [ultrafixValidation, setUltrafixValidation] = useState<UltrafixValidationSetting | null>(initialSettings.ultrafixValidation);
  const [pendingExecutionSettingsSaves, setPendingExecutionSettingsSaves] = useState(0);
  const isSavingExecutionSettings = pendingExecutionSettingsSaves > 0;

  const planName = getDraftDisplayName(draft, 'Untitled Plan');
  const repository = draft.repository || '';
  const baseBranch = draft.context_config?.baseBranch || 'main';
  const repoUrl = draft.repository ? `https://github.com/${draft.repository}/issues` : null;
  const tasks: PlanTask[] = useMemo(() => parsePlanTasks(draft.plan_json), [draft.plan_json]);
  // The issue list reports counts that know the execution queue (queued, skipped, blocked); until it
  // does, count from the issues alone.
  const [issueCounts, setIssueCounts] = useState<FooterStats | null>(null);
  const footerStats = useMemo(() => issueCounts ?? buildFooterStats(issues), [issueCounts, issues]);
  const [creationProgress, setCreationProgress] = useState<IssueCreationProgress>(IDLE_PROGRESS);
  const isCreatingIssues = draft.status === 'executing' || creationProgress.status === 'in_progress';
  const creationStats = useMemo(
    () => (isCreatingIssues ? buildCreationFooterStats(creationProgress, tasks.length) : null),
    [creationProgress, isCreatingIssues, tasks.length],
  );

  const handleDeletePlanConfirm = useCallback(async () => {
    if (isDemoMode) {
      addToast({ type: 'warning', message: 'Demo mode is read-only.', duration: 3000 });
      return;
    }
    setIsDeleting(true);
    try {
      await deleteDraft(draft.draft_id);
      setShowDeleteDialog(false);
      addToast({ type: 'success', message: 'Plan deleted successfully', duration: 3000 });
      navigate('/plans');
    } catch (err) { addToast({ type: 'error', message: (err as Error).message || 'Failed to delete plan', duration: 5000 }); } finally { setIsDeleting(false); }
  }, [addToast, draft.draft_id, isDemoMode, navigate]);

  const handlePauseResume = useCallback(async () => {
    if (isDemoMode) {
      addToast({ type: 'warning', message: 'Demo mode is read-only.', duration: 3000 });
      return;
    }
    setIsPauseLoading(true);
    try {
      if (isPaused) {
        await resumeDraft(draft.draft_id);
        setIsPaused(false);
        setPauseReason(null);
        addToast({ type: 'success', message: 'Plan execution resumed', duration: 3000 });
      } else {
        const paused = await pauseDraft(draft.draft_id);
        setIsPaused(true);
        setPauseReason(paused.pauseReason ?? null);
        addToast({ type: 'success', message: 'Plan execution paused. Current task will complete, but next task won\'t start.', duration: 4000 });
      }
    } catch (err) { addToast({ type: 'error', message: (err as Error).message || `Failed to ${isPaused ? 'resume' : 'pause'} plan`, duration: 5000 }); } finally { setIsPauseLoading(false); }
  }, [addToast, draft.draft_id, isDemoMode, isPaused]);

  const handleRevisePlanConfirm = useCallback(async () => {
    if (isDemoMode) {
      addToast({ type: 'warning', message: 'Demo mode is read-only.', duration: 3000 });
      return;
    }
    setIsRevising(true);
    try {
      const result = await reviseDraft(draft.draft_id);
      setShowReviseDialog(false);
      const message = result.issuesDetached > 0
        ? `Plan revised successfully. ${result.issuesDetached} issue(s) detached.`
        : 'Plan revised successfully.';
      addToast({ type: 'success', message, duration: 3000 });
      onRefetch?.();
    } catch (err) { addToast({ type: 'error', message: (err as Error).message || 'Failed to revise plan', duration: 5000 }); } finally { setIsRevising(false); }
  }, [addToast, draft.draft_id, isDemoMode, onRefetch]);

  const handleRefresh = useCallback(() => setRefreshKey(prev => prev + 1), []);
  // The spend ceiling pauses the plan on the server; the spend read reports it.
  const handlePauseStateChange = useCallback((pause: PlanPauseState) => {
    setIsPaused(pause.paused);
    setPauseReason(pause.paused ? pause.reason : null);
  }, []);
  const handleIssuesChange = useCallback((newIssues: PlanIssue[]) => _setIssues(newIssues), []);
  // Prerequisites can change until the plan starts (the server checks it too).
  const planStarted = draft.status === 'pr_created' || draft.status === 'merged' || issues.some(issue => issue.status !== 'pending');
  const prerequisites = useMemo(() => draft.dependsOnPlans ?? [], [draft.dependsOnPlans]);

  const handleCreationComplete = useCallback((createdCount: number, failedCount: number) => {
    addToast(failedCount > 0
      ? { type: 'warning', message: `Created ${createdCount} issue${createdCount !== 1 ? 's' : ''}, ${failedCount} failed`, duration: 5000 }
      : { type: 'success', message: `Successfully created ${createdCount} GitHub issue${createdCount !== 1 ? 's' : ''}`, duration: 4000 });
  }, [addToast]);

  const handleUseEpicChange = useCallback(async (value: boolean) => {
    if (isDemoMode) return;
    const previousValue = useEpic;
    setUseEpic(value);
    setPendingExecutionSettingsSaves((count) => count + 1);
    try {
      const saved = await persistExecutionSetting(draft.draft_id, { useEpic: value });
      setUseEpic(saved.useEpic);
    } catch (err) { setUseEpic(previousValue); addToast({ type: 'error', message: (err as Error).message || 'Failed to save Epic PR setting', duration: 5000 }); }
    finally { setPendingExecutionSettingsSaves((count) => Math.max(0, count - 1)); }
  }, [addToast, draft.draft_id, isDemoMode, useEpic]);

  const handleAutoMergeChange = useCallback(async (value: boolean) => {
    if (isDemoMode) return;
    const previousValue = autoMerge;
    setAutoMerge(value);
    setPendingExecutionSettingsSaves((count) => count + 1);
    try {
      const saved = await persistExecutionSetting(draft.draft_id, { autoMerge: value });
      setAutoMerge(saved.autoMerge);
    } catch (err) { setAutoMerge(previousValue); addToast({ type: 'error', message: (err as Error).message || 'Failed to save auto-merge setting', duration: 5000 }); }
    finally { setPendingExecutionSettingsSaves((count) => Math.max(0, count - 1)); }
  }, [addToast, autoMerge, draft.draft_id, isDemoMode]);

  const handleEpicOnCompleteChange = useCallback(async (value: EpicOnComplete) => {
    if (isDemoMode) return;
    const previousValue = epicOnComplete;
    setEpicOnComplete(value);
    setPendingExecutionSettingsSaves((count) => count + 1);
    try {
      const saved = await persistExecutionSetting(draft.draft_id, { epicOnComplete: value });
      setEpicOnComplete(saved.epicOnComplete ?? 'none');
    } catch (err) { setEpicOnComplete(previousValue); addToast({ type: 'error', message: (err as Error).message || 'Failed to save epic completion setting', duration: 5000 }); }
    finally { setPendingExecutionSettingsSaves((count) => Math.max(0, count - 1)); }
  }, [addToast, draft.draft_id, epicOnComplete, isDemoMode]);

  const handleRunUltrafixChange = useCallback(async (value: boolean) => {
    if (isDemoMode) return;
    const previousValue = runUltrafix;
    setRunUltrafix(value);
    setPendingExecutionSettingsSaves((count) => count + 1);
    try {
      const saved = await persistExecutionSetting(draft.draft_id, { runUltrafix: value });
      setRunUltrafix(saved.runUltrafix);
      setUltrafixGoal(saved.ultrafixGoal);
      setUltrafixMaxCycles(saved.ultrafixMaxCycles);
    } catch (err) { setRunUltrafix(previousValue); addToast({ type: 'error', message: (err as Error).message || 'Failed to save ultrafix setting', duration: 5000 }); }
    finally { setPendingExecutionSettingsSaves((count) => Math.max(0, count - 1)); }
  }, [addToast, draft.draft_id, isDemoMode, runUltrafix]);

  const handleUltrafixGoalChange = useCallback(async (value: number | null) => {
    if (isDemoMode) return;
    const previousValue = ultrafixGoal;
    setUltrafixGoal(value);
    setPendingExecutionSettingsSaves((count) => count + 1);
    try {
      const saved = await persistExecutionSetting(draft.draft_id, { ultrafixGoal: value });
      setUltrafixGoal(saved.ultrafixGoal);
    } catch (err) { setUltrafixGoal(previousValue); addToast({ type: 'error', message: (err as Error).message || 'Failed to save ultrafix goal', duration: 5000 }); }
    finally { setPendingExecutionSettingsSaves((count) => Math.max(0, count - 1)); }
  }, [addToast, draft.draft_id, isDemoMode, ultrafixGoal]);

  const handleUltrafixMaxCyclesChange = useCallback(async (value: number | null) => {
    if (isDemoMode) return;
    const previousValue = ultrafixMaxCycles;
    setUltrafixMaxCycles(value);
    setPendingExecutionSettingsSaves((count) => count + 1);
    try {
      const saved = await persistExecutionSetting(draft.draft_id, { ultrafixMaxCycles: value });
      setUltrafixMaxCycles(saved.ultrafixMaxCycles);
    } catch (err) { setUltrafixMaxCycles(previousValue); addToast({ type: 'error', message: (err as Error).message || 'Failed to save ultrafix max cycles', duration: 5000 }); }
    finally { setPendingExecutionSettingsSaves((count) => Math.max(0, count - 1)); }
  }, [addToast, draft.draft_id, isDemoMode, ultrafixMaxCycles]);

  const handleUltrafixValidationChange = useCallback(async (value: UltrafixValidationSetting | null) => {
    if (isDemoMode) return;
    const previousValue = ultrafixValidation;
    setUltrafixValidation(value);
    setPendingExecutionSettingsSaves((count) => count + 1);
    try {
      const saved = await persistExecutionSetting(draft.draft_id, { ultrafixValidation: value });
      setUltrafixValidation(saved.ultrafixValidation ?? null);
    } catch (err) { setUltrafixValidation(previousValue); addToast({ type: 'error', message: (err as Error).message || 'Failed to save ultrafix validation', duration: 5000 }); }
    finally { setPendingExecutionSettingsSaves((count) => Math.max(0, count - 1)); }
  }, [addToast, draft.draft_id, isDemoMode, ultrafixValidation]);

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="h-full bg-white overflow-hidden flex flex-col">
      <ApprovedPlanHeader planName={planName} draftStatus={draft.status} isPaused={isPaused} pauseReason={pauseReason} repository={repository} baseBranch={baseBranch} initialPrompt={draft.initial_prompt} isPauseLoading={isPauseLoading} isRevising={isRevising} isDeleting={isDeleting} repoUrl={repoUrl} onPauseResume={handlePauseResume} onRevise={() => { if (!isDemoMode && !isCreatingIssues) setShowReviseDialog(true); }} onDelete={() => { if (!isDemoMode) setShowDeleteDialog(true); }} isReadOnly={isDemoMode} isCreatingIssues={isCreatingIssues} />
      <div className="flex-1 overflow-auto p-4">
        <PlanPrerequisitesPanel draftId={draft.draft_id} prerequisites={prerequisites} waitingStart={draft.waitingStart ?? null}
          canEdit={!planStarted && !isCreatingIssues} isReadOnly={isDemoMode} onChanged={onRefetch}
          // A generated plan shows how its deferred generation went; the choice itself applies only before generation.
          deferredGeneration={{ value: draft.onPrerequisitesLanded ?? 'none', executionSettings: draft.executionSettings ?? null,
            progress: draft.deferredGeneration ?? null, canChoose: false }} />
        <PlanIssuesManager draftId={draft.draft_id} repository={repository} tasks={tasks} onRefresh={onRefetch} onIssuesChange={handleIssuesChange} onCountsChange={setIssueCounts} refreshKey={refreshKey} useEpic={useEpic} autoMerge={autoMerge} onUseEpicChange={handleUseEpicChange} onAutoMergeChange={handleAutoMergeChange} epicOnComplete={epicOnComplete} onEpicOnCompleteChange={handleEpicOnCompleteChange} runUltrafix={runUltrafix} ultrafixGoal={ultrafixGoal} ultrafixMaxCycles={ultrafixMaxCycles} onRunUltrafixChange={handleRunUltrafixChange} onUltrafixGoalChange={handleUltrafixGoalChange} onUltrafixMaxCyclesChange={handleUltrafixMaxCyclesChange} ultrafixValidation={ultrafixValidation} onUltrafixValidationChange={handleUltrafixValidationChange} draftStatus={draft.status} onCreationComplete={handleCreationComplete} onCreationProgressChange={setCreationProgress} isSavingExecutionSettings={isSavingExecutionSettings} isReadOnly={isDemoMode} notificationIntent={notificationIntent} onNotificationIntentConsumed={onNotificationIntentConsumed} onPauseStateChange={handlePauseStateChange} />
      </div>
      <PlanFooterStats stats={footerStats} creation={creationStats} onRefresh={handleRefresh} />
      <DeletePlanDialog isOpen={showDeleteDialog} onClose={() => setShowDeleteDialog(false)} onConfirm={handleDeletePlanConfirm} isLoading={isDeleting} />
      <RevisePlanDialog isOpen={showReviseDialog} onClose={() => setShowReviseDialog(false)} onConfirm={handleRevisePlanConfirm} isLoading={isRevising} />
    </motion.div>
  );
};

export default ApprovedPlanView;
