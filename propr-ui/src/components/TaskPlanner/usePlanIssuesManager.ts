import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { PlanIssue, STATUS_CONFIG, getPlanIssues, getPlanExecutionQueue, implementIssue, queueRemainingIssues, updatePlanIssue, AgentModelPair, isChainExecution, type PlanExecutionQueue } from '../../api/planIssuesApi';
import { getInstanceCatalog } from '../../api/proprApi';
import { PlanTask } from '../../api/plannerApi';
import { useSocket } from '../../contexts/useSocket';
import { DraftUpdatePayload, type InstanceCatalogAgent } from '@propr/shared';
import { IDLE_PROGRESS, createProgressState, handleDraftCompletion, withCreatedIssues, ExecutionStepData, type IssueCreationProgress } from './planIssuesManagerUtils';
import { applyPlanIssueDefaults, resolvePlanIssueDefaultSelection } from './planIssueDefaultSelection';
import { usePlanQueueActions } from './usePlanQueueActions';
import { getRowQueueStatus } from './planQueueLabels';
import { buildFooterStats } from './approvedPlanFooterStats';
import { usePlanPreflightPrompt } from './usePlanPreflightPrompt';
export type { IssueCreationProgress } from './planIssuesManagerUtils';

interface UsePlanIssuesManagerProps {
  draftId: string;
  tasks: PlanTask[];
  onRefresh?: () => void;
  /** Whether to create an Epic PR to collect all issue PRs */
  useEpic?: boolean;
  /** Whether to auto-merge individual PRs into the Epic PR */
  autoMerge?: boolean;
  /** Current draft status - used to initialize progress when 'executing' */
  draftStatus?: string;
  /** Callback when issue creation completes successfully */
  onCreationComplete?: (createdCount: number, failedCount: number) => void;
}

