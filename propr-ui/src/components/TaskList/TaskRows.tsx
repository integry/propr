import { formatDateTime } from '../../utils/dateFormat';
import React from 'react';
import { Link } from 'react-router-dom';
import { ChevronDown, Images } from 'lucide-react';
import type { Task } from './types';
import { getStatusPill, getDisplayStatus, formatRelativeTime, openRow, taskDuration } from './utils.tsx';
import { ProviderLogo } from '../ui/ProviderLogo';
import { ReferenceChip, TaskIdChip } from './ReferenceChips';
import { WorkTypeBadge } from '../Dashboard/sectionPrimitives';
import { getModelDisplayName } from '../../utils/modelDisplay';
import { RunTrack } from './RunTrack';
import { ScoreBadge } from './ScoreBadge';
import { RepositoryChip } from '../ui/RepositoryChip';
import { AssigneeStack } from '../AssigneeList';
import {
  buildTaskRuns, describeRun, ledgerSummary, LOW_SCORE, pluralize, RUN_TRACK_LIMIT, rowContainsTask,
  rowScore, runScore, SELECTED_ROW_CLASSES, taskPath, type TaskColumn,
  type TaskRowView, type TaskRunView,
} from './rowModel';

// Prefer catalog labels (including version punctuation), with a readable fallback
// for custom models. The logo already identifies the provider.
const getTaskModelLabel = (model: string, provider: string): string => {
  if (!model) return provider;
  const name = getModelDisplayName(model, { compactAntigravity: true });
  const label = name.replace(/^(?:claude|anthropic|openai|google|opencode|antigravity)[ /-]+/i, '');
  return name === model
    ? label.replace(/[-_]+/g, ' ').replace(/\b[a-z]/g, letter => letter.toUpperCase())
    : label;
};

/** A plain left click: modified and middle clicks keep the link's own behaviour (new tab, new window). */
const isPlainPrimaryClick = (event: React.MouseEvent) =>
  event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;

export const TaskUpdated: React.FC<{ task: Task }> = ({ task }) => {
  const updated = task.updatedAt || task.createdAt;
  return <time dateTime={updated} title={formatDateTime(updated)}>{formatRelativeTime(updated)}</time>;
};

/**
 * The one entity chip a row leads with: the pull request, else the issue, else
 * the task id. A linked issue is named in the chip's tooltip rather than as a
 * second chip, so the title starts at the same place on every row.
 */
export const TaskPrimaryChip: React.FC<{ task: Task; prNumber?: number | null }> = ({ task, prNumber }) => {
  const issue = task.linkedIssueNumber || task.issueNumber;
  if (prNumber) {
    const linked = issue && issue !== prNumber ? ` · Issue #${issue}` : '';
    return <ReferenceChip title={`Pull request #${prNumber}${linked}`}>PR #{prNumber}</ReferenceChip>;
  }
  if (issue) return <ReferenceChip title={`Issue #${issue}`}>Issue #{issue}</ReferenceChip>;
  return <TaskIdChip task={task} />;
};

/**
 * Visual evidence is announced, not drawn: thumbnails in a dense list render as
 * empty wireframes or black boxes until they load, and they break the row height.
 */
export const PreviewCountBadge: React.FC<{
  count: number;
  /** `[🖼 2]`: the noun is left to the tooltip and screen readers, so the chip fits beside the entity chip. */
  compact?: boolean;
}> = ({ count, compact = false }) => count > 0 ? (
  <span
    data-testid="preview-count"
    className="inline-flex flex-none items-center gap-1 whitespace-nowrap rounded-sm border border-slate-200 bg-slate-50 px-1.5 py-0.5 font-mono text-[11px] leading-4 text-slate-600"
    title={`${pluralize(count, 'published visual preview')} — open the task to view`}
  >
    <Images className="h-3 w-3" aria-hidden="true" />
    {compact
      ? <>{count}<span className="sr-only">{count === 1 ? ' preview' : ' previews'}</span></>
      : pluralize(count, 'preview')}
  </span>
) : null;

