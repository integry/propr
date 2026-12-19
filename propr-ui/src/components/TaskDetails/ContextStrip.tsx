import { formatModelName } from '../../utils/modelDisplay';
import React from 'react';
import { ComputeUsage, TaskBudget, TaskInfo, TokenUsage, UsageMetricRecord } from './types';
import { ExternalLink, GitPullRequest, GitCommit, Layers3 } from 'lucide-react';
import { formatRelativeTime } from './utils';
import { getDisplayTitle } from './taskHeaderText';
import { ProviderLogo } from '../ui/ProviderLogo';
import { RepositoryChip } from '../ui/RepositoryChip';
import AttemptLineage from './AttemptLineage';
import AssignmentControl from './AssignmentControl';
import type { TaskAssignment } from './useTaskAssignment';
import { METRIC_KEY_LABELS, humanizeMetricKey } from '../../utils/usageMetricLabels';
import { ComputeUsageChip, RunnerChip } from './ComputeUsageChip';

// GitHub icon component
const GitHubIcon: React.FC<{ size?: number; className?: string }> = ({ size = 14, className = '' }) => (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="currentColor"
    className={className}
    aria-hidden="true"
  >
    <path d="M12 0c-6.626 0-12 5.373-12 12 0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23.957-.266 1.983-.399 3.003-.404 1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576 4.765-1.589 8.199-6.086 8.199-11.386 0-6.627-5.373-12-12-12z"/>
  </svg>
);

// Model name mapping for human-readable names
const MODEL_DISPLAY_NAMES: Record<string, string> = {
  'claude-opus-5-5': 'Opus 5.5',
  'claude-opus-4-5-20251101': 'Opus 4.5',
  'claude-sonnet-4-20250514': 'Sonnet 4',
  'claude-3-5-sonnet-20241022': 'Sonnet 3.5',
  'claude-3-5-haiku-20241022': 'Haiku 3.5',
  'claude-3-opus-20240229': 'Opus 3',
  'claude-3-sonnet-20240229': 'Sonnet 3',
  'claude-3-haiku-20240307': 'Haiku 3',
};

const getDisplayModelName = (modelId: string): string => {
  return (MODEL_DISPLAY_NAMES[modelId] || formatModelName(modelId)).replace(/\s+/g, ' ').trim();
};

// Format token count for display (e.g., 1234 -> "1.2k", 1234567 -> "1.2M")
const formatTokenCount = (count: number | null | undefined): string => {
  if (count === null || count === undefined) return '-';
  if (count >= 1000000) return `${Number((count / 1000000).toFixed(1))}M`;
  if (count >= 1000) return `${Number((count / 1000).toFixed(1))}k`;
  return count.toString();
};

/**
 * Whitespace separates wrapping groups so no divider can lead a new line.
 */
const ContextGroup: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => {
  const items = React.Children.toArray(children);
  if (!items.length) return null;
  return (
    <div role="group" aria-label={label} className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
      {items}
    </div>
  );
};

/**
 * Where the task lives, as the app's one repository chip: the short name, the
 * full `owner/name` slug in its tooltip and accessible name, linking to GitHub.
 * On a phone the name wraps inside the chip rather than truncating. A task
 * without both (an automation report, say) has no repository to show or link to.
 */
export const RepoIdentity: React.FC<{ taskInfo: TaskInfo }> = ({ taskInfo }) => {
  const { repoOwner, repoName } = taskInfo;
  if (!repoOwner || !repoName) return null;
  const repo = `${repoOwner}/${repoName}`;
  return (
    <a
      href={`https://github.com/${repo}`}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={repo}
      data-testid="task-repository"
      className="group flex min-h-6 w-fit min-w-0 max-w-full items-center rounded-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
    >
      <RepositoryChip repository={repo} stackOnNarrow className="group-hover:border-slate-300 group-hover:text-blue-600" />
    </a>
  );
};

