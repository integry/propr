import { API_BASE_URL, apiFetch, handleApiResponse } from './apiClient';

/**
 * Status enum for plan issues.
 */
export type PlanIssueStatus =
  | 'pending'
  | 'processing'
  | 'under_review'
  | 'in_refinement'
  | 'refinement_processing'
  | 'merged'
  | 'closed';

/**
 * Represents a plan issue record.
 */
export interface PlanIssue {
  id: number;
  draft_id: string;
  repository: string;
  issue_number: number;
  pr_number: number | null;
  status: PlanIssueStatus;
  agent_alias: string | null;
  model_name: string | null;
  followup_count: number;
  /** Review scores the PR received, oldest first; one per review run. */
  review_scores?: number[];
  task_id: string | null;
  /** Id of the plan item this issue was published from; null for issues published before item ids. */
  plan_item_id?: string | null;
  /** Issue numbers of the plan issues this one depends on. */
  depends_on_issues?: number[];
  run_ultrafix?: boolean | null;
  ultrafix_goal?: number | null;
  ultrafix_max_cycles?: number | null;
  /**
   * The issue's standing in the plan's epic execution, as GET …/execution-queue reports it (a skipped issue is
   * `state: 'skipped'` here while `status` keeps its plan status); `dependsOn` is the execution's edges (the chain
   * of a sequential execution). Null when the issue is not part of the execution; older servers omit it.
   */
  execution?: (Omit<PlanExecutionQueueIssue, 'issue'> & {
    executionId: string;
    executionMode: PlanExecutionMode;
    queueStatus: PlanExecutionQueue['status'];
  }) | null;
  created_at: string;
  updated_at: string;
}

/**
 * Represents a single agent:model combination for multi-agent assignment.
 */
export interface AgentModelPair {
  agent_alias: string;
  model_name: string;
}

/**
 * Options for implementing an issue.
 */
export interface ImplementIssueOptions {
  agent_alias?: string;
  model_name?: string;
  /** Multiple agent:model combinations for parallel implementation. */
  models?: AgentModelPair[];
  /** Whether to create an Epic PR to collect all issue PRs */
  useEpic?: boolean;
  /** Whether to auto-merge individual PRs into the Epic PR */
  autoMerge?: boolean;
  /** Epic scheduling: a chain in publication order (default) or the plan's dependsOn graph. */
  epicExecution?: 'sequential' | 'graph';
  /** A graph epic's in-flight limit (1-20); omitted is unbounded. */
  maxParallel?: number;
  /** Start an epic or auto-merge run despite preflight errors; the server records the acknowledgement. */
  acknowledgePreflight?: boolean;
}

/** One finding of the plan start preflight. */
export interface PlanPreflightFinding {
  code: string;
  level: 'error' | 'warning';
  /** The issue the finding is about; null for plan-wide findings. */
  issueNumber: number | null;
  message: string;
}

export interface PlanPreflightFindings {
  errors: PlanPreflightFinding[];
  warnings: PlanPreflightFinding[];
}

/** An epic or auto-merge start the server refused before starting anything. */
export class PlanPreflightRefusedError extends Error {
  constructor(message: string, readonly preflight: PlanPreflightFindings) {
    super(message);
    this.name = 'PlanPreflightRefusedError';
  }
}

/** Throws PlanPreflightRefusedError for a 409 `PREFLIGHT_FAILED`; other responses go to handleApiResponse. */
async function throwIfPreflightRefused(response: Response): Promise<void> {
  if (response.status !== 409 || typeof response.clone !== 'function') return;
  const body = await response.clone().json().catch(() => null) as { code?: unknown; error?: unknown; preflight?: PlanPreflightFindings } | null;
  if (body?.code !== 'PREFLIGHT_FAILED' || !body.preflight) return;
  throw new PlanPreflightRefusedError(typeof body.error === 'string' ? body.error : 'The plan start preflight found errors.', {
    errors: body.preflight.errors ?? [], warnings: body.preflight.warnings ?? [],
  });
}

/**
 * Options for updating an issue.
 */
export interface UpdateIssueOptions {
  agent_alias?: string | null;
  model_name?: string | null;
  status?: PlanIssueStatus;
  run_ultrafix?: boolean | null;
  ultrafix_goal?: number | null;
  ultrafix_max_cycles?: number | null;
}

/**
 * Options for fetching paginated plan issues.
 */
export interface GetPlanIssuesOptions {
  page?: number;
  limit?: number;
  status?: PlanIssueStatus;
}

/**
 * Paginated response for plan issues.
 */
export interface PaginatedPlanIssuesResponse {
  issues: PlanIssue[];
  total: number;
  page: number;
  limit: number;
  hasMore: boolean;
}

/**
 * Response from implement issue endpoint.
 */
