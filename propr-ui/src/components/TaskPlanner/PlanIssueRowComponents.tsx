import React, { useEffect, useState } from 'react';
import { IssueSpendBadge } from './PlanSpendLine';
import { Link } from 'react-router-dom';
import { motion } from 'framer-motion';
import { ExternalLink, GitPullRequest, MessageSquare, Gauge, Play, Loader2, Eye, ChevronDown, StickyNote } from 'lucide-react';
import { PlanIssue, PlanIssueStatus, STATUS_CONFIG, AgentModelPair } from '../../api/planIssuesApi';
import { AgentOverrideChip, type AgentOverrideChipProps } from './AgentOverrideChip';
import { getAttachmentUrl } from '../../api/proprApi';
import type { InstanceCatalogAgent } from '@propr/shared';
import { PlanTask } from '../../api/plannerApi';
import { ProviderLogo } from '../ui/ProviderLogo';
import MarkdownRenderer from '../TaskDetails/MarkdownRenderer';
import { getModelName, getShortModelName, getImplementButtonClassName, getImplementButtonTitle } from './planIssueRowUtils';
import { AuthenticatedAttachmentImage } from './AuthenticatedAttachmentImage';
import { prerequisitesLabel, issueList, type RowQueueStatus } from './planQueueLabels';

interface UltrafixSettingsControlsProps { enabled: boolean; goal: number | null | undefined; maxCycles: number | null | undefined; onGoalChange: (value: number | null) => void; onMaxCyclesChange: (value: number | null) => void; goalPlaceholder: string; maxPlaceholder: string; inputClassName: string; goalInputWidthClassName: string; maxInputWidthClassName: string; containerClassName?: string; errorClassName?: string; goalLabel?: string; maxLabel?: string; defaultGoal?: number; defaultMaxCycles?: number; }

// Each goal reads as the score pill it targets: same shape tiers as ScoreBadge, out of 10.
const ULTRAFIX_GOAL_OPTIONS: { value: number; label: string }[] = [
  { value: 10, label: '● 10/10 (Perfect)' },
  { value: 9, label: '● 9/10 (Strict)' },
  { value: 8, label: '◆ 8/10 (Standard)' },
  { value: 7, label: '◆ 7/10 (Lenient)' },
  { value: 6, label: '■ 6/10 (Needs review)' },
  { value: 5, label: '■ 5/10 (Needs review)' },
];
const isUltrafixGoalOption = (goal: number | null | undefined) => ULTRAFIX_GOAL_OPTIONS.some((option) => option.value === goal);

function parseUltrafixIntegerInput(
  rawValue: string,
  options: { minimum: number; maximum?: number; label: string }
): { value: number | null; error: string | null } {
  const trimmedValue = rawValue.trim();
  if (trimmedValue === '') return { value: null, error: null };

  const nextValue = Number(trimmedValue);
  if (!Number.isInteger(nextValue)) return { value: null, error: `${options.label} must be a whole number` };
  if (nextValue < options.minimum) return { value: null, error: `${options.label} must be at least ${options.minimum}` };
  if (options.maximum !== undefined && nextValue > options.maximum) return { value: null, error: `${options.label} must be at most ${options.maximum}` };

  return { value: nextValue, error: null };
}