// Issue/PR number chip component
const IssuePRChip: React.FC<{ taskInfo: TaskInfo }> = ({ taskInfo }) => (
  <>
    <a
      href={`https://github.com/${taskInfo.repoOwner}/${taskInfo.repoName}/${taskInfo.type === 'pr-comment' ? 'pull' : 'issues'}/${taskInfo.number}`}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-1 bg-gray-100 text-gray-700 hover:text-blue-600 hover:bg-blue-50 px-1.5 py-0.5 rounded font-mono text-xs transition-colors"
      title={taskInfo.type === 'pr-comment' ? `Pull Request #${taskInfo.number}` : `Issue #${taskInfo.number}`}
    >
      {taskInfo.type === 'pr-comment' ? 'PR' : '#'}{taskInfo.number}
      <ExternalLink size={10} className="opacity-60" />
    </a>
  </>
);

// Linked issue chip for PR tasks
const LinkedIssueChip: React.FC<{ taskInfo: TaskInfo }> = ({ taskInfo }) => {
  if (taskInfo.type !== 'pr-comment' || !taskInfo.issueNumber) return null;
  return (
    <>
      <a
        href={`https://github.com/${taskInfo.repoOwner}/${taskInfo.repoName}/issues/${taskInfo.issueNumber}`}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex items-center gap-1 bg-orange-50 text-orange-700 hover:bg-orange-100 px-1.5 py-0.5 rounded font-mono text-xs transition-colors"
        title={`Original Issue #${taskInfo.issueNumber}`}
      >
        #{taskInfo.issueNumber}
        <ExternalLink size={10} className="opacity-60" />
      </a>
    </>
  );
};

// Model chip component: the run's model and runtime; a run without a model shows only the runtime.
const ModelChip: React.FC<{ modelName: string; duration?: number | null; synthetic?: boolean; compact?: boolean }> = ({ modelName, duration, synthetic, compact }) => (
  <>
    {modelName && <span
      className={`inline-flex min-w-0 items-center gap-1 rounded border border-slate-200 bg-slate-100 px-1.5 py-0.5 font-mono text-xs text-slate-800 [&>svg]:shrink-0${compact ? ' max-w-full shrink-0' : ''}`}
      title={getDisplayModelName(modelName)}
    >
      {synthetic
        ? <Layers3 className="h-3 w-3" aria-label="Synthetic pool" />
        : <ProviderLogo provider={modelName} className="w-3 h-3" />}
      <span className={compact ? "truncate" : undefined}>{getDisplayModelName(modelName)}</span>
    </span>}
    {duration !== null && duration !== undefined && (
      <span className="shrink-0 text-gray-500 font-mono text-xs">{formatRelativeTime(duration)}</span>
    )}
  </>
);

// PR info chip component
const PRInfoChip: React.FC<{ prInfo: { url?: string; number?: number } }> = ({ prInfo }) => {
  if (!prInfo.url) return null;
  return (
    <>
      <a
        href={prInfo.url}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex items-center gap-1 bg-green-50 text-green-700 hover:bg-green-100 px-1.5 py-0.5 rounded font-mono text-xs transition-colors"
      >
        <GitPullRequest size={10} />
        PR #{prInfo.number}
        <ExternalLink size={10} className="opacity-60" />
      </a>
    </>
  );
};

// Commit info chip component
const CommitInfoChip: React.FC<{ commitInfo: { shortHash: string; url: string } }> = ({ commitInfo }) => {
  if (!commitInfo.shortHash || !commitInfo.url) return null;
  return (
    <>
      <a
        href={commitInfo.url}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex items-center gap-1 bg-gray-100 text-gray-600 hover:text-gray-800 hover:bg-gray-200 px-1.5 py-0.5 rounded font-mono text-xs transition-colors"
        title="View commit on GitHub"
      >
        <GitCommit size={10} />
        {commitInfo.shortHash}
      </a>
    </>
  );
};

