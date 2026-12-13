import { useMemo, useState } from 'react';
import { TASK_QUEUE_COLUMNS, type TaskColumn } from './rowModel';

export const OPTIONAL_TASK_COLUMNS = TASK_QUEUE_COLUMNS.filter(column => column !== 'Task / PR' && column !== 'Status');
type OptionalColumn = typeof OPTIONAL_TASK_COLUMNS[number];

const STORAGE_KEY = 'propr.tasks.hiddenColumns.v1';
const DEFAULT_HIDDEN: readonly TaskColumn[] = ['Assignees'];

// Store only the hidden fields, not a second schema or a copy of the user's query.
function readHidden(): readonly TaskColumn[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null');
    if (Array.isArray(saved) && saved.every(column => OPTIONAL_TASK_COLUMNS.includes(column))) return saved;
  } catch { /* Corrupt or unavailable storage must not block the list. */ }
  return DEFAULT_HIDDEN;
}

/** A local display preference, independent of filters, paging and task selection. */
export function useTaskColumns() {
  const [hidden, setHidden] = useState(readHidden);
  const columns = useMemo(() => TASK_QUEUE_COLUMNS.filter(column => !hidden.includes(column)), [hidden]);

  const update = (next: readonly TaskColumn[]) => {
    setHidden(next);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch { /* Session-only when browser storage is disabled. */ }
  };
  return {
    columns,
    toggle: (column: OptionalColumn) => update(hidden.includes(column)
      ? hidden.filter(item => item !== column)
      : [...hidden, column]),
    reset: () => update(DEFAULT_HIDDEN),
  };
}

export type TaskColumnSettings = ReturnType<typeof useTaskColumns>;