export function usePlanIssuesManager({ draftId, tasks, onRefresh, useEpic, autoMerge, draftStatus, onCreationComplete }: UsePlanIssuesManagerProps) {
  const [issues, setIssues] = useState<PlanIssue[]>([]);
  const [agents, setAgents] = useState<InstanceCatalogAgent[]>([]);
  const [defaultAgentAlias, setDefaultAgentAlias] = useState<string | undefined>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [implementingIssue, setImplementingIssue] = useState<number | null>(null);
  const [executionQueue, setExecutionQueue] = useState<PlanExecutionQueue | null>(null);
  const [queueingRemaining, setQueueingRemaining] = useState(false);
  const [globalAgent, setGlobalAgent] = useState<string | null>(null);
  const [globalModel, setGlobalModel] = useState<string | null>(null);
  const [globalIsMulti, setGlobalIsMulti] = useState(false);
  const [globalSelectedModels, setGlobalSelectedModels] = useState<AgentModelPair[]>([]);
  const [applyingGlobal, setApplyingGlobal] = useState(false);
  const [issueMultiModeMap, setIssueMultiModeMap] = useState<Record<number, boolean>>({});
  const [issueSelectedModelsMap, setIssueSelectedModelsMap] = useState<Record<number, AgentModelPair[]>>({});
  const { onTaskUpdate, onDraftUpdate, subscribeToDraft, unsubscribeFromDraft, isConnected } = useSocket();
  const [issueCreationProgress, setIssueCreationProgress] = useState<IssueCreationProgress>(IDLE_PROGRESS);
  const hasHandledCompletionRef = useRef(false);
  const lastEventTimestampRef = useRef<string | null>(null);

  // Initialize progress when draftStatus changes to 'executing'
  useEffect(() => {
    if (draftStatus === 'executing' && issueCreationProgress.status === 'idle' && !hasHandledCompletionRef.current) {
      setIssueCreationProgress({ status: 'in_progress', createdCount: 0, totalCount: tasks.length, failedCount: 0 });
    }
  }, [draftStatus, tasks.length, issueCreationProgress.status]);

  const issueTitles = useMemo(() => {
    const map: Record<number, string> = {};
    tasks.forEach(task => { if (task.issue_number) map[task.issue_number] = task.title; });
    return map;
  }, [tasks]);
  const issueTaskMap = useMemo(() => {
    const map: Record<number, PlanTask> = {};
    tasks.forEach(task => { if (task.issue_number) map[task.issue_number] = task; });
    return map;
  }, [tasks]);

  const defaultSelection = useMemo(
    () => resolvePlanIssueDefaultSelection(agents, defaultAgentAlias),
    [agents, defaultAgentAlias]
  );

  const issuesWithDefaults = useMemo(
    () => applyPlanIssueDefaults(issues, defaultSelection),
    [issues, defaultSelection]
  );

  const { activeIssues, mergedIssues, pendingCount, hasActiveIssues, firstPendingIssueNumber, sortedIssues } = useMemo(() => {
    const active: PlanIssue[] = [], merged: PlanIssue[] = [];
    let pending = 0, hasActive = false;
    const sorted = [...issuesWithDefaults].sort((a, b) => a.issue_number - b.issue_number);
    let firstUnmergedIssueNumber: number | null = null;
    for (const issue of sorted) {
      if (issue.status !== 'merged') {
        firstUnmergedIssueNumber = issue.issue_number;
        break;
      }
    }
    let firstPending: number | null = null;
    issuesWithDefaults.forEach(issue => {
      if (issue.status === 'merged') { merged.push(issue); }
      else {
        active.push(issue);
        if (issue.status === 'pending') {
          pending++;
          if (issue.issue_number === firstUnmergedIssueNumber) {
            firstPending = issue.issue_number;
          }
        }
        if (STATUS_CONFIG[issue.status]?.isActive) hasActive = true;
      }
    });

    if ((autoMerge || useEpic) && pending > 0) {
      hasActive = true;
    }

    return { activeIssues: active, mergedIssues: merged, pendingCount: pending, hasActiveIssues: hasActive, firstPendingIssueNumber: firstPending, sortedIssues: sorted };
  }, [issuesWithDefaults, autoMerge, useEpic]);

  // Pending issues behind the queue's cursor wait for a running predecessor; the server starts them in turn.
  // An issue the queue holds as pending, blocked or skipped is the queue's too, wherever the cursor is.
  const queuedIssueNumbers = useMemo(() => {
    if (executionQueue?.status !== 'active') return new Set<number>();
    const waiting = new Set(executionQueue.issues.slice(executionQueue.cursor));
    for (const state of executionQueue.issueStates ?? []) {
      if (state.state === 'pending' || state.state === 'blocked' || state.state === 'skipped') waiting.add(state.issue);
    }
    return new Set(issues.filter(issue => issue.status === 'pending' && waiting.has(issue.issue_number)).map(issue => issue.issue_number));
  }, [executionQueue, issues]);

  // An active execution runs with the settings it started with (an MCP start or an earlier session may differ
  // from these toggles); actions on the plan send those, so they never contradict the running execution.
  const actionSettings = useMemo(() => executionQueue?.status === 'active' && typeof executionQueue.useEpic === 'boolean'
    ? { useEpic: executionQueue.useEpic, autoMerge: executionQueue.autoMerge ?? autoMerge }
    : { useEpic, autoMerge }, [executionQueue, useEpic, autoMerge]);

  // A graph or parallel execution starts issues by readiness, not by position, so earlier unmerged issues are no ordering hazard.
  const chainExecution = useMemo(() => isChainExecution(executionQueue), [executionQueue]);

  const getUnmergedIssuesBefore = useCallback((issueNumber: number) => {
    const unmerged: Array<{ issue_number: number; title?: string }> = [];
    if (!chainExecution) return unmerged;
    for (const issue of sortedIssues) {
      if (issue.issue_number >= issueNumber) break;
      if (issue.status !== 'merged') {
        unmerged.push({
          issue_number: issue.issue_number,
          title: issueTitles[issue.issue_number]
        });
      }
    }
    return unmerged;
  }, [sortedIssues, issueTitles, chainExecution]);

  const fetchIssues = useCallback(async () => {
    try {
      // The queue only labels rows; a failed lookup must not hide the issues themselves.
      const [fetchedIssues, queue] = await Promise.all([
        getPlanIssues(draftId),
        getPlanExecutionQueue(draftId).catch(() => null),
      ]);
      setIssues(fetchedIssues);
      setExecutionQueue(queue);
      setError(null);
    } catch (err) {
      console.error('Failed to fetch plan issues:', err);
      setError('Failed to load issues');
    }
  }, [draftId]);

  const fetchCatalog = useCallback(async () => {
    try {
      const catalog = await getInstanceCatalog();
      setAgents(catalog.agents);
      setDefaultAgentAlias(catalog.defaultAgentAlias);
    } catch (err) {
      console.error('Failed to fetch the instance catalog:', err);
    }
  }, []);

  const queueActions = usePlanQueueActions({ draftId, executionQueue, setExecutionQueue, refresh: fetchIssues, setError });
  const { queueStates, rowProps: queueActionRowProps } = queueActions;

  const queueStatusOf = useCallback((issue: PlanIssue) => getRowQueueStatus(issue.status, queueStates.get(issue.issue_number),
    queuedIssueNumbers.has(issue.issue_number)), [queueStates, queuedIssueNumbers]);

  /** Queued, skipped, blocked, in review, running and merged, each issue counted once. */
  const issueCounts = useMemo(() => buildFooterStats(issues, queueStatusOf), [issues, queueStatusOf]);

  const statusByIssue = useMemo(() => new Map(issues.map(issue => [issue.issue_number, issue.status])), [issues]);

  /**
   * Row props for one issue: its queue state, status pill and actions, and the prerequisites a pending
   * issue still waits for. A skipped prerequisite has its own notice, so it is not listed again.
   */
  const queueRowProps = useCallback((issue: PlanIssue, readOnly: boolean) => {
    const props = queueActionRowProps(issue.issue_number, readOnly);
    const skipped = new Set(props.queueState?.waitingOnSkipped ?? []);
    // The active execution's edges win, even when empty (parallel); persisted edges only when it supplies none.
    const dependsOn = props.queueState?.dependsOn ?? issue.depends_on_issues ?? [];
    const unmerged = props.queueState?.waitingOn
      ?? dependsOn.filter(prerequisite => statusByIssue.has(prerequisite) && statusByIssue.get(prerequisite) !== 'merged');
    return {
      ...props,
      queueStatus: queueStatusOf(issue),
      dependsOn,
      waitingOn: issue.status === 'pending' ? unmerged.filter(prerequisite => !skipped.has(prerequisite)) : [],
    };
  }, [queueActionRowProps, queueStatusOf, statusByIssue]);

  useEffect(() => {
    const load = async () => {
      setLoading(true);
      await Promise.all([fetchIssues(), fetchCatalog()]);
      setLoading(false);
    };
    load();
  }, [fetchIssues, fetchCatalog]);

  useEffect(() => {
    if (!globalAgent && defaultSelection.agentAlias) {
      setGlobalAgent(defaultSelection.agentAlias);
      setGlobalModel(defaultSelection.modelName);
    }
  }, [defaultSelection, globalAgent]);

  const handleTaskUpdate = useCallback(async () => { await fetchIssues(); }, [fetchIssues]);

  const handleDraftUpdate = useCallback(async (payload: DraftUpdatePayload) => {
    if (payload.draftId !== draftId || payload.step !== 'execution') return;
    // Deduplicate events - server emits to room AND globally
    if (payload.timestamp === lastEventTimestampRef.current) return;
    lastEventTimestampRef.current = payload.timestamp;

    const data = payload.data as ExecutionStepData | undefined;
    const status = payload.status as IssueCreationProgress['status'];
    if (status !== 'in_progress' && status !== 'completed' && status !== 'failed') return;

    // Reset completion flag when a fresh execution starts
    if (status === 'in_progress' && (data?.createdCount ?? 0) === 0) {
      hasHandledCompletionRef.current = false;
    }
    if (status === 'in_progress') {
      setIssueCreationProgress(previous => withCreatedIssues(createProgressState(status, data), previous));
    }
    if (status === 'completed' || status === 'failed') {
      await handleDraftCompletion({ data, status, hasHandledCompletionRef, fetchIssues, onRefresh, onCreationComplete });
      setIssueCreationProgress(IDLE_PROGRESS);
    }
  }, [draftId, fetchIssues, onRefresh, onCreationComplete]);

  const resetIssueCreationProgress = useCallback(() => setIssueCreationProgress(IDLE_PROGRESS), []);

  useEffect(() => {
    if (!hasActiveIssues || !isConnected) return;
    const unsubscribe = onTaskUpdate(handleTaskUpdate);
    return () => { unsubscribe(); };
  }, [hasActiveIssues, isConnected, onTaskUpdate, handleTaskUpdate]);

  useEffect(() => {
    if (!draftId || !isConnected) return;
    subscribeToDraft(draftId);
    const unsubscribe = onDraftUpdate(handleDraftUpdate);
    return () => { unsubscribeFromDraft(draftId); unsubscribe(); };
  }, [draftId, isConnected, subscribeToDraft, unsubscribeFromDraft, onDraftUpdate, handleDraftUpdate]);

  const preflightPrompt = usePlanPreflightPrompt(), { offer: offerPreflight } = preflightPrompt;

  const handleImplementIssue = useCallback(async function implement(issueNumber: number, models?: AgentModelPair[], acknowledgePreflight = false): Promise<void> {
    setImplementingIssue(issueNumber);
    const { useEpic, autoMerge } = actionSettings;
    try {
      const acknowledged = acknowledgePreflight ? { acknowledgePreflight } : {};
      const options = models && models.length > 0 ? { models, useEpic, autoMerge, ...acknowledged }
        : useEpic || autoMerge ? { useEpic, autoMerge, ...acknowledged } : undefined;
      await implementIssue(draftId, issueNumber, options);

      // Preserve selected models for display during processing (if multi-agent)
      if (models && models.length > 0) {
        setIssueMultiModeMap(prev => ({ ...prev, [issueNumber]: true }));
        setIssueSelectedModelsMap(prev => ({ ...prev, [issueNumber]: models }));
      }

      await fetchIssues();
      onRefresh?.();
    } catch (err) {
      // A refused unattended start lists its findings and offers "Start anyway" instead of failing.
      if (offerPreflight(err, () => implement(issueNumber, models, true))) return;
      console.error('Failed to implement issue:', err);
      setError('Failed to start implementation');
    } finally {
      setImplementingIssue(null);
    }
  }, [draftId, fetchIssues, onRefresh, actionSettings, offerPreflight]);

  const handleQueueRemaining = useCallback(async function queueRemaining(acknowledgePreflight = false): Promise<void> {
    setQueueingRemaining(true);
    try {
      const result = await queueRemainingIssues(draftId, { ...actionSettings, ...(acknowledgePreflight ? { acknowledgePreflight } : {}) });
      setExecutionQueue(result.queue);
      await fetchIssues();
      onRefresh?.();
    } catch (err) {
      if (offerPreflight(err, () => queueRemaining(true))) return;
      console.error('Failed to queue the remaining issues:', err);
      setError(err instanceof Error && err.message ? err.message : 'Failed to queue the remaining issues');
    } finally {
      setQueueingRemaining(false);
    }
  }, [draftId, fetchIssues, onRefresh, actionSettings, offerPreflight]);

  const getDefaultModelForAgent = useCallback((agentAlias: string | null): string | null => {
    if (!agentAlias) return null;
    const agent = agents.find(a => a.alias === agentAlias);
    return agent?.defaultModel ?? agent?.supportedModels?.[0] ?? null;
  }, [agents]);

  const handleGlobalAgentChange = useCallback((agentAlias: string | null) => {
    setGlobalAgent(agentAlias);
    setGlobalModel(getDefaultModelForAgent(agentAlias));
  }, [getDefaultModelForAgent]);

  const handleGlobalModelChange = useCallback((modelName: string | null) => setGlobalModel(modelName), []);

  const handleGlobalMultiToggle = useCallback((isMulti: boolean) => {
    setGlobalIsMulti(isMulti);
    if (!isMulti) {
      setGlobalSelectedModels([]);
    }
  }, []);

  const handleGlobalMultiModelChange = useCallback((models: AgentModelPair[]) => {
    setGlobalSelectedModels(models);
  }, []);

  const handleApplyToAll = useCallback(async () => {
    // In multi mode, we need at least one selected model
    if (globalIsMulti && globalSelectedModels.length === 0) {
      return;
    }
    // In single mode, we need an agent
    if (!globalIsMulti && !globalAgent) {
      return;
    }

    setApplyingGlobal(true);
    const pendingIssues = issues.filter(issue => issue.status === 'pending');

    try {
      if (globalIsMulti) {
        // Multi-mode: apply the selected models to all pending issues
        // This sets the multi-mode state for each issue WITHOUT starting implementation
        // User still has to click "Implement" button manually
        const newMultiModeMap: Record<number, boolean> = { ...issueMultiModeMap };
        const newSelectedModelsMap: Record<number, AgentModelPair[]> = { ...issueSelectedModelsMap };
        pendingIssues.forEach(issue => {
          newMultiModeMap[issue.issue_number] = true;
          newSelectedModelsMap[issue.issue_number] = [...globalSelectedModels];
        });
        setIssueMultiModeMap(newMultiModeMap);
        setIssueSelectedModelsMap(newSelectedModelsMap);

        // Reset global multi-mode state
        setGlobalIsMulti(false);
        setGlobalSelectedModels([]);
      } else {
        // Single-mode: apply the selected agent/model to all issues
        await Promise.all(
          pendingIssues.map(issue =>
            updatePlanIssue(draftId, issue.issue_number, {
              agent_alias: globalAgent,
              model_name: globalModel
            })
          )
        );

        setIssues(prev =>
          prev.map(issue =>
            issue.status === 'pending'
              ? { ...issue, agent_alias: globalAgent, model_name: globalModel }
              : issue
          )
        );

        // Clear multi-mode state for all pending issues when applying single mode
        const newMultiModeMap: Record<number, boolean> = { ...issueMultiModeMap };
        const newSelectedModelsMap: Record<number, AgentModelPair[]> = { ...issueSelectedModelsMap };
        pendingIssues.forEach(issue => {
          newMultiModeMap[issue.issue_number] = false;
          newSelectedModelsMap[issue.issue_number] = [];
        });
        setIssueMultiModeMap(newMultiModeMap);
        setIssueSelectedModelsMap(newSelectedModelsMap);
      }
    } catch (err) {
      console.error('Failed to apply agent/model to all issues:', err);
      setError('Failed to apply agent/model to all issues');
    } finally {
      setApplyingGlobal(false);
    }
  }, [globalIsMulti, globalAgent, globalModel, globalSelectedModels, issues, draftId, issueMultiModeMap, issueSelectedModelsMap]);

  const handleAgentChange = useCallback(async (issueNumber: number, agentAlias: string | null) => {
    try {
      const modelName = getDefaultModelForAgent(agentAlias);
      await updatePlanIssue(draftId, issueNumber, { agent_alias: agentAlias, model_name: modelName });
      setIssues(prev => prev.map(issue =>
        issue.issue_number === issueNumber ? { ...issue, agent_alias: agentAlias, model_name: modelName } : issue
      ));
    } catch (err) {
      console.error('Failed to update agent:', err);
      setError('Failed to update agent');
    }
  }, [draftId, getDefaultModelForAgent]);

  const handleModelChange = useCallback(async (issueNumber: number, modelName: string | null) => {
    try {
      await updatePlanIssue(draftId, issueNumber, { model_name: modelName });
      setIssues(prev => prev.map(issue =>
        issue.issue_number === issueNumber ? { ...issue, model_name: modelName } : issue
      ));
    } catch (err) {
      console.error('Failed to update model:', err);
      setError('Failed to update model');
    }
  }, [draftId]);

  const handleRefresh = useCallback(async () => { await fetchIssues(); onRefresh?.(); }, [fetchIssues, onRefresh]);

  const clearError = useCallback(() => setError(null), []);

  const handleRunUltrafixChange = useCallback(async (issueNumber: number, runUltrafix: boolean | null) => {
    try {
      const updatedIssue = await updatePlanIssue(draftId, issueNumber, { run_ultrafix: runUltrafix });
      setIssues(prev => prev.map(issue =>
        issue.issue_number === issueNumber ? updatedIssue : issue
      ));
    } catch (err) {
      console.error('Failed to update ultrafix setting:', err);
      setError('Failed to update ultrafix setting');
    }
  }, [draftId]);

  const handleUltrafixGoalChange = useCallback(async (issueNumber: number, value: number | null) => {
    try {
      const updatedIssue = await updatePlanIssue(draftId, issueNumber, { ultrafix_goal: value });
      setIssues(prev => prev.map(issue =>
        issue.issue_number === issueNumber ? updatedIssue : issue
      ));
    } catch (err) {
      console.error('Failed to update ultrafix goal:', err);
      setError('Failed to update ultrafix goal');
    }
  }, [draftId]);

  const handleUltrafixMaxCyclesChange = useCallback(async (issueNumber: number, value: number | null) => {
    try {
      const updatedIssue = await updatePlanIssue(draftId, issueNumber, { ultrafix_max_cycles: value });
      setIssues(prev => prev.map(issue =>
        issue.issue_number === issueNumber ? updatedIssue : issue
      ));
    } catch (err) {
      console.error('Failed to update ultrafix max cycles:', err);
      setError('Failed to update ultrafix max cycles');
    }
  }, [draftId]);

  // Handlers for per-issue multi-mode state
  const handleIssueMultiToggle = useCallback((issueNumber: number, isMulti: boolean) => {
    setIssueMultiModeMap(prev => ({ ...prev, [issueNumber]: isMulti }));
    if (!isMulti) {
      setIssueSelectedModelsMap(prev => ({ ...prev, [issueNumber]: [] }));
    }
  }, []);

  const handleIssueMultiModelChange = useCallback((issueNumber: number, models: AgentModelPair[]) => {
    setIssueSelectedModelsMap(prev => ({ ...prev, [issueNumber]: models }));
  }, []);

  return {
    issues, agents, loading, error, clearError, implementingIssue,
    queuedIssueNumbers, queueingRemaining, handleQueueRemaining, chainExecution, executionQueue,
    queueRowProps, issueCounts,
    issueTitles, issueTaskMap, activeIssues, mergedIssues,
    pendingCount, hasActiveIssues, firstPendingIssueNumber,
    globalAgent, globalModel, globalIsMulti, globalSelectedModels, applyingGlobal,
    issueMultiModeMap, issueSelectedModelsMap,
    issueCreationProgress, resetIssueCreationProgress,
    handleImplementIssue, handleGlobalAgentChange, handleGlobalModelChange,
    handleGlobalMultiToggle, handleGlobalMultiModelChange, handleApplyToAll,
    handleAgentChange, handleModelChange,
    handleRunUltrafixChange, handleUltrafixGoalChange, handleUltrafixMaxCyclesChange,
    handleIssueMultiToggle, handleIssueMultiModelChange,
    handleRefresh, getUnmergedIssuesBefore, preflightPrompt,
  };
}