// Token usage chip component
const TokenUsageChip: React.FC<{ tokenUsage: TokenUsage }> = ({ tokenUsage }) => {
  const inputTokens = (tokenUsage.input_tokens ?? 0) +
    (tokenUsage.cache_creation_input_tokens ?? 0) +
    (tokenUsage.cache_read_input_tokens ?? 0);
  const outputTokens = tokenUsage.output_tokens ?? 0;

  return (
    <span
      className="inline-flex items-center gap-1.5 text-slate-500 font-mono text-xs"
      title={`Input: ${tokenUsage.input_tokens ?? 0} | Output: ${tokenUsage.output_tokens ?? 0}${tokenUsage.cache_read_input_tokens ? ` | Cache Read: ${tokenUsage.cache_read_input_tokens}` : ''}${tokenUsage.cache_creation_input_tokens ? ` | Cache Creation: ${tokenUsage.cache_creation_input_tokens}` : ''}`}
    >
      <span aria-label={`${formatTokenCount(inputTokens)} input tokens`}>↑{formatTokenCount(inputTokens)}</span>
      <span aria-label={`${formatTokenCount(outputTokens)} output tokens`}>↓{formatTokenCount(outputTokens)}</span>
    </span>
  );
};

// Match a metric record by raw or humanized key
function findMetricRecord(records: UsageMetricRecord[], rawKey: string): UsageMetricRecord | undefined {
  const humanized = METRIC_KEY_LABELS[rawKey] || rawKey;
  return records.find(r => r.metricKey === rawKey || r.metricKey === humanized);
}

// Usage metrics chip component (Agent Tank tracking)
const UsageMetricsChip: React.FC<{ usageMetricRecords: UsageMetricRecord[] }> = ({ usageMetricRecords }) => {

  // Find the session usage (most relevant for current task)
  const sessionRecord = findMetricRecord(usageMetricRecords, 'session');
  const weeklyRecord = findMetricRecord(usageMetricRecords, 'weeklyAll') || findMetricRecord(usageMetricRecords, 'weekly');

  if (usageMetricRecords.length === 0) {
    return <span className="font-mono text-xs text-slate-500" title="Quota usage has not been reported">(no quota data)</span>;
  }

  const sessionPct = sessionRecord?.metricValue ?? 0;
  const weeklyPct = weeklyRecord?.metricValue ?? 0;

  // Build tooltip with all metrics using human-readable labels
  const tooltip = usageMetricRecords
    .map(r => `${humanizeMetricKey(r.metricKey)}: ${r.metricValue.toFixed(1)}%`)
    .join(' | ');

  if (!sessionRecord && !weeklyRecord) {
    const first = usageMetricRecords[0];
    return <span className="font-mono text-xs text-slate-500" title={tooltip}>({first.metricValue.toFixed(1)}% {humanizeMetricKey(first.metricKey)})</span>;
  }

  // One quota reads `(0.4% quota)`, its kind in the tooltip; both name theirs.
  const both = Boolean(sessionRecord && weeklyRecord);
  const tone = (pct: number) => pct > 25 ? 'text-amber-600 font-medium' : 'text-slate-500';
  return (
    <span className="font-mono text-xs text-slate-500" title={`Usage consumed: ${tooltip}`}>
      (
      {sessionRecord && <span className={tone(sessionPct)}>{sessionPct.toFixed(1)}% {both ? 'session' : 'quota'}</span>}
      {both && ', '}
      {weeklyRecord && <span className={tone(weeklyPct)}>{weeklyPct.toFixed(1)}% {both ? 'weekly' : 'quota'}</span>}
      )
    </span>
  );
};

const BUDGET_SOURCE_LABELS: Record<NonNullable<TaskBudget['source']>, string> = {
  override: 'task override',
  workflow: '.propr/workflow.yml',
  instance_default: 'instance default',
};

const formatUsd = (amount: number): string => `$${amount.toFixed(2)}`;

