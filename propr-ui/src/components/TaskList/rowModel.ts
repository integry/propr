/**
 * One ledger row per task group.
 *
 * The task list used to unroll every run of a pull request as its own nested
 * row under the newest one, so a single busy PR filled the screen and the page
 * boundary in the footer stopped meaning anything. A group is now one row: the
 * newest run carries the status, agent and duration, and the row counts its
 * runs in a track of their outcomes. A row is the task (the pull request or issue);
 * its runs are the agent sessions that worked on it, and the task pane beside
 * the list switches between them.
 *
 * Titles are written for GitHub, not for a ledger: `Ultrafix PR #2664: [2659 by
 * GPT-6 Astra] Stop work…` repeats the PR number that is already on the row as
 * a chip and carries the model tag in front of what the work is about. Both are
 * dropped, the workflow verb becomes the row's type, and a title that says
 * nothing (`Update`, `Followup: Update 3`) is never used to name the row.
 */

import { trustedPreviewMedia } from '@propr/shared';
import { PR_TITLE_STATUS_SLOT_PATTERN } from '@propr/shared';
import { splitWorkTitle } from '../Dashboard/workTitle';
import { ellipsizeHardCutTitle } from './displayTitle';
import { getDisplayStatus } from './utils.tsx';
import type { AttributedUser } from '@propr/shared';
import type { Task, TaskGroup } from './types';

/** Canonical column order, independent of the order the user toggled them. */
export const TASK_QUEUE_COLUMNS = ['Task / PR', 'Repo', 'Status', 'Agent', 'Assignees', 'Duration', 'Updated', 'Score'] as const;

export type TaskColumn = typeof TASK_QUEUE_COLUMNS[number];

export interface TaskRunView {
  task: Task;
  /**
   * What the run did (`Fix`, `Review`, `Test`), or null when nothing says so.
   * Never `Follow-up`: every earlier run is a follow-up, so the label told nothing.
   */
  type: string | null;
  /**
   * What this run changed. Never a repeat of the row title, never `Update`.
   * A run that recorded no summary states its outcome instead: whether it
   * pushed a commit, why it failed, or that it has not finished.
   */
  delta: string;
  /** False when the run recorded no summary and `delta` is its outcome. */
  summarized: boolean;
  previewCount: number;
}

export interface TaskRowView {
  key: string;
  task: Task;
  /** `owner/name`, for the tooltip and the icon. */
  repository: string;
  /**
   * The name alone, as the row shows it. The repository filter already scopes
   * the list to this instance's repositories, so the owner is the same on every
   * row and only costs the characters that tell repositories apart.
   */
  repositoryName: string;
  /** The entity the row is about: the PR or issue title, sanitized. */
  title: string;
  /** The same title without the `…` a legacy hard-cut title is given, for the tooltip. */
  fullTitle: string;
  type: string | null;
  /** The newest run's own summary, when it says more than the title. */
  detail: string | null;
  /**
   * What the newest run came to, when it recorded no summary: every row has a
   * line under its title, and every such line reads `[runs] · [type] what the
   * newest run did` (a failed run's reason, the commit it pushed), never a bare type.
   */
  outcome: string | null;
  previewCount: number;
  /**
   * Who the task is assigned to: everyone assigned on any run of the group,
   * newest run first and each user once. A group can join a linked issue and
   * pull request, which carry their own assignees, and the assignee filter
   * selects the group when any of its runs matches, so the row shows them all.
   */
  assignees: AttributedUser[];
  earlierRuns: TaskRunView[];
}

/** Model tags anywhere in a title: `[2659 by GPT-6 Astra]`, `[Fix by Claude Opus 4.6]`. */
const MODEL_TAG = /\s*\[(?:\d+|Goal|Fix|Review|Follow-?up|Ultrafix|Merge)\s+by\s+[^\]]+\]\s*/gi;

/** A leading entity reference the row already shows as a chip: `PR #2664:`, `Issue #12 -`, `#12:`. */
const LEADING_REFERENCE = /^(?:(?:PR|Pull request|Issue)\s*)?#\d+\s*[:\-–—]\s*/i;