export const TaskAgent: React.FC<{ task: Task }> = ({ task }) => {
  const agent = task.llmProvider || '';
  const model = task.model || task.modelName || '';
  if (!agent && !model) return <span className="text-xs text-slate-400">Unknown Model</span>;
  const label = getTaskModelLabel(model, agent);
  return (
    <span className="flex min-w-0 items-center gap-1.5 text-[13px] leading-5 text-slate-700" title={[agent, model ? getModelDisplayName(model) : ''].filter(Boolean).join(' · ')}>
      <ProviderLogo provider={agent || model} className="h-3.5 w-3.5 flex-none" />
      <span className="truncate">{label}</span>
    </span>
  );
};

/**
 * Unless held to one line, long titles wrap to a second line instead of being cut off mid-word. An
 * unbroken run of characters (a file path, a URL) breaks wherever it has to,
 * so it wraps inside the title column rather than pressing on the columns
 * beside it.
 *
 * The title is a real link to the task page, so Ctrl/Cmd-click, middle-click
 * and "open in new tab" work. A plain click is handed to `onRowClick`, which
 * either opens the task beside the list or navigates to it.
 */
export const TaskTitleLink: React.FC<{
  title: string;
  tooltip: string;
  taskId: string;
  onRowClick: (id: string) => void;
  /** The link for the task open beside the list. */
  selected?: boolean;
  /** Hold the title to one line, ending in `…`, where the row is a scanning card rather than a ledger row. */
  singleLine?: boolean;
  className?: string;
}> = ({ title, tooltip, taskId, onRowClick, selected = false, singleLine = false, className = 'min-w-0 flex-1' }) => (
  <Link
    to={taskPath(taskId)}
    aria-current={selected || undefined}
    className={`task-title block text-left text-sm font-semibold text-slate-900 ${className}`}
    title={tooltip}
    onClick={event => {
      event.stopPropagation();
      if (!isPlainPrimaryClick(event)) return;
      event.preventDefault();
      if (event.detail > 0 && window.getSelection()?.toString()) return;
      onRowClick(taskId);
    }}
  >
    <span className={singleLine ? 'block truncate' : 'line-clamp-2 [overflow-wrap:anywhere]'}>{title}</span>
  </Link>
);

/**
 * The ledger's REPO cell: the shared repository chip, short name with the
 * full slug in its tooltip, as on every other list and detail.
 */
export const TaskRepository: React.FC<{ row: TaskRowView }> = ({ row }) => (
  <span data-testid="task-repository" className="block min-w-0 leading-4">
    <RepositoryChip repository={row.repository} label={row.repositoryName} className="task-repo-name" />
  </span>
);

/**
 * The ledger's ASSIGNEES cell: overlapping avatars, capped with a `+N`, so the
 * cell stays one avatar tall however many people the task is assigned to; an
 * unassigned task shows the em dash.
 */
export const TaskAssignees: React.FC<{ row: TaskRowView }> = ({ row }) => (
  <span data-testid="task-assignees" className="flex min-w-0 items-center">
    <AssigneeStack assignees={row.assignees} variant="compact" />
  </span>
);

/** The ledger's SCORE cell: the task's newest review score, or a dash when no review scored it. */
export const TaskScore: React.FC<{ row: TaskRowView; hideEmpty?: boolean }> = ({ row, hideEmpty = false }) => {
  const score = rowScore(row);
  if (score == null) return hideEmpty ? null : <span className="text-xs text-slate-400" aria-label="No score">—</span>;
  return (
    <span title={`Review score: ${score}/10`} aria-label={`Review score: ${score}/10`}
      className={`whitespace-nowrap text-[13px] font-semibold tabular-nums ${score <= LOW_SCORE ? 'text-amber-700' : 'text-slate-700'}`}>
      {score}<span className="text-xs font-normal text-slate-500">/10</span>
    </span>
  );
};

/** Run statuses worth calling out in the timeline; a finished run says nothing new. */
const QUIET_RUN_STATUSES = new Set(['completed', 'merged']);

/**
 * The task's runs as a bounded trend: `[+4] ●──■──■──⟳`, the newest four runs
 * marked by outcome. The row is the task, so its runs are summarized rather
 * than listed under it. Where the task opens beside the list, the pane's
 * timeline moves between them and the track only shows the trend, as it does
 * on a card, which never opens its runs in place. Where a ledger row's click
 * leaves the list instead, the track is the one way to reach an earlier run,
 * so it opens them in place.
 */