export const UltrafixSettingsControls: React.FC<UltrafixSettingsControlsProps> = ({
  enabled,
  goal,
  maxCycles,
  onGoalChange,
  onMaxCyclesChange,
  goalPlaceholder,
  maxPlaceholder,
  inputClassName,
  goalInputWidthClassName,
  maxInputWidthClassName,
  containerClassName = 'flex flex-col gap-1',
  errorClassName = 'text-[11px] text-amber-700',
  goalLabel = 'Min Review Score',
  maxLabel = 'Max Loops',
  defaultGoal,
  defaultMaxCycles,
}) => {
  // An unset value shows the instance value it resolves to, not a "default" placeholder.
  const shownMaxCycles = (maxCycles ?? defaultMaxCycles)?.toString() ?? '';
  const [maxCyclesInput, setMaxCyclesInput] = useState(shownMaxCycles);
  const [maxCyclesError, setMaxCyclesError] = useState<string | null>(null);
  // Also resync on maxCycles: clearing an explicit value equal to the instance value leaves shownMaxCycles unchanged.
  useEffect(() => { setMaxCyclesInput(shownMaxCycles); setMaxCyclesError(null); }, [shownMaxCycles, maxCycles]);
  useEffect(() => { if (!enabled) setMaxCyclesError(null); }, [enabled]);
  const shownGoal = goal ?? defaultGoal;
  // Keep the instance value selectable after an override, alongside any explicit value outside the fixed list.
  const extraGoals = [...new Set([defaultGoal, goal])].filter((value): value is number => value != null && !isUltrafixGoalOption(value));
  const goalOptions = extraGoals.length > 0
    ? [...ULTRAFIX_GOAL_OPTIONS, ...extraGoals.map((value) => ({ value, label: `${value}/10` }))].sort((a, b) => b.value - a.value)
    : ULTRAFIX_GOAL_OPTIONS;

  const commitMaxCycles = () => {
    const result = parseUltrafixIntegerInput(maxCyclesInput, { minimum: 1, label: maxLabel });
    if (result.error) { setMaxCyclesError(result.error); return; }
    setMaxCyclesError(null);
    // Clearing the field, or leaving the instance value untouched, keeps following the instance value.
    if (maxCycles == null && (result.value === null || result.value === defaultMaxCycles)) { setMaxCyclesInput(shownMaxCycles); return; }
    if (result.value !== maxCycles) onMaxCyclesChange(result.value);
  };

  return (
    <div className={containerClassName}>
      <div className="flex items-center gap-3">
        <label className="flex items-center gap-1.5">
          <span className="text-xs text-slate-500 whitespace-nowrap">{goalLabel}</span>
          <select
            value={shownGoal != null && goalOptions.some((option) => option.value === shownGoal) ? shownGoal.toString() : ''}
            disabled={!enabled}
            onChange={(e) => {
              const value = Number(e.target.value);
              if (Number.isInteger(value)) onGoalChange(value);
            }}
            className={`${goalInputWidthClassName} ${inputClassName}`}
          >
            {shownGoal == null && <option value="" disabled>{goalPlaceholder}</option>}
            {goalOptions.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-1.5">
          <span className="text-xs text-slate-500 whitespace-nowrap">{maxLabel}</span>
          <input
            type="number"
            min={1}
            value={maxCyclesInput}
            disabled={!enabled}
            onChange={(e) => {
              setMaxCyclesInput(e.target.value);
              if (maxCyclesError) setMaxCyclesError(null);
            }}
            onBlur={commitMaxCycles}
            onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
            placeholder={maxPlaceholder}
            className={`${maxInputWidthClassName} ${inputClassName}`}
          />
        </label>
      </div>
      {maxCyclesError && <p className={errorClassName}>{maxCyclesError}</p>}
    </div>
  );
};

/**
 * A queued, skipped or blocked issue is still pending on the server; the execution queue decides
 * which it is. Queued tells the user it will start on its own; Skipped that the queue passed it by.
 */
const QUEUE_STATUS_CONFIG: Record<RowQueueStatus, (typeof STATUS_CONFIG)[PlanIssueStatus]> = {
  queued: { ...STATUS_CONFIG.pending, label: 'Queued', bgColor: 'bg-slate-50', dotColor: 'bg-slate-400' },
  skipped: { ...STATUS_CONFIG.pending, label: 'Skipped', color: 'text-slate-500', bgColor: 'bg-white', borderColor: 'border-dashed border-slate-300', dotColor: 'bg-slate-300' },
  blocked: { ...STATUS_CONFIG.pending, label: 'Blocked', color: 'text-amber-800', bgColor: 'bg-amber-50', borderColor: 'border-amber-200', dotColor: 'bg-amber-500' },
};

export const StatusBadge: React.FC<{ status: PlanIssueStatus; queued?: boolean; queueStatus?: RowQueueStatus | null }> = ({ status, queued = false, queueStatus }) => {
  const rowQueueStatus = queueStatus ?? (queued ? 'queued' : null);
  const config = rowQueueStatus && status === 'pending' ? QUEUE_STATUS_CONFIG[rowQueueStatus] : STATUS_CONFIG[status];

  return (
    <span data-testid="plan-issue-status" className={`inline-flex items-center gap-1.5 whitespace-nowrap px-1.5 py-0.5 text-xs font-medium rounded border ${config.color} ${config.bgColor} ${config.borderColor}`}>
      <span className="relative flex h-1.5 w-1.5">
        {config.isActive && <span className={`animate-ping absolute inline-flex h-full w-full rounded-full ${config.dotColor} opacity-60`} />}
        <span className={`relative inline-flex rounded-full h-1.5 w-1.5 ${config.dotColor}`} />
      </span>
      {config.label}
    </span>
  );
};

export interface ImplementButtonProps { implementing: boolean; disabled?: boolean; hasAgent: boolean; isFirstPending: boolean; pressed?: boolean; label?: string; onClick: () => void; }
export const ImplementButton: React.FC<ImplementButtonProps> = ({ implementing, disabled = false, hasAgent, isFirstPending, pressed = false, label = 'Implement', onClick }) => (
  <button
    onClick={onClick}
    disabled={implementing || disabled || !hasAgent}
    className={`
      flex items-center gap-1 sm:gap-1.5
      px-2 sm:px-3 py-1.5
      text-xs sm:text-sm font-medium
      rounded-md
      transition-colors
      ${pressed && !implementing && hasAgent
        ? isFirstPending
          ? 'bg-primary-700 text-white shadow-inner'
          : 'bg-slate-100 border border-slate-400 text-slate-800 shadow-inner'
        : getImplementButtonClassName(implementing, hasAgent, isFirstPending)}
    `}
    title={getImplementButtonTitle(hasAgent, isFirstPending)}
  >
    {implementing ? (
      <>
        <Loader2 size={14} className="animate-spin" />
        <span>Starting...</span>
      </>
    ) : (
      <>
        <Play size={14} className={!isFirstPending && hasAgent ? 'opacity-60' : ''} />
        <span>{label}</span>
      </>
    )}
  </button>
);

export interface AgentModelInfoProps { agentAlias: string; modelName: string | null; }
export const AgentModelInfo: React.FC<AgentModelInfoProps> = ({ agentAlias, modelName }) => (
  // Same chip geometry as AgentOverrideChip so the agent column keeps its shape once a run starts.
  <span
    className="inline-flex max-w-[160px] items-center gap-1.5 rounded bg-slate-100 px-2 py-1 text-xs text-slate-600"
    title={`${agentAlias} / ${getModelName(modelName) || 'default model'}`}
    data-testid="agent-chip"
  >
    <ProviderLogo provider={agentAlias} className="w-3 h-3 flex-shrink-0" />
    <span className="truncate">{getShortModelName(modelName) || agentAlias}</span>
  </span>
);

export interface PrLinkProps { prUrl: string; prNumber: number; }
export const PrLink: React.FC<PrLinkProps> = ({ prUrl, prNumber }) => (<a href={prUrl} target="_blank" rel="noopener noreferrer" className="touch-hit inline-flex items-center gap-1 whitespace-nowrap font-mono text-xs text-slate-600 hover:text-slate-900 hover:underline transition-colors" onClick={(e) => e.stopPropagation()}><GitPullRequest size={12} /><span>PR #{prNumber}</span><ExternalLink size={10} className="opacity-50" /></a>);

export interface FollowupCountProps { count: number; }
export const FollowupCount: React.FC<FollowupCountProps> = ({ count }) => (
  <span className="flex items-center gap-1 text-gray-500">
    <MessageSquare size={12} />
    {count} follow-up{count !== 1 ? 's' : ''}
  </span>
);

export interface ReviewScoreTraceProps { scores: number[]; }
/** The PR's review scores in order, e.g. `6 → 6 → 9`, the latest emphasised. */
export const ReviewScoreTrace: React.FC<ReviewScoreTraceProps> = ({ scores }) => (
  <span
    className="flex items-center gap-1 text-gray-500"
    title={`Review scores, oldest first: ${scores.join(', ')} out of 10`}
    data-testid="review-score-trace"
  >
    <Gauge size={12} />
    <span className="tabular-nums">
      {scores.map((score, index) => (
        <React.Fragment key={index}>
          {index > 0 && <span aria-hidden="true" className="px-0.5 text-slate-400">→</span>}
          <span className={index === scores.length - 1 ? 'font-semibold text-slate-700' : undefined}>{score}</span>
        </React.Fragment>
      ))}
    </span>
  </span>
);

export interface ViewProgressLinkProps { taskId: string; }
export const ViewProgressLink: React.FC<ViewProgressLinkProps> = ({ taskId }) => (<Link to={`/tasks/${encodeURIComponent(taskId)}`} className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-slate-200 bg-white px-2 sm:px-3 py-1.5 text-xs sm:text-sm font-medium text-teal-700 hover:bg-slate-50 hover:text-teal-800 transition-colors" onClick={(e) => e.stopPropagation()}><Eye size={14} />View Progress</Link>);

export interface RowActionsProps {
  isPending: boolean;
  hasExpandableContent: boolean;
  isExpanded: boolean;
  implementing: boolean;
  isMultiMode: boolean;
  selectedModels: AgentModelPair[];
  hasAgent: boolean;
  isFirstPending: boolean;
  agents: InstanceCatalogAgent[];
  issue: PlanIssue;
  onAgentChange: (issueNumber: number, agentAlias: string | null) => void;
  onModelChange: (issueNumber: number, modelName: string | null) => void;
  /** Plan default agent/model; lets the override popover offer "Reset to default". */
  defaultSelection?: AgentOverrideChipProps['defaultSelection'];
  disableImplementation?: boolean;
  implementButtonPressed?: boolean;
  showImplementButton?: boolean;
  implementButtonLabel?: string;
  handleMultiToggle: (multi: boolean) => void;
  handleMultiModelChange: (models: AgentModelPair[]) => void;
  handleImplementClick: () => void;
  handleToggleExpand: (e: React.MouseEvent) => void;
}

export const RowActions: React.FC<RowActionsProps> = ({
  isPending,
  hasExpandableContent,
  isExpanded,
  implementing,
  isMultiMode,
  selectedModels,
  hasAgent,
  isFirstPending,
  agents,
  issue,
  onAgentChange,
  onModelChange,
  defaultSelection,
  disableImplementation = false,
  implementButtonPressed = false,
  showImplementButton = true,
  implementButtonLabel = 'Implement',
  handleMultiToggle,
  handleMultiModelChange,
  handleImplementClick,
  handleToggleExpand
}) => {
  const showProgressLink = (issue.status === 'processing' || issue.status === 'refinement_processing') && !!issue.task_id;
  const showMultiAgentInfo = !isPending && selectedModels.length > 0;

  // Fixed columns, same order in every state: agent on the left, the row's action on the far
  // right. Running rows swap "Implement" for "View Progress" in place, so neither column moves.
  return (
    <div className="flex min-w-0 items-center gap-2 lg:flex-none lg:gap-3">
      <div data-testid="agent-column" className="flex w-36 min-w-0 justify-start">
        {isPending ? (
          <AgentOverrideChip
            agents={agents}
            issue={issue}
            disabled={implementing}
            isMultiMode={isMultiMode}
            selectedModels={selectedModels}
            onAgentChange={onAgentChange}
            onModelChange={onModelChange}
            defaultSelection={defaultSelection}
            handleMultiToggle={handleMultiToggle}
            handleMultiModelChange={handleMultiModelChange}
            handleImplementClick={handleImplementClick}
          />
        ) : showMultiAgentInfo ? (
          <MultiAgentInfo selectedModels={selectedModels} />
        ) : issue.agent_alias ? (
          <AgentModelInfo agentAlias={issue.agent_alias} modelName={issue.model_name} />
        ) : null}
      </div>
      <div data-testid="action-column" className="flex w-32 justify-end">
        {isPending && showImplementButton && (
          <ImplementButton
            implementing={implementing}
            disabled={disableImplementation}
            hasAgent={hasAgent}
            isFirstPending={isFirstPending}
            pressed={implementButtonPressed}
            label={implementButtonLabel}
            onClick={handleImplementClick}
          />
        )}
        {showProgressLink && <ViewProgressLink taskId={issue.task_id!} />}
      </div>
      <div className="flex w-7 justify-end">
        {hasExpandableContent && <button onClick={handleToggleExpand} className="p-1.5 text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded transition-colors" title={isExpanded ? 'Collapse details' : 'Expand details'}><motion.div animate={{ rotate: isExpanded ? 180 : 0 }} transition={{ duration: 0.2 }}><ChevronDown size={16} /></motion.div></button>}
      </div>
    </div>
  );
};

export interface ExpandedContentProps {
  task: PlanTask;
  draftId?: string;
  /** The issue title in full; the collapsed row may have cut it to two lines. */
  title?: string;
}

export const ExpandedContent: React.FC<ExpandedContentProps> = ({ task, draftId, title }) => {
  const attachments = task.attachments || [];
  const hasAttachments = attachments.length > 0;
  const renderAttachmentIcon = () => (
    <div className="w-4 h-4 text-gray-500 flex-shrink-0">
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
        <polyline points="14 2 14 8 20 8"/>
        <line x1="16" y1="13" x2="8" y2="13"/>
        <line x1="16" y1="17" x2="8" y2="17"/>
        <polyline points="10 9 9 9 8 9"/>
      </svg>
    </div>
  );

  return (
    <div className="px-4 pb-4 pt-0 border-t border-gray-100">
      {title && <p data-testid="plan-issue-full-title" className="mt-3 break-words text-sm font-medium text-slate-900">{title}</p>}
      {task.body && (
        <div className="mt-3">
          <span className="text-xs font-semibold text-gray-400 uppercase tracking-wider">Context</span>
          <div className="mt-1 text-sm text-gray-600">
            <MarkdownRenderer text={task.body} className="prose prose-sm max-w-none" />
          </div>
        </div>
      )}
      {task.implementation && (
        <div className="mt-3 bg-slate-50 rounded-lg p-3">
          <div className="flex items-center gap-2 mb-2">
            <MessageSquare size={12} className="text-slate-500" />
            <span className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Implementation</span>
          </div>
          <div className="text-sm text-slate-700">
            <MarkdownRenderer text={task.implementation} className="prose prose-sm max-w-none" />
          </div>
        </div>
      )}
      {(task.notes || hasAttachments) && (
        <div className="mt-3 bg-white rounded-lg p-3 border border-dashed border-gray-300">
          <div className="flex items-center gap-2 mb-2">
            <StickyNote size={12} className="text-slate-500" />
            <span className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Notes</span>
          </div>
          {task.notes && (
            <div className="text-sm text-gray-600">
              <MarkdownRenderer text={task.notes} className="prose prose-sm max-w-none" />
            </div>
          )}
          {hasAttachments && draftId && (
            <div className={task.notes ? 'mt-3 pt-3 border-t border-gray-200' : ''}>
              <span className="text-xs font-medium text-gray-500 block mb-2">Attachments</span>
              <div className="flex flex-wrap gap-2">
                {attachments.map((attachment) => {
                  const isImage = attachment.type === 'image' || attachment.mimeType?.startsWith('image/') || /\.(jpg|jpeg|png|gif|webp|bmp)$/i.test(attachment.originalName);

                  return (
                    <div key={attachment.id} className="inline-flex items-center gap-2 bg-gray-100 border border-gray-200 rounded-lg px-2.5 py-1.5 text-sm">
                      {isImage ? <div className="w-10 h-10 rounded overflow-hidden flex-shrink-0 bg-gray-200 border border-gray-300"><AuthenticatedAttachmentImage src={getAttachmentUrl(draftId, attachment.id)} alt={attachment.originalName} className="w-full h-full object-cover" /></div> : renderAttachmentIcon()}
                      <span className="text-gray-700 max-w-[150px] truncate" title={attachment.originalName}>
                        {attachment.originalName}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

const MultiAgentInfo: React.FC<{ selectedModels: AgentModelPair[] }> = ({ selectedModels }) => (
  <span
    className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded bg-slate-100 px-2 py-1 text-xs text-slate-600"
    title={selectedModels.map(m => `${m.agent_alias} / ${getModelName(m.model_name)}`).join('\n')}
    data-testid="agent-chip"
  >
    <ProviderLogo provider={selectedModels[0].agent_alias} className="w-3 h-3 flex-shrink-0" />
    <span className="truncate">{getShortModelName(selectedModels[0].model_name) || selectedModels[0].agent_alias}</span>
    {selectedModels.length > 1 && <span className="flex-shrink-0 tabular-nums text-slate-500">+{selectedModels.length - 1}</span>}
  </span>
);

/** "After #9, #10" with each "#N" kept whole, so a long list wraps only between references. */
const IssueRefs: React.FC<{ prefix: string; issues: number[] }> = ({ prefix, issues }) => <>{prefix}{issues.map((issue, index) =>
  <React.Fragment key={issue}>{' '}<span className="whitespace-nowrap">#{issue}{index < issues.length - 1 ? ',' : ''}</span></React.Fragment>)}</>;

/** Secondary row facts (prerequisites, PR link, follow-ups, review scores). Agent and action live in RowActions' fixed columns. */
/** `dependsOn`: issues this one starts after; `waitingOn`: prerequisites not merged yet that a pending issue still waits for. Both lists are unbounded, so they wrap. */
/** `spendUsd`: what the issue has cost so far, shown last once it is above zero. */
export interface IssueMetadataProps { issue: PlanIssue; dependsOn?: number[]; waitingOn?: number[]; className?: string; spendUsd?: number }
export const IssueMetadata: React.FC<IssueMetadataProps> = ({ issue, dependsOn = [], waitingOn = [], className = '', spendUsd = 0 }) => {
  const prUrl = issue.pr_number ? `https://github.com/${issue.repository}/pull/${issue.pr_number}` : null;
  const reviewScores = issue.review_scores ?? [];
  const after = prerequisitesLabel(dependsOn);
  if (!prUrl && issue.followup_count <= 0 && reviewScores.length === 0 && !after && spendUsd <= 0) return null;

  return (
    <div className={`flex min-w-0 flex-wrap items-center justify-end gap-x-2 gap-y-1 text-xs sm:gap-x-3 ${className}`}>
      {after && <span data-testid="plan-issue-prerequisites" className="min-w-0 max-w-full text-right text-slate-500" title={`Starts after ${issueList(dependsOn)}`}>
        <IssueRefs prefix="After" issues={dependsOn} />{waitingOn.length > 0 && <span data-testid="plan-issue-waiting-on" className="text-amber-700"> · <IssueRefs prefix="waiting on" issues={waitingOn} /></span>}</span>}
      {prUrl && <PrLink prUrl={prUrl} prNumber={issue.pr_number!} />}
      {issue.followup_count > 0 && <span className="hidden whitespace-nowrap sm:block"><FollowupCount count={issue.followup_count} /></span>}
      {reviewScores.length > 0 && <span className="hidden whitespace-nowrap sm:block"><ReviewScoreTrace scores={reviewScores} /></span>}
      <IssueSpendBadge usd={spendUsd} />
    </div>
  );
};
