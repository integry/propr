import { stripStatusSlot } from '@propr/shared';
import type { Task } from './types';
import { Ban, Circle, CircleCheck, CircleX, Clock3, GitMerge, LoaderCircle } from 'lucide-react';

/**
 * Checks if a task should be visually dimmed based on its plan issue status.
 * Tasks with 'merged' or 'closed' status are dimmed to indicate completion.
 */
export const shouldDimTask = (task: Task): boolean => {
  const status = task.planIssueStatus?.toLowerCase();
  return status === 'merged' || status === 'closed';
};

/**
 * Extracts a clean title for document/browser tab display.
 * Transforms titles like "Followup: [870 by Claude Opus] Update checkout..."
 * to "870: Update checkout..."
 *
 * @param title - The full task title
 * @param issueNumber - Optional issue number to use if extraction fails
 * @returns Clean title in format "issueId: title" or the original title if no pattern matches
 */
/**
 * The title without a PR status slot (`🔨 `, `✅❽ `), at its start or right
 * after a `Followup:` / `New Issue:` prefix.
 */
const withoutStatusSlot = (title: string): string => {
  const unslotted = stripStatusSlot(title);
  const prefix = /^(?:Followup:|New Issue:)\s*/i.exec(unslotted);
  return prefix ? prefix[0] + stripStatusSlot(unslotted.slice(prefix[0].length)) : unslotted;
};

export const getCleanDocumentTitle = (title: string | undefined, issueNumber?: number): string => {
  if (!title) return issueNumber ? `Task #${issueNumber}` : 'Task';
  title = withoutStatusSlot(title);

  // Pattern: "Followup: [870 by Claude Opus] Title here" or "New Issue: [870 by Claude Opus] Title here"
  // Extract issue number and clean title
  const bracketPattern = /^(?:Followup:|New Issue:)?\s*\[(\d+)\s+by\s+[^\]]+\]\s*(.+)$/i;
  const match = title.match(bracketPattern);

  if (match) {
    const [, extractedIssueId, cleanTitle] = match;
    return `${extractedIssueId}: ${cleanTitle.trim()}`;
  }

  // If no bracket pattern but we have "Followup:" or "New Issue:" prefix, strip it
  const prefixPattern = /^(?:Followup:|New Issue:)\s*(.+)$/i;
  const prefixMatch = title.match(prefixPattern);
  if (prefixMatch && issueNumber) {
    return `${issueNumber}: ${prefixMatch[1].trim()}`;
  }

  // Return original title if no patterns match
  return title;
};

/**
 * Status shown for a task row. A completed run whose pull request has since
 * merged reads as merged: that is the state an engineer scans the ledger for.
 */
export const getDisplayStatus = (task: Task): string =>
  task.status === 'completed' && (task.planIssueStatus?.toLowerCase() === 'merged' || task.prState === 'merged') ? 'merged' : task.status;

// A review with findings still completed. Its result belongs under the title;
// this column only reports the lifecycle of the run.
function statusPresentation(status: string, runType?: string | null) {
  switch (status) {
    case 'completed':
      return { label: 'Completed', icon: CircleCheck, color: 'text-emerald-700' };
    case 'merged':
      return { label: 'Merged', icon: GitMerge, color: 'text-teal-700' };
    case 'failed':
      return { label: 'Failed', icon: CircleX, color: 'text-red-700' };
    case 'cancelled':
      return { label: 'Cancelled', icon: Ban, color: 'text-slate-600' };
    case 'active':
    case 'implementing':
    case 'claude_execution':
    case 'processing':
    case 'post_processing':
      return { label: runType?.toLowerCase() === 'review' ? 'Review' : 'Implementing', icon: LoaderCircle, color: 'text-blue-700' };
    case 'waiting':
    case 'pending':
    case 'queued':
      return { label: 'Pending', icon: Clock3, color: 'text-violet-700' };
    default:
      return { label: status, icon: Circle, color: 'text-slate-600' };
  }
}

export const getStatusPill = (status: string, runType?: string | null) => {
  const { label, icon: Icon, color } = statusPresentation(status, runType);
  return (
    <span className={`inline-flex max-w-full items-center gap-1.5 whitespace-nowrap text-xs font-medium ${color}`} title={label}>
      <Icon aria-hidden="true" size={15} strokeWidth={2.2}
        data-testid={status === 'merged' ? 'status-merged-icon' : undefined}
        className={Icon === LoaderCircle ? 'shrink-0 motion-safe:animate-spin' : 'shrink-0'} />
      <span className="truncate">{label}</span>
    </span>
  );
};

/** The shared relative age (`5m ago`, `Nov 2, 2026`); see `utils/dateFormat.ts`. */
export { formatRelativeTime } from '../../utils/dateFormat';

/**
 * Elapsed time in the largest two units it actually needs.
 *
 * Seconds matter for a run that started a moment ago and stop mattering long
 * before minutes run out: `240m 00s` is a raw minute count printed rather than
 * a duration read, and nobody divides by sixty in their head to learn that a
 * task has been going for four hours. So each unit hands over once the one
 * above it is whole — `45m 12s`, then `4h 00m`, then `2d 06h` — and the value
 * stays two fields wide at every scale, which is what keeps a column of them
 * straight.
 */
export const formatDuration = (startTime: string | null | undefined, endTime: string | null | undefined): string => {
  if (!startTime) return '--';

  const end = endTime ? new Date(endTime) : new Date();
  const duration = Math.max(0, end.getTime() - new Date(startTime).getTime());

  const totalMinutes = Math.floor(duration / 60000);
  const totalHours = Math.floor(totalMinutes / 60);
  const pad = (value: number): string => value.toString().padStart(2, '0');

  if (totalHours >= 24) return `${Math.floor(totalHours / 24)}d ${pad(totalHours % 24)}h`;
  if (totalMinutes >= 60) return `${totalHours}h ${pad(totalMinutes % 60)}m`;

  const seconds = Math.floor((duration % 60000) / 1000);
  return `${totalMinutes}m ${pad(seconds)}s`;
};

// Keep text selection and nested controls independent of the row click target.
export const openRow = (event: React.MouseEvent, taskId: string, onRowClick: (id: string) => void) => {
  if ((event.target as Element).closest('a, button, input, select, textarea, [role="button"]')) return;
  if (window.getSelection()?.toString()) return;
  onRowClick(taskId);
};

export const taskDuration = (task: Task) => {
  if (['waiting', 'pending', 'queued'].includes(task.status)) return '—';
  if (!task.completedAt && ['completed', 'merged', 'failed', 'cancelled'].includes(task.status)) return '—';
  return formatDuration(task.processedAt || task.createdAt, task.completedAt);
};