export const RunCountChip: React.FC<{
  row: TaskRowView;
  /** Given, the track is a toggle that opens the runs under the row; omitted, it only shows the trend. */
  toggle?: {
    expanded: boolean;
    runsId: string;
    onToggle: (groupKey: string, e: React.MouseEvent) => void;
  };
}> = ({ row, toggle }) => {
  const runs = buildTaskRuns(row);
  const label = pluralize(runs.length, 'run');
  const description = `${label}: ${runs.slice(-RUN_TRACK_LIMIT).map(describeRun).join(', ')}`;
  if (!toggle) {
    return (
      <span data-testid="run-count" role="img" aria-label={label} title={description} className="inline-flex flex-none items-center">
        <RunTrack runs={runs} />
      </span>
    );
  }
  const { expanded, runsId, onToggle } = toggle;
  return (
    <button
      type="button"
      data-testid="run-count"
      aria-label={label}
      title={description}
      aria-expanded={expanded}
      aria-controls={runsId}
      onClick={event => onToggle(row.key, event)}
      className="task-rollup-toggle inline-flex h-5 items-center gap-0.5 rounded text-slate-500 hover:bg-slate-100 hover:text-slate-900"
    >
      {/* A fixed box, so the run timeline's rail can start exactly under the caret. */}
      <span aria-hidden="true" className="task-rollup-caret flex h-3 w-3 flex-none items-center justify-center">
        <ChevronDown className={`h-3 w-3 transition-transform ${expanded ? '' : '-rotate-90'}`} strokeWidth={2.5} />
      </span>
      <RunTrack runs={runs} />
    </button>
  );
};

/** Same outcome on the ledger and phone, even when there is no subtitle. */
export const TaskResult: React.FC<{ row: TaskRowView; card?: boolean }> = ({ row, card = false }) => {
  const summary = ledgerSummary(row);
  const review = row.task.reviewOutcome;
  const attention = ['completed', 'merged'].includes(row.task.status) && (review === 'findings' || review === 'reviewer_failed');
  return (
    <span className="task-result flex min-w-0 items-center gap-1.5 text-xs leading-5 text-slate-500">
      {row.type && <span data-testid="work-type-badge" className="task-work-type flex-none text-[10px] font-semibold uppercase tracking-wide text-slate-600">{row.type}</span>}
      <span data-testid={card ? 'task-card-summary' : 'task-summary'} className={`min-w-0 truncate ${attention ? 'font-medium text-amber-700' : ''}`}
        title={summary}>{summary}</span>
      {!card && <PreviewCountBadge count={row.previewCount} compact />}
    </span>
  );
};

/**
 * The rolled-up runs of one row as a self-contained timeline hanging off the
 * toggle's caret: `when · what it did · summary · [ ■ 6 ]`. Each run reads as one cluster.
 * A review ends on its bracketed score, so the tree tells the review-and-fix
 * story (a `REVIEW [ ▲ 4 ]`, the fixes it asked for, a `REVIEW [ ■ 6 ]`) as
 * the task pane's timeline does. A fix scores nothing of its own and shows none.
 * Runs share the parent's repository and agent, so they borrow none of its cells.
 */
export const EarlierRunsList: React.FC<{
  id: string;
  runs: TaskRunView[];
  onRowClick: (taskId: string) => void;
  selectedTaskId?: string | null;
}> = ({ id, runs, onRowClick, selectedTaskId }) => (
  <ul id={id} aria-label="Earlier runs" className="task-earlier-runs">
    {runs.map(run => {
      const status = getDisplayStatus(run.task);
      const created = formatDateTime(run.task.createdAt);
      const selected = run.task.id === selectedTaskId;
      const score = runScore(run);
      return (
        <li key={run.task.id}>
          <button
            type="button"
            aria-current={selected || undefined}
            onClick={() => onRowClick(run.task.id)}
            className={`${selected ? `${SELECTED_ROW_CLASSES} ` : ''}task-run grid w-full min-w-0 items-center rounded-sm py-0.5 pl-1 text-left text-xs leading-5 text-slate-600 hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-teal-500`}
          >
            <time dateTime={run.task.createdAt} title={`${created} · took ${taskDuration(run.task)}`} className="whitespace-nowrap font-mono text-[11px] tabular-nums text-slate-500">
              {formatRelativeTime(run.task.createdAt)}
            </time>
            <span className="flex min-w-0 items-center gap-2">
              {/* The slot stays when a run names no action, so every summary starts at the same edge. */}
              <span className="w-20 flex-none">{run.type && <WorkTypeBadge type={run.type} compact />}</span>
              <span className={`task-run-summary min-w-0 truncate ${run.summarized ? 'text-slate-700' : 'text-slate-500'}`} title={run.delta}>{run.delta}</span>
              {!QUIET_RUN_STATUSES.has(status) && <span className="flex-none">{getStatusPill(status, run.type)}</span>}
              <PreviewCountBadge count={run.previewCount} />
              {score != null && <span data-testid="run-score" className="ml-auto flex-none"><ScoreBadge score={score} bracketed className="!w-auto !min-w-0 !max-w-none !text-xs" label="Review score" /></span>}
            </span>
          </button>
        </li>
      );
    })}
  </ul>
);

