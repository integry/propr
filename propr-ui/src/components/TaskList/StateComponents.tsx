import React, { useMemo } from 'react';
import type { TaskGroup } from './types';
import { TaskQueueRow } from './TaskRows';
import { MobileTaskCard } from './MobileTaskCard';
import { buildTaskRow, TASK_QUEUE_COLUMNS, type TaskColumn } from './rowModel';
import { RepositoryListScope } from '../ui/RepositoryChip';
import { ListSkeleton } from '../ui/Skeleton';
import { SystemAlert } from '../ui/SystemAlert';
import './task-queue.css';

/** Renders the first read of the task list as feed rows for dashboard integration */
export const DashboardLoadingState: React.FC = () => (
  <ListSkeleton rows={4} layout="row" label="Loading tasks…" className="p-4" data-testid="tasks-skeleton" />
);

/**
 * Renders a full-page read as table columns. It fills the body under the Tasks
 * header, which stays mounted so a search or filter keeps its focus while the
 * next scope loads.
 */
export const FullPageLoadingState: React.FC = () => (
  <div className="min-h-0 flex-1 overflow-auto px-6 py-6">
    <ListSkeleton rows={8} layout="table" columns={4} label="Loading tasks…" data-testid="tasks-skeleton" />
  </div>
);

/** Renders a simple error message for dashboard integration */
export const DashboardErrorState: React.FC<{ error: string }> = ({ error }) => (
  <SystemAlert>Error loading tasks: {error}</SystemAlert>
);

/** Renders a full-page error state in the body under the Tasks header */
export const FullPageErrorState: React.FC<{ error: string }> = ({ error }) => (
  <div className="min-h-0 flex-1 overflow-auto px-6 py-6">
    <SystemAlert>Error loading tasks: {error}</SystemAlert>
  </div>
);

interface TaskTableContentProps {
  groupedTasks: TaskGroup[];
  /** Table preferences do not remove metadata from narrow cards. */
  columns?: readonly TaskColumn[];
  expandedGroups: Set<string>;
  onRowClick: (taskId: string) => void;
  onToggleGroup: (groupKey: string, e: React.MouseEvent) => void;
  /** The task open beside the list; its row is marked selected. */
  selectedTaskId?: string | null;
  /** A row click opens the task beside the list instead of navigating to it. */
  selectsInPlace?: boolean;
}

// The header, rows and open run histories inherit one template. Container
// widths follow a resized list pane, not the width of the browser.
const columnWidth: Record<TaskColumn, string> = {
  'Task / PR': 'minmax(0, 1fr)',
  Repo: 'clamp(7rem, 12cqi, 10rem)',
  Status: 'clamp(6.875rem, 9cqi, 8rem)',
  Agent: 'clamp(7.25rem, 12cqi, 12rem)',
  Assignees: '4.875rem',
  Duration: 'clamp(4rem, 6cqi, 4.5rem)',
  Updated: '5.25rem',
  Score: 'clamp(3rem, 4.5cqi, 3.25rem)',
};
const numericColumns: readonly TaskColumn[] = ['Duration', 'Updated', 'Score'];

/**
 * Renders the task ledger: a flat table where the list is wide enough for its fixed
 * metadata columns plus a readable title, and one card per group anywhere narrower.
 */
export const TaskTableContent: React.FC<TaskTableContentProps> = ({
  groupedTasks,
  columns = TASK_QUEUE_COLUMNS,
  expandedGroups,
  onRowClick,
  onToggleGroup,
  selectedTaskId,
  selectsInPlace = false,
}) => {
  const rows = useMemo(() => groupedTasks.map(group => ({ group, row: buildTaskRow(group) })), [groupedTasks]);

  const visible = TASK_QUEUE_COLUMNS.filter(column => column === 'Task / PR' || column === 'Status' || columns.includes(column));
  const grid = { '--task-grid': visible.map(column => columnWidth[column]).join(' ') } as React.CSSProperties;

  const ledger = (
    <div className="task-ledger">
      {/* Card View (phones and narrow panes) */}
      <div className="task-queue task-ledger-cards bg-white pt-1 sm:rounded-lg sm:border sm:border-slate-200">
        {/*
          The cards have no header row to scroll under, so a card leaving the top would be sliced
          against the toolbar's border. This fade, pinned to the top of the scroll area, lets it go
          out of view softly instead. It takes no space, so the first card starts where it did.
        */}
        <div aria-hidden="true" data-testid="task-cards-top-fade" className="pointer-events-none sticky top-0 z-10 -mb-2 h-2 bg-gradient-to-b from-white to-transparent" />
        {rows.map(({ group, row }) => (
          <MobileTaskCard
            key={group.key}
            row={row}
            prNumber={group.prNumber}
            onRowClick={onRowClick}
            selectedTaskId={selectedTaskId}
            selectsInPlace={selectsInPlace}
          />
        ))}
      </div>

      {/* Ledger */}
      <div role="table" aria-label="Tasks" className="task-queue task-ledger-table" style={grid}>
        <div role="rowgroup" className="sticky top-0 z-10 border-b border-slate-200 bg-slate-50">
          <div role="row" className="task-queue-grid py-2.5 text-[11px] font-semibold uppercase tracking-wide text-slate-600">
            {visible.map(column => (
              <span key={column} role="columnheader" className={numericColumns.includes(column) ? 'text-right' : undefined}>
                {column === 'Repo' ? 'Repository' : column}
              </span>
            ))}
          </div>
        </div>
        <div role="rowgroup">
          {rows.map(({ group, row }) => (
            <TaskQueueRow
              key={group.key}
              columns={visible}
              row={row}
              prNumber={group.prNumber}
              expanded={expandedGroups.has(group.key)}
              onRowClick={onRowClick}
              onToggle={onToggleGroup}
              selectedTaskId={selectedTaskId}
              selectsInPlace={selectsInPlace}
            />
          ))}
        </div>
      </div>
    </div>
  );
  return <RepositoryListScope repositories={rows.map(({ row }) => row.repository)}>{ledger}</RepositoryListScope>;
};