/** Titles that name no work at all. */
const GENERIC_TITLE = /^(?:updates?|follow-?up|changes?|task|untitled(?: task| pull request)?)(?:\s+#?\d+)?\.?$/i;

/** Backend placeholders written before a run has produced anything. */
const PLACEHOLDER_SUBTITLE = /^(?:Preparing a PR\b|(?:Fix|Review|Ultrafix cycle|Follow-up) requested without additional context\.?$|Merge conflict resolution requested without conflict details\.?$)/i;

// GitHub automation puts private bookkeeping markers in comments. The API can
// cut a title or subtitle in the middle of a marker, leaving no closing token.
const withoutComments = (text: string) => text.replace(/<!--[\s\S]*?(?:-->|$)/g, ' ');

/**
 * Workflow labels that say a run happened, not what it did. A follow-up is
 * named after its summary instead: `Fix the seed test` is a fix. A summary
 * that leads with no action still gets a type, so the type column under the
 * titles never skips a row: a follow-up or PR comment run makes the changes a
 * reviewer asked for, which is a fix, and a continued run carries on
 * implementing.
 */
const GENERIC_TYPES = new Map([['follow-up', 'Fix'], ['continue', 'Implement'], ['pr comment', 'Fix']]);

/** Leading verbs of a run summary, and the action each one names. */
const SUMMARY_ACTIONS: ReadonlyArray<[RegExp, string]> = [
  [/^(?:re-?run|run|test|verify)\b/i, 'Test'],
  [/^(?:fix|fixes|fixed|resolve|resolves|address|addresses|repair|correct|patch|handle)\b/i, 'Fix'],
  [/^(?:review|reviewed|audit)\b/i, 'Review'],
  [/^(?:rebase|merge|merged)\b/i, 'Merge'],
];

/** The action a run took: its workflow type when that is specific, else what its summary leads with, else the workflow's usual action. */
function runAction(type: string | null, summary: string | null): string | null {
  const fallback = type ? GENERIC_TYPES.get(type.toLowerCase()) : null;
  if (type && !fallback) return type;
  const named = summary ? SUMMARY_ACTIONS.find(([pattern]) => pattern.test(summary))?.[1] : undefined;
  return named ?? fallback ?? null;
}

const isMeaningful = (text: string | null | undefined): text is string =>
  Boolean(text) && !GENERIC_TITLE.test(text!.trim());

interface SanitizedTitle {
  type: string | null;
  /** The title as shown: a legacy title cut mid-word ends in `…`. */
  title: string | null;
  /** The title before that `…` was added. */
  fullTitle: string | null;
}

/**
 * Strips workflow prefixes, duplicate entity references and model tags from a
 * title, and marks a title the backend cut mid-word with `…`.
 */
export function sanitizeTaskTitle(raw: string | null | undefined): SanitizedTitle {
  const work = splitWorkTitle(withoutComments(raw ?? ''));
  const title = (work.title ?? '')
    .replace(MODEL_TAG, ' ')
    .replace(LEADING_REFERENCE, '')
    .replace(PR_TITLE_STATUS_SLOT_PATTERN, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!title) return { type: work.type, title: null, fullTitle: null };
  return { type: work.type, title: ellipsizeHardCutTitle(title, raw?.trim()), fullTitle: title };
}

function cleanSubtitle(subtitle: string | null | undefined): string | null {
  const text = sanitizeTaskTitle(subtitle).title;
  if (!text || PLACEHOLDER_SUBTITLE.test(text) || !isMeaningful(text)) return null;
  return text;
}

export function previewCount(task: Task): number {
  return trustedPreviewMedia(task.previewMedia, 100).length;
}

/**
 * The row title is the newest meaningful title in the group. A legacy follow-up
 * is titled `Followup: Update 3`, so the group falls back to an older run (the
 * one that opened the issue or PR) and then to a run summary before giving up.
 */
function entityTitle(tasks: Task[]): { title: string; fullTitle: string } {
  for (const task of tasks) {
    const { title, fullTitle } = sanitizeTaskTitle(task.title);
    if (isMeaningful(title)) return { title, fullTitle: fullTitle ?? title };
  }
  for (const task of tasks) {
    const subtitle = cleanSubtitle(task.subtitle);
    if (subtitle) return { title: subtitle, fullTitle: sanitizeTaskTitle(task.subtitle).fullTitle ?? subtitle };
  }
  return { title: 'Untitled task', fullTitle: 'Untitled task' };
}

/** What a run changed and the action that names it, or null when it recorded nothing more specific. */
function runDelta(task: Task, rowTitle: string): { type: string | null; delta: string | null } {
  const { type: workflow, title } = sanitizeTaskTitle(task.title);
  const subtitle = cleanSubtitle(task.subtitle);
  const delta = subtitle && subtitle !== rowTitle ? subtitle
    : isMeaningful(title) && title !== rowTitle ? title
      : null;
  return { type: task.commandMode === 'review' ? 'Review' : task.commandMode === 'fix' ? 'Fix' : runAction(workflow, delta), delta };
}

/** One line of a failure reason; stack traces and log dumps stay on the task page. */
const firstLine = (text: string | null | undefined): string | null => withoutComments(text ?? '').trim().split('\n')[0].trim() || null;

/**
 * What an unsummarized run did, from the facts the run recorded. The status
 * pill beside it already names a failure or cancellation, so the text says
 * what came of it rather than repeating the state.
 */
export function runOutcome(task: Task): string {
  switch (task.status) {
    case 'completed':
    case 'merged':
      return task.commitHash
        ? `Pushed commit ${task.commitHash.slice(0, 7)}`
        : 'No code changes: finished without a commit';
    case 'failed':
      return firstLine(task.failedReason) ?? 'Stopped before reporting a result';
    case 'cancelled':
      return task.commitHash ? `Stopped after commit ${task.commitHash.slice(0, 7)}` : 'Stopped before committing changes';
    case 'waiting':
    case 'pending':
    case 'queued':
      return 'Waiting to start';
    default:
      return 'No result yet';
  }
}

/** Every assignee across the runs, newest run first, each user once by id. */
function groupAssignees(tasks: Task[]): AttributedUser[] {
  const byId = new Map<string, AttributedUser>();
  for (const task of tasks) {
    for (const user of task.assignees ?? []) {
      if (!byId.has(user.id)) byId.set(user.id, user);
    }
  }
  return [...byId.values()];
}

export function buildTaskRow(group: TaskGroup): TaskRowView {
  const [task, ...earlier] = group.tasks;
  const { title, fullTitle } = entityTitle(group.tasks);
  const newest = runDelta(task, title);
  return {
    key: group.key,
    task,
    repository: `${group.repoOwner}/${group.repoName}`,
    repositoryName: group.repoName,
    title,
    fullTitle,
    type: newest.type,
    detail: newest.delta,
    outcome: newest.delta ? null : runOutcome(task),
    previewCount: previewCount(task),
    assignees: groupAssignees(group.tasks),
    earlierRuns: earlier.map(run => {
      const { type, delta } = runDelta(run, title);
      return {
        task: run,
        type,
        delta: delta ?? runOutcome(run),
        summarized: delta !== null,
        previewCount: previewCount(run),
      };
    }),
  };
}

/**
 * What came of a run, as the list's run track and the task pane's timeline
 * mark it: a failure, a review that left findings to fix, a pass, a run still
 * in flight, one queued that has not started, or one that was stopped.
 */
export type RunOutcome = 'failed' | 'findings' | 'incomplete' | 'passed' | 'active' | 'waiting' | 'stopped';

/** Legacy threshold for the run track when no review outcome was supplied. */
export const LOW_SCORE = 6;

/**
 * Whether a run is a review. Only a review scores the code: a fix writes
 * commits, so a score recorded against it (the ultrafix loop's) is not its own
 * and is never shown on it.
 */
export const isReviewRun = (type: string | null | undefined): boolean => type?.toLowerCase() === 'review';

/** The run's own score: a review's, or null for any other run. */
export const runScore = (run: Pick<TaskRunEntry, 'task' | 'type'>): number | null =>
  isReviewRun(run.type) ? run.task.score ?? null : null;

/**
 * Where a run left the code. The score is never printed on a fix, but the
 * one recorded against it (the ultrafix loop reviews the code after each fix)
 * still marks how healthy the code was when it finished, so the run track
 * shows a fix that left findings as an amber square, the same as a review.
 * The track is a health trajectory, not a list of who graded what.
 */
export function runOutcomeOf(task: Task): RunOutcome {
  const score = task.score ?? null;
  switch (getDisplayStatus(task)) {
    case 'failed': return 'failed';
    case 'cancelled': return 'stopped';
    case 'completed':
    case 'merged':
      // A 10/10 can still have findings or a reviewer that never finished.
      if (task.reviewOutcome === 'reviewer_failed') return 'incomplete';
      if (task.reviewOutcome === 'findings') return 'findings';
      if (task.reviewOutcome === 'clean') return 'passed';
      return score != null && score <= LOW_SCORE ? 'findings' : 'passed';
    // Queued work has not started: it is neither running nor timed.
    case 'waiting':
    case 'pending':
    case 'queued':
      return 'waiting';
    default: return 'active';
  }
}

/** A subtitle can be the instruction that started the run, not its result.
 * Prefer evidence from the worker and keep the original recap in the timeline.
 * Only repeat a count if a recorded finding has that explicit recap; a score
 * never tells us how many issues were found or whether they were blockers. */
export function ledgerSummary({ task, type, detail, outcome }: TaskRowView): string {
  const status = getDisplayStatus(task);
  if (status === 'failed' || status === 'cancelled') return runOutcome(task);
  if (status === 'completed' || status === 'merged') {
    if (task.reviewOutcome === 'reviewer_failed') return 'Review incomplete: a reviewer failed';
    if (task.reviewOutcome === 'clean') return 'No findings';
    if (task.reviewOutcome === 'findings') {
      const recap = detail?.match(/^(?:Score [\d.]+\/10 · )?([1-9]\d* (?:issues?|findings?|blockers?) found\b.*)$/i);
      return recap?.[1] ?? 'Findings reported';
    }
    if (!detail && isReviewRun(type)) return 'Review finished';
    if (!detail && status === 'merged') return 'Pull request merged';
  }
  return detail ?? outcome ?? runOutcome(task);
}

export interface TaskRunEntry {
  task: Task;
  /** 1 for the oldest run of the task on this page, counting up to the newest. */
  number: number;
  type: string | null;
  /** What the run changed, or its outcome when it recorded no summary. */
  summary: string;
  outcome: RunOutcome;
}

/** The task's runs, oldest first and numbered from it, so `Run 8` stays `Run 8` as new runs arrive. */
export function buildTaskRuns(row: TaskRowView): TaskRunEntry[] {
  const newestFirst = [
    { task: row.task, type: row.type, summary: row.detail ?? runOutcome(row.task) },
    ...row.earlierRuns.map(run => ({ task: run.task, type: run.type, summary: run.delta })),
  ];
  return newestFirst.reverse().map((run, index) => ({ ...run, number: index + 1, outcome: runOutcomeOf(run.task) }));
}

/** The task's quality score: its newest review's, or null when no run on this page was a scored review. */
export function rowScore(row: TaskRowView): number | null {
  const runs = [{ task: row.task, type: row.type }, ...row.earlierRuns];
  for (const run of runs) {
    const score = runScore(run);
    if (score != null) return score;
  }
  return null;
}

/** The list card shows at most this many runs, the newest; a `+N` chip counts the rest. */
export const RUN_TRACK_LIMIT = 4;

const OUTCOME_WORDS: Record<RunOutcome, string> = {
  failed: 'failed', findings: 'left findings', incomplete: 'had a failed reviewer', passed: 'passed', active: 'running', waiting: 'waiting to start', stopped: 'stopped',
};

/** One run in words, for tooltips and screen readers: `Run 3 left findings (6/10)`. */
export const describeRun = (run: TaskRunEntry): string => {
  const score = runScore(run);
  const result = run.outcome === 'passed' && isReviewRun(run.type) && !run.task.reviewOutcome
    ? 'finished' : OUTCOME_WORDS[run.outcome];
  return `Run ${run.number} ${result}${score != null ? ` (${score}/10)` : ''}`;
};

export const pluralize = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? '' : 's'}`;

/**
 * The selected row: a quiet slate fill and a 4px teal rail on its leading edge,
 * as in a mail or issue list. The rail is an inset shadow rather than a border,
 * so selecting a row does not shift its content.
 */
export const SELECTED_ROW_CLASSES = 'bg-slate-100/80 shadow-[inset_4px_0_0_0_#0d9488]';

export const taskPath = (taskId: string) => `/tasks/${encodeURIComponent(taskId)}`;

/** Whether the task open beside the list is one of this row's runs. */
export const rowContainsTask = (row: TaskRowView, taskId: string | null | undefined): boolean =>
  Boolean(taskId) && (row.task.id === taskId || row.earlierRuns.some(run => run.task.id === taskId));