export interface ImplementIssueResponse {
  success: boolean;
  message: string;
  /** Present when the start ran the preflight (epic or auto-merge). */
  preflight?: PlanPreflightFindings & { acknowledged: boolean };
}

/**
 * Fetches all plan issues for a draft.
 */
export const getPlanIssues = async (draftId: string): Promise<PlanIssue[]> => {
  const response = await apiFetch(`${API_BASE_URL}/api/planner/drafts/${draftId}/issues`, {
    credentials: 'include'
  });
  await handleApiResponse(response);
  return response.json();
};

/**
 * Fetches plan issues for a draft with pagination support.
 */
export const getPlanIssuesPaginated = async (
  draftId: string,
  options: GetPlanIssuesOptions = {}
): Promise<PaginatedPlanIssuesResponse> => {
  const params = new URLSearchParams();
  if (options.page !== undefined) params.set('page', options.page.toString());
  if (options.limit !== undefined) params.set('limit', options.limit.toString());
  if (options.status) params.set('status', options.status);

  const queryString = params.toString();
  const url = `${API_BASE_URL}/api/planner/drafts/${draftId}/issues${queryString ? `?${queryString}` : ''}`;

  const response = await apiFetch(url, {
    credentials: 'include'
  });
  await handleApiResponse(response);
  return response.json();
};

/**
 * Triggers implementation for a single issue by adding the AI processing label.
 */
export const implementIssue = async (
  draftId: string,
  issueNumber: number,
  options?: ImplementIssueOptions
): Promise<ImplementIssueResponse> => {
  const response = await apiFetch(
    `${API_BASE_URL}/api/planner/drafts/${draftId}/issues/${issueNumber}/implement`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(options || {}),
      credentials: 'include'
    }
  );
  await throwIfPreflightRefused(response);
  await handleApiResponse(response);
  return response.json();
};

/** Summary of the plan's sequential execution queue: `issues[cursor]` is in flight, later entries wait their turn. */
export type PlanExecutionQueueIssueState = 'pending' | 'dispatched' | 'done' | 'blocked' | 'skipped';
export type PlanExecutionQueueBlockedKind = 'closed_unmerged' | 'missing_from_plan' | 'dispatch_failed' | 'agent_blocked'
  | 'awaiting_human_merge' | 'label_handoff' | 'setup_not_ready';

export type PlanExecutionMode = 'sequential' | 'parallel' | 'graph';
export type PlanExecutionScheduleState = 'waiting' | 'ready' | 'in_flight' | 'done' | 'skipped' | 'blocked';

export interface PlanExecutionQueue {
  /** The execution these states belong to; skip and retry name it so a newer execution refuses a stale action. */
  executionId?: string;
  issues: number[];
  cursor: number;
  head: number | null;
  status: 'active' | 'completed' | 'cancelled';
  advanceOn?: 'merged' | 'terminal';
  blockedReason: string | null;
  /** sequential: a chain with a limit of one; parallel: no edges; graph: the plan's dependsOn edges. Older servers omit it for sequential. */
  executionMode?: PlanExecutionMode;
  /** Most issues in flight at once (1 for sequential, null when unbounded). */
  maxParallel?: number | null;
  /** Whether the execution runs as an epic, and whether its PRs auto-merge. Older servers omit them. */
  useEpic?: boolean;
  autoMerge?: boolean;
  /** Per-issue state in queue order; blocked issues carry a structured reason kind. */
  issueStates?: Array<{
    issue: number;
    state: PlanExecutionQueueIssueState;
    blockedKind: PlanExecutionQueueBlockedKind | null;
    blockedReason: string | null;
    /** How the issue stands in the schedule; `waitingOn` lists the prerequisites it still waits for. */
    schedule?: PlanExecutionScheduleState;
    dependsOn?: number[];
    waitingOn?: number[];
    /** Prerequisites skipped without releasing their dependents: this issue starts once they are skipped as satisfied. */
    waitingOnSkipped?: number[];
    /** Graph epics: open issues outside the plan (GitHub "blocked by" links) this issue waits for; `blockedReason` explains it. */
    waitingOnExternal?: Array<{ repository: string; number: number }>;
    /** A skipped graph issue: whether its dependents may start. */
    skipSatisfiesDependents?: boolean;
  }>;
}

export type PlanExecutionQueueIssue = NonNullable<PlanExecutionQueue['issueStates']>[number];

/** Only a sequential execution is a chain; the other modes have no "first unmerged issue" ordering. */
export const isChainExecution = (queue: PlanExecutionQueue | null | undefined): boolean =>
  queue?.status !== 'active' || (queue.executionMode ?? 'sequential') === 'sequential';