/** Estimated spend beside the run's spend cap: `$1.20 / $5.00 (24%)`, or just the spend when uncapped. */
export const BudgetChip: React.FC<{ budget: TaskBudget }> = ({ budget }) => {
  if (budget.capUsd === null) {
    if (budget.spentUsd <= 0) return null;
    return <span className="font-mono text-xs text-slate-500" title="Estimated cost; this run has no spend cap">{formatUsd(budget.spentUsd)}</span>;
  }
  const percent = budget.percent ?? 0;
  const tone = budget.exceeded || percent >= 100
    ? 'border-red-200 bg-red-50 text-red-700'
    : percent >= 80 ? 'border-amber-200 bg-amber-50 text-amber-700' : 'border-slate-200 bg-slate-50 text-slate-600';
  const source = budget.source ? ` from ${BUDGET_SOURCE_LABELS[budget.source]}` : '';
  return (
    <span
      className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-xs ${tone}`}
      title={`Estimated spend ${formatUsd(budget.spentUsd)} of a ${formatUsd(budget.capUsd)} spend cap${source}${budget.exceeded ? '; the run was stopped at its cap' : ''}`}
      aria-label={`Spend ${formatUsd(budget.spentUsd)} of ${formatUsd(budget.capUsd)} cap, ${percent}%${budget.exceeded ? ', stopped at cap' : ''}`}
    >
      {formatUsd(budget.spentUsd)} / {formatUsd(budget.capUsd)} ({percent}%)
      {budget.exceeded && <span className="font-sans font-medium">capped</span>}
    </span>
  );
};

/** How the run went: what leads the line, then the model and runtime, then consumption. */
const TelemetryGroups: React.FC<{
  modelName: string;
  duration?: number | null;
  synthetic?: boolean;
  tokenUsage?: TokenUsage;
  computeUsage?: ComputeUsage;
  usageMetricRecords?: UsageMetricRecord[];
  budget?: TaskBudget | null;
  lead?: React.ReactNode; runner?: string;
}> = ({ modelName, duration, synthetic, tokenUsage, computeUsage, usageMetricRecords, budget, lead, runner }) => {
  return (
    <>
      {lead && (
        <ContextGroup label="Run">
          <span className="min-w-0 text-gray-700">{lead}</span>
        </ContextGroup>
      )}
      <ContextGroup label="Execution runtime">
        <ModelChip modelName={modelName} duration={duration} synthetic={synthetic} />
        <RunnerChip runner={runner} />
      </ContextGroup>
      <ConsumptionGroup tokenUsage={tokenUsage} computeUsage={computeUsage} usageMetricRecords={usageMetricRecords} budget={budget} />
    </>
  );
};

/** Shared by desktop telemetry and the expanded mobile summary. */
export const ConsumptionGroup: React.FC<Pick<ContextStripProps, 'tokenUsage' | 'computeUsage' | 'usageMetricRecords' | 'budget'>> = ({ tokenUsage, computeUsage, usageMetricRecords, budget }) => (
  <ContextGroup label="Consumption">
    <TokenUsageChip tokenUsage={tokenUsage ?? {}} />
    <UsageMetricsChip usageMetricRecords={usageMetricRecords ?? []} />
    {budget && (budget.capUsd !== null || budget.spentUsd > 0) && <BudgetChip budget={budget} />}
    <ComputeUsageChip computeUsage={computeUsage} />
  </ContextGroup>
);

/** Where the task lives: repository (unless shown on its own), pull request, issue, commit, then who it is assigned to. */
const GitGroup: React.FC<{
  taskInfo: TaskInfo | null;
  prInfo?: { url?: string; number?: number };
  commitInfo?: { shortHash: string; url: string };
  assignment?: TaskAssignment;
  /** Whether the repository leads the group; the desktop header gives it a block of its own instead. */
  repository: boolean;
}> = ({ taskInfo, prInfo, commitInfo, assignment, repository }) => (
  <ContextGroup label="Git context">
    {repository && taskInfo && <RepoIdentity taskInfo={taskInfo} />}
    {prInfo?.url && <PRInfoChip prInfo={prInfo} />}
    {Boolean(taskInfo?.number) && <IssuePRChip taskInfo={taskInfo!} />}
    {taskInfo?.type === 'pr-comment' && Boolean(taskInfo.issueNumber) && <LinkedIssueChip taskInfo={taskInfo} />}
    {commitInfo?.shortHash && commitInfo.url && <CommitInfoChip commitInfo={commitInfo} />}
    {assignment?.taskId && <AssignmentControl assignment={assignment} />}
    <AttemptLineage taskInfo={taskInfo} />
  </ContextGroup>
);

/**
 * The collapsed mobile header's one line: the pull request, then the task's
 * title, truncated. Scrolled down a task, the title is what you lose track of;
 * the repository is only the fallback for a task without one.
 */
const CompactTitleLine: React.FC<{ taskInfo: TaskInfo | null; prInfo?: { url?: string; number?: number }; heading?: boolean }> = ({ taskInfo, prInfo, heading }) => {
  const pr = prInfo?.url
    ? { url: prInfo.url, number: prInfo.number }
    : taskInfo?.type === 'pr-comment' && taskInfo.number
      ? { url: `https://github.com/${taskInfo.repoOwner}/${taskInfo.repoName}/pull/${taskInfo.number}`, number: taskInfo.number }
      : null;
  const title = getDisplayTitle(taskInfo?.title);
  const repo = taskInfo ? `${taskInfo.repoOwner}/${taskInfo.repoName}` : undefined;
  const label = title.text || repo;
  return (
    <div className="flex min-w-0 flex-1 items-center gap-1.5 text-sm">
      {pr && (
        <span className="flex flex-none items-center font-mono text-xs text-green-700">
          <a
            href={pr.url}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`PR #${pr.number}`}
            className="inline-flex items-center gap-1 rounded py-0.5 transition-colors hover:underline"
          >
            <GitPullRequest size={12} aria-hidden="true" />
            #{pr.number}
          </a>
          {label && <span aria-hidden="true">:</span>}
        </span>
      )}
      {label && React.createElement(heading ? 'h2' : 'span', {
        className: 'min-w-0 max-w-[280px] truncate font-medium text-gray-900 sm:max-w-none',
        title: title.text ? title.tooltip : repo,
      }, label)}
    </div>
  );
};