interface TaskQueueRowProps {
  columns: readonly TaskColumn[];
  row: TaskRowView;
  prNumber?: number | null;
  expanded: boolean;
  onRowClick: (taskId: string) => void;
  onToggle: (groupKey: string, e: React.MouseEvent) => void;
  selectedTaskId?: string | null;
  /** The task opens beside the list, whose timeline reaches its earlier runs. */
  selectsInPlace?: boolean;
}

/** One ledger row: TASK / PR · REPO · STATUS · AGENT · ASSIGNEES · DURATION · UPDATED · SCORE. */
export const TaskQueueRow: React.FC<TaskQueueRowProps> = ({ columns, row, prNumber, expanded, onRowClick, onToggle, selectedTaskId, selectsInPlace = false }) => {
  const { task } = row;
  const runSpan = columns.indexOf('Status') + 1;
  const runsId = `task-runs-${row.key.replace(/[^A-Za-z0-9_-]/g, '-')}`;
  const selected = rowContainsTask(row, selectedTaskId);
  return (
    <div role="presentation" className="border-b border-slate-200 last:border-0" data-testid="task-row">
      <div
        role="row"
        aria-selected={selected}
        className={`task-queue-grid task-queue-row cursor-pointer py-2.5 transition-colors ${selected ? SELECTED_ROW_CLASSES : 'hover:bg-teal-50/50'}`}
        onClick={event => openRow(event, task.id, onRowClick)}
      >
        <div role="cell" className="task-identity grid min-w-0 items-start">
          <div className="task-reference flex flex-col items-start gap-0.5 border-r border-slate-200 pr-1.5">
            <TaskPrimaryChip task={task} prNumber={prNumber} />
            {row.earlierRuns.length > 0 && (
              <RunCountChip row={row} toggle={selectsInPlace ? undefined : { expanded, runsId, onToggle }} />
            )}
          </div>
          <div className="grid min-w-0 gap-0.5">
            <TaskTitleLink title={row.title} tooltip={row.fullTitle} taskId={task.id} onRowClick={onRowClick} selected={selected} singleLine />
            <TaskResult row={row} />
          </div>
        </div>
        {columns.includes('Repo') && <div role="cell" className="min-w-0"><TaskRepository row={row} /></div>}
        <div role="cell" className="min-w-0">{getStatusPill(getDisplayStatus(task), row.type)}</div>
        {columns.includes('Agent') && <div role="cell" className="min-w-0"><TaskAgent task={task} /></div>}
        {columns.includes('Assignees') && <div role="cell" className="min-w-0"><TaskAssignees row={row} /></div>}
        {columns.includes('Duration') && <div role="cell" className="truncate text-right text-[13px] tabular-nums text-slate-700">{taskDuration(task)}</div>}
        {columns.includes('Updated') && (
          <div role="cell" className="truncate text-right text-xs tabular-nums text-slate-500">
            <TaskUpdated task={task} />
          </div>
        )}
        {columns.includes('Score') && <div role="cell" className="text-right"><TaskScore row={row} /></div>}
      </div>
      {!selectsInPlace && expanded && row.earlierRuns.length > 0 && (
        <div role="row" className="task-queue-grid pb-2">
          <div role="cell" aria-colspan={runSpan} style={{ gridColumn: `1 / span ${runSpan}` }} className="min-w-0">
            <EarlierRunsList id={runsId} runs={row.earlierRuns} onRowClick={onRowClick} selectedTaskId={selectedTaskId} />
          </div>
        </div>
      )}
    </div>
  );
};