/** Fetches the plan's execution queue, or null when the plan never queued work. */
export const getPlanExecutionQueue = async (draftId: string): Promise<PlanExecutionQueue | null> => {
  const response = await apiFetch(`${API_BASE_URL}/api/planner/drafts/${draftId}/execution-queue`, { credentials: 'include' });
  await handleApiResponse(response);
  return (await response.json()).queue ?? null;
};

/**
 * Queues every pending issue behind the issues already running. Nothing starts now:
 * the server starts each queued issue once the one ahead of it finishes.
 */
export const queueRemainingIssues = async (
  draftId: string,
  options: Pick<ImplementIssueOptions, 'useEpic' | 'autoMerge' | 'acknowledgePreflight'> = {}
): Promise<{ queued: number[]; alreadyQueued: boolean; queue: PlanExecutionQueue | null }> => {
  const response = await apiFetch(`${API_BASE_URL}/api/planner/drafts/${draftId}/execution-queue`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify(options),
  });
  await throwIfPreflightRefused(response);
  await handleApiResponse(response);
  return response.json();
};

export interface PlanQueueActionResult {
  outcome: 'skipped' | 'already_skipped' | 'retried' | 'already_retried';
  executionId: string;
  issueNumber: number;
  queue: PlanExecutionQueue | null;
}

const queueAction = async (draftId: string, issueNumber: number, action: 'skip' | 'retry', body: Record<string, unknown>): Promise<PlanQueueActionResult> => {
  const response = await apiFetch(`${API_BASE_URL}/api/planner/drafts/${draftId}/execution-queue/issues/${issueNumber}/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify(body),
  });
  await handleApiResponse(response);
  return response.json();
};

/**
 * Skips a pending or blocked issue of the execution: the queue treats it as finished for scheduling.
 * In a graph, `satisfiesDependents` lets the issues that depend on it start. The GitHub issue is not touched.
 */
export const skipPlanQueueIssue = (draftId: string, issueNumber: number,
  options: { executionId: string; expectedState?: PlanExecutionQueueIssueState; satisfiesDependents?: boolean }) =>
  queueAction(draftId, issueNumber, 'skip', options);

/** Clears a blocked issue's blocker and dispatches it again under the queue's normal guards. */
export const retryPlanQueueIssue = (draftId: string, issueNumber: number,
  options: { executionId: string; expectedState?: PlanExecutionQueueIssueState }) =>
  queueAction(draftId, issueNumber, 'retry', options);

/**
 * Updates a plan issue's agent/model configuration or status.
 */
export const updatePlanIssue = async (
  draftId: string,
  issueNumber: number,
  options: UpdateIssueOptions
): Promise<PlanIssue> => {
  const response = await apiFetch(
    `${API_BASE_URL}/api/planner/drafts/${draftId}/issues/${issueNumber}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(options),
      credentials: 'include'
    }
  );
  await handleApiResponse(response);
  return response.json();
};

/**
 * Status display configuration for the execution matrix.
 * Quiet slate for queued/finished states, teal for running work, amber when the user's attention is needed.
 */
export const STATUS_CONFIG: Record<PlanIssueStatus, {
  label: string;
  color: string;
  bgColor: string;
  borderColor: string;
  dotColor: string;
  isActive: boolean;
}> = {
  pending: {
    label: 'Pending',
    color: 'text-slate-600',
    bgColor: 'bg-white',
    borderColor: 'border-slate-200',
    dotColor: 'bg-slate-300',
    isActive: false
  },
  processing: {
    label: 'Running',
    color: 'text-teal-700',
    bgColor: 'bg-teal-50',
    borderColor: 'border-teal-200',
    dotColor: 'bg-teal-500',
    isActive: true
  },
  under_review: {
    label: 'In Review',
    color: 'text-amber-700',
    bgColor: 'bg-amber-50',
    borderColor: 'border-amber-200',
    dotColor: 'bg-amber-500',
    isActive: false
  },
  in_refinement: {
    label: 'Refining',
    color: 'text-amber-700',
    bgColor: 'bg-amber-50',
    borderColor: 'border-amber-200',
    dotColor: 'bg-amber-500',
    isActive: false
  },
  refinement_processing: {
    label: 'Running',
    color: 'text-teal-700',
    bgColor: 'bg-teal-50',
    borderColor: 'border-teal-200',
    dotColor: 'bg-teal-500',
    isActive: true
  },
  merged: {
    label: 'Completed',
    color: 'text-slate-500',
    bgColor: 'bg-slate-50',
    borderColor: 'border-slate-200',
    dotColor: 'bg-slate-400',
    isActive: false
  },
  closed: {
    label: 'Closed',
    color: 'text-slate-500',
    bgColor: 'bg-slate-50',
    borderColor: 'border-slate-200',
    dotColor: 'bg-slate-300',
    isActive: false
  }
};