/** Mobile keeps repository and PR identity together, with secondary Git links beside it. */
export const MobileGitContext: React.FC<Pick<ContextStripProps, 'taskInfo' | 'prInfo' | 'commitInfo'>> = ({ taskInfo, prInfo, commitInfo }) => {
  if (!taskInfo) return null;
  const repoUrl = `https://github.com/${taskInfo.repoOwner}/${taskInfo.repoName}`;
  const pr = prInfo?.url ? prInfo : taskInfo.type === 'pr-comment' && taskInfo.number
    ? { url: `${repoUrl}/pull/${taskInfo.number}`, number: taskInfo.number } : null;
  return (
    // At least 9rem, or the line to itself: the repository may truncate, the PR number never does.
    <div role="group" aria-label="Git context" className="flex min-w-0 flex-[1_1_9rem] flex-wrap items-center gap-1 text-xs [&>a]:shrink-0 [&>span]:max-w-full [&>span]:flex-wrap">
      <a href={pr?.url || repoUrl} target="_blank" rel="noopener noreferrer"
        title={`${taskInfo.repoOwner}/${taskInfo.repoName}${pr ? ` PR #${pr.number}` : ''}`}
        className="!shrink inline-flex min-w-0 max-w-full items-center gap-1 rounded bg-green-50 px-1.5 py-0.5 text-green-700">
        {pr ? <GitPullRequest size={12} className="shrink-0" /> : <GitHubIcon size={12} className="shrink-0" />}
        <span className="truncate font-medium">{taskInfo.repoName}</span>
        {pr && <span className="shrink-0 font-mono">#{pr.number}</span>}
        <ExternalLink size={10} className="shrink-0 opacity-60" />
      </a>
      {Boolean(taskInfo.number) && (taskInfo.type !== 'pr-comment' || taskInfo.number !== pr?.number) && <IssuePRChip taskInfo={taskInfo} />}
      <LinkedIssueChip taskInfo={taskInfo} />
      {commitInfo && <CommitInfoChip commitInfo={commitInfo} />}
      <AttemptLineage taskInfo={taskInfo} />
    </div>
  );
};

export const MobilePeopleRuntime: React.FC<Pick<ContextStripProps, 'assignment' | 'modelName' | 'duration' | 'synthetic' | 'runner'>> = ({ assignment, modelName, duration, synthetic, runner }) => (
  <div data-testid="task-mobile-people-runtime" className="flex min-w-0 flex-wrap items-center justify-between gap-2">
    {assignment?.taskId && <AssignmentControl assignment={assignment} dense />}
    <div role="group" aria-label="Execution runtime" className="ml-auto flex min-w-0 max-w-full shrink-0 flex-wrap items-center justify-end gap-1 whitespace-nowrap [&>span]:text-[10px] [&>span]:leading-3">
      <ModelChip modelName={modelName} duration={duration} synthetic={synthetic} compact />
      <RunnerChip runner={runner} compact />
    </div>
  </div>
);

interface ContextStripProps {
  taskInfo: TaskInfo | null;
  modelName: string;
  prInfo?: { url?: string; number?: number };
  commitInfo?: { shortHash: string; url: string };
  duration?: number | null;
  tokenUsage?: TokenUsage;
  /** What the run's sandbox consumed (wall time, CPU, memory, compute cost). */
  computeUsage?: ComputeUsage;
  runner?: string;
  usageMetricRecords?: UsageMetricRecord[];
  /** Estimated spend against the run's spend cap. */
  budget?: TaskBudget | null;
  synthetic?: boolean;
  /** Mobile only: the collapsed header's one line, the pull request then the task's title, truncated. */
  mobileCompact?: boolean;
  /** Compact only: the title is the page's heading, as when the compact line stands in for the full header. */
  compactHeading?: boolean;
  /**
   * One part of the strip: `repository` is the repository on its own,
   * `git` is the rest of where the task lives (PR, issue, commit),
   * `telemetry` is how its run went (model, duration, consumption).
   */
  part?: 'repository' | 'git' | 'telemetry';
  /** Telemetry only: what leads the line, e.g. which run it describes. */
  lead?: React.ReactNode;
  /** Git only: the task's assignment; shown when it names the task it belongs to. */
  assignment?: TaskAssignment;
}

const ContextStrip: React.FC<ContextStripProps> = ({
  taskInfo,
  modelName,
  prInfo,
  commitInfo,
  duration,
  tokenUsage,
  computeUsage,
  usageMetricRecords,
  budget,
  synthetic,
  mobileCompact,
  compactHeading,
  part,
  lead,
  assignment,
  runner,
}) => {
  if (mobileCompact) return <CompactTitleLine taskInfo={taskInfo} prInfo={prInfo} heading={compactHeading} />;
  if (part === 'repository') return taskInfo ? <RepoIdentity taskInfo={taskInfo} /> : null;

  const showGit = part !== 'telemetry';
  const showTelemetry = part !== 'git';
  return (
    <div className={`flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 text-sm text-gray-600${part === 'git' ? '' : ' flex-1'}`}>
      {showGit && (
        <GitGroup taskInfo={taskInfo} prInfo={prInfo} commitInfo={commitInfo} assignment={assignment} repository={part !== 'git'} />
      )}
      {showTelemetry && (
        <TelemetryGroups
          modelName={modelName}
          duration={duration}
          synthetic={synthetic}
          tokenUsage={tokenUsage}
          computeUsage={computeUsage}
          usageMetricRecords={usageMetricRecords}
          budget={budget}
          lead={lead} runner={runner}
        />
      )}
    </div>
  );
};

export default ContextStrip;
