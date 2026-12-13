import React from 'react';
import { getStatusPill, getDisplayStatus, openRow, taskDuration } from './utils.tsx';
import {
  PreviewCountBadge, RunCountChip, TaskAgent, TaskPrimaryChip, TaskResult,
  TaskScore, TaskTitleLink, TaskUpdated,
} from './TaskRows';
import { AssigneeList } from '../AssigneeList';
import { RepositoryChip } from '../ui/RepositoryChip';
import { rowContainsTask, SELECTED_ROW_CLASSES, type TaskRowView } from './rowModel';

interface MobileTaskCardProps {
  row: TaskRowView;
  prNumber?: number | null;
  onRowClick: (taskId: string) => void;
  selectedTaskId?: string | null;
  /** When the task and list are side by side, hold titles to one line. */
  selectsInPlace?: boolean;
}

/**
 * The compact form of the ledger. A wide pane shares the result line with
 * metadata; narrow panes let the result have its own line. No row clips
 * wrapped metadata. The run track is not a tiny touch control: tapping
 * anywhere opens the task and its timeline, not a nested list.
 */
export const MobileTaskCard: React.FC<MobileTaskCardProps> = ({ row, prNumber, onRowClick, selectedTaskId, selectsInPlace = false }) => {
  const { task } = row;
  const selected = rowContainsTask(row, selectedTaskId);
  const duration = taskDuration(task);
  // Keep at least the first ten characters. Chips and dates can wrap before
  // a narrow screen would turn a short repository name into a single letter.
  const repositoryMin = `${Math.min(row.repositoryName.length, 10)}ch`;
  return (
    <div
      data-testid="task-card"
      aria-current={selected || undefined}
      onClick={event => openRow(event, task.id, onRowClick)}
      className={`cursor-pointer px-4 ${selected ? SELECTED_ROW_CLASSES : 'hover:bg-teal-50/50 active:bg-teal-50'}`}
    >
      <div data-testid="task-card-body" className="border-b border-slate-100 py-3">
        <div className="flex min-w-0 flex-col gap-1.5">
          <div data-testid="task-card-heading" className="flex min-h-5 min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500">
            <span data-testid="task-card-entity" className="task-reference flex h-5 flex-none items-center"><TaskPrimaryChip task={task} prNumber={prNumber} /></span>
            {row.previewCount > 0 && <span className="flex h-5 flex-none items-center"><PreviewCountBadge count={row.previewCount} compact /></span>}
            <span data-testid="task-card-repository" className="flex h-5 min-w-0 max-w-max grow items-center font-mono" style={{ minWidth: repositoryMin, flexBasis: repositoryMin }}>
              <RepositoryChip repository={row.repository} label={row.repositoryName} className="task-repo-name min-w-0" />
            </span>
            <span data-testid="task-card-status" className="flex h-5 max-w-full items-center">{getStatusPill(getDisplayStatus(task), row.type)}</span>
            <span data-testid="task-card-age" className="ml-auto flex-none whitespace-nowrap tabular-nums">
              <TaskUpdated task={task} />
            </span>
          </div>
          <TaskTitleLink title={row.title} tooltip={row.fullTitle} taskId={task.id} onRowClick={onRowClick} selected={selected} singleLine={selectsInPlace} className="min-w-0" />
          <div className="task-card-detail flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
            <TaskResult row={row} card />
            <div data-testid="task-card-meta" className="flex min-w-0 max-w-full flex-wrap items-center gap-x-2.5 gap-y-1 text-xs leading-5 text-slate-600">
              {row.earlierRuns.length > 0 && <RunCountChip row={row} />}
              <span className="flex min-w-0 max-w-[9rem]"><TaskAgent task={task} /></span>
              {row.assignees.length > 0 && (
                <span data-testid="task-card-assignees" className="flex min-w-0 max-w-[10rem] items-center">
                  <AssigneeList assignees={row.assignees} variant="compact" className="flex-nowrap" />
                </span>
              )}
              {duration !== '—' && <span className="whitespace-nowrap tabular-nums" title="Run time">{duration}</span>}
              <TaskScore row={row} hideEmpty />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
