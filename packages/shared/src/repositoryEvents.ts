/**
 * The durable repository change-event journal (`repository_events`).
 *
 * Each row records one persisted change to a pull request, an epic queue, a
 * plan issue or a task. `seq` is the cursor: it only grows, and a reader that remembers
 * the last `seq` it handled resumes from there. Payloads carry identifiers and
 * small scalars only, never PR bodies, comment text, diffs, prompts, tool
 * output or log excerpts.
 */

/** Record kinds the journal covers. Additive: append, never reorder. */
export const REPOSITORY_EVENT_DOMAINS = ['pull_request', 'epic_queue', 'plan_issue', 'plan', 'task', 'runner'] as const;
export type RepositoryEventDomain = (typeof REPOSITORY_EVENT_DOMAINS)[number];

export const PULL_REQUEST_EVENT_TYPES = [
  'opened',
  'head_changed',
  'review_scored',
  'ultrafix_started',
  'ultrafix_ended',
  'auto_merge_decision',
  'merged',
  'closed',
] as const;
export type PullRequestEventType = (typeof PULL_REQUEST_EVENT_TYPES)[number];

/**
 * `finalization_failed`: a step of finalizing a completed epic (marking its pull request ready) failed.
 * `finalized`: the Ultrafix loop on the completed epic's pull request ended and the plan's
 * finalization policy was applied (merged, ready to merge, or needs attention).
 */
export const EPIC_QUEUE_EVENT_TYPES = ['started', 'advanced', 'blocked', 'completed', 'finalization_failed', 'finalized'] as const;
export type EpicQueueEventType = (typeof EPIC_QUEUE_EVENT_TYPES)[number];

export const PLAN_ISSUE_EVENT_TYPES = ['status_changed'] as const;
export type PlanIssueEventType = (typeof PLAN_ISSUE_EVENT_TYPES)[number];

/**
 * Plan-level events; the entity is the plan (draft) id.
 * `landed`: the plan's work reached its base branch (its epic pull request merged, or, without an
 * epic, its last issue merged). Written once per plan.
 * `waiting`: a start was requested while a prerequisite plan has not landed; it was stored, not dispatched.
 * `start_refused`: the automatic start of a waiting plan was refused (preflight, spend ceiling, …).
 * `generation_started`, `generated`, `generation_failed`: the deferred generation of a plan whose
 * `onPrerequisitesLanded` setting asks for it, run when its last prerequisite landed.
 */
export const PLAN_EVENT_TYPES = ['preflight_acknowledged', 'paused', 'landed', 'waiting', 'start_refused', 'generation_started', 'generated', 'generation_failed'] as const;
export type PlanEventType = (typeof PLAN_EVENT_TYPES)[number];

export const TASK_EVENT_TYPES = ['queued', 'started', 'completed', 'failed', 'cancelled'] as const;
export type TaskEventType = (typeof TASK_EVENT_TYPES)[number];

/**
 * Instance-level runner events; the entity is the runner id. They are written
 * to the instance stream ({@link INSTANCE_EVENT_STREAM}), not to a repository:
 * `connected` / `disconnected`: an enrolled runner's session opened or ended.
 * `at_limit`: the runner had no free slot (and launches waited on it) for the
 * alert window (`PROPR_RUNNER_AT_LIMIT_ALERT_SECONDS`, default 300); once per episode.
 * `provision_failed`: a provider plugin could not provision a machine for a provider-backed runner.
 */
export const RUNNER_EVENT_TYPES = ['connected', 'disconnected', 'at_limit', 'provision_failed'] as const;
export type RunnerEventType = (typeof RUNNER_EVENT_TYPES)[number];

/**
 * The journal stream instance-level events (the `runner` domain) are written
 * to, in place of a repository. GitHub owner names cannot start with `_`, so
 * no repository shares it. Plugins limited to some repositories still receive
 * it: it belongs to no repository.
 */
export const INSTANCE_EVENT_STREAM = '_instance/runners';

export function isInstanceEventStream(repository: unknown): boolean {
  return typeof repository === 'string' && repository.toLowerCase() === INSTANCE_EVENT_STREAM;
}

/** The event types each domain accepts. */
export const REPOSITORY_EVENT_TYPES: { readonly [D in RepositoryEventDomain]: readonly string[] } = {
  pull_request: PULL_REQUEST_EVENT_TYPES,
  epic_queue: EPIC_QUEUE_EVENT_TYPES,
  plan_issue: PLAN_ISSUE_EVENT_TYPES,
  plan: PLAN_EVENT_TYPES,
  task: TASK_EVENT_TYPES,
  runner: RUNNER_EVENT_TYPES,
};

export function isRepositoryEventType(domain: unknown, type: unknown): boolean {
  return typeof domain === 'string' && typeof type === 'string'
    && (REPOSITORY_EVENT_DOMAINS as readonly string[]).includes(domain)
    && REPOSITORY_EVENT_TYPES[domain as RepositoryEventDomain].includes(type);
}

/**
 * How an Ultrafix loop ended. Shared by the MCP command progress view, which
 * reconstructs it from task history, and the journal's `ultrafix_ended` event.
 */
/**
 * `epic_incomplete`: a partial epic review (the epic PR's plan still had issues
 * neither merged nor skipped) met the goal. The run ended, but not as a success.
 *
 * `findings_disputed`: a finding a fix cycle declined was raised again, the next
 * fix cycle did not resolve it, and a review raised it a third time. The
 * implementer and the reviewer disagree and a person must decide; not a success.
 *
 * `stalled`: the review score did not improve for `ultrafix_stall_limit`
 * consecutive reviews, so the loop ended before another fix; not a success.
 */
export const ULTRAFIX_OUTCOMES = ['goal_reached', 'cycles_exhausted', 'style_findings_only', 'stopped', 'failed', 'epic_incomplete', 'findings_disputed', 'stalled'] as const;
export type UltrafixOutcome = (typeof ULTRAFIX_OUTCOMES)[number];

export function isUltrafixOutcome(value: unknown): value is UltrafixOutcome {
  return typeof value === 'string' && (ULTRAFIX_OUTCOMES as readonly string[]).includes(value);
}

/** Payload of `runner` / `connected` and `runner` / `disconnected`. */
export interface RunnerConnectionEventPayload {
  runner: string;
  /** The enrolled runner's display name. */
  name: string | null;
  kind: string;
  /** Aliases of the enabled agents that list the runner. */
  usedBy: string[];
}

/** Payload of `runner` / `at_limit`. */
export interface RunnerAtLimitEventPayload {
  runner: string;
  kind: string;
  limit: number;
  running: number;
  waiting: number;
  /** When the runner was first seen full in this episode. */
  since: string;
  sustainedSeconds: number;
  usedBy: string[];
}

/** Payload of `runner` / `provision_failed`. */
export interface RunnerProvisionFailedEventPayload {
  runner: string;
  plugin: string;
  provider: string;
  provisioningId: string;
  attempt: number;
  /** Whether the provision is retried; false when the machine was given up. */
  retrying: boolean;
  error: string | null;
}

/** Payload of `pull_request` / `review_scored`. */
export interface ReviewScoredEventPayload {
  score: number;
  goal: number | null;
  goalReached: boolean | null;
  source: 'review' | 'ultrafix';
  cycle: number | null;
  reviewerModel: string | null;
  /** Present only for a review of an epic PR whose plan resolved: true when the epic was incomplete. */
  epicPartial?: boolean;
  /** Plan issues merged into the epic branch when reviewed; present with `epicPartial`. */
  epicMergedCount?: number | null;
  /** Plan issues of the epic; present with `epicPartial`. */
  epicTotalCount?: number | null;
}

/** Payload of `pull_request` / `ultrafix_started`. */
export interface UltrafixStartedEventPayload {
  goal: number;
  maxCycles: number;
  workEpoch: number;
}

/** Payload of `pull_request` / `ultrafix_ended`. */
export interface UltrafixEndedEventPayload {
  outcome: UltrafixOutcome;
  finalScore: number | null;
  /** The loop's own short completion reason, capped in length. */
  reason: string | null;
  workEpoch: number;
}

/** Payload of `plan` / `landed`. */
export interface PlanLandedEventPayload {
  /** The branch the work landed in; null means the repository default branch. */
  baseBranch: string | null;
  /** The epic pull request that landed the plan; null for a plan without an epic. */
  epicPrNumber: number | null;
  /** The epic pull request's merge commit, when known. */
  mergeSha: string | null;
}

/** Payload of `plan` / `waiting`. */
export interface PlanWaitingEventPayload {
  /** Ids of the prerequisite plans in this plan's repository that had not landed when the start was stored. */
  waitingFor: string[];
  /** How many unlanded prerequisite plans are in other repositories; counted only, their ids are not exposed. */
  waitingForElsewhere: number;
  /** Where the start was requested: `mcp` (implement_plan) or `rest` (execution-queue start). */
  source: string;
  /** Whether this start replaced one already stored. */
  replaced: boolean;
}

/** Payload of `plan` / `start_refused`. */
export interface PlanStartRefusedEventPayload {
  /** The refusal's error code (for example `PREFLIGHT_FAILED`), or `START_FAILED` when it has none. */
  code: string;
  /** Why the start was refused. */
  reason: string;
  source: string;
}

/** Payload of `plan` / `generation_started`. */
export interface PlanGenerationStartedEventPayload {
  /** The generation run id (also the plan's `generation_trace.runId`). */
  runId: string;
  /** The plan's `onPrerequisitesLanded` setting: `generate` or `generate_and_start`. */
  onPrerequisitesLanded: string;
}

/** Payload of `plan` / `generated`. */
export interface PlanGeneratedEventPayload {
  runId: string;
  onPrerequisitesLanded: string;
  /** How many plan items the generation produced. */
  itemCount: number;
}

/** Payload of `plan` / `generation_failed`. */
export interface PlanGenerationFailedEventPayload {
  runId: string;
  onPrerequisitesLanded: string;
  /** Why the generation failed (the same safe summary the plan's generation trace shows). */
  reason: string;
}

/** Payload of `epic_queue` / `advanced`. */
export interface EpicQueueAdvancedEventPayload {
  fromIssue: number;
  toIssue: number;
  cursor: number;
}

/** Payload of `epic_queue` / `blocked`. */
export interface EpicQueueBlockedEventPayload {
  headIssue: number | null;
  blockedReason: string;
}

/** Payload of `epic_queue` / `finalization_failed`: the failed step (`mark_ready` or `start_ultrafix`), the epic PR and the capped error. */
export interface EpicQueueFinalizationFailedEventPayload {
  step: string;
  prNumber: number;
  error: string | null;
}

/** How finalization of a completed epic's pull request ended (`epic_queue` / `finalized`). */
export const EPIC_FINALIZATION_RESULTS = ['merged', 'ready_to_merge', 'needs_attention'] as const;
export type EpicFinalizationResult = (typeof EPIC_FINALIZATION_RESULTS)[number];

/**
 * Payload of `epic_queue` / `finalized`: the epic PR, the result (`merged`: GitHub reported the PR
 * merged after it was handed to ProPR's auto-merge; `ready_to_merge`: policy `review`, left for a person; `needs_attention`: the
 * loop did not reach its goal, the merge could not be requested,
 * the auto-merge gate refused it, or the PR was closed without merging), the Ultrafix outcome and the
 * last score (null when the loop recorded none).
 */
export interface EpicQueueFinalizedEventPayload {
  prNumber: number;
  result: EpicFinalizationResult;
  outcome: UltrafixOutcome;
  score: number | null;
}

/** Payload of `plan_issue` / `status_changed`. */
export interface PlanIssueStatusChangedEventPayload {
  from: string | null;
  to: string;
}

/** What a journaled task does. Task types outside these kinds (goals, imports) are not journaled. */
export const TASK_EVENT_KINDS = ['implementation', 'follow-up', 'review', 'merge-conflict', 'automation'] as const;
export type TaskEventKind = (typeof TASK_EVENT_KINDS)[number];

/** The journal kind of a stored task type (`tasks.task_type`, `issueRef.type`), or null when it is not journaled. */
export function taskEventKind(taskType: unknown): TaskEventKind | null {
  switch (taskType ?? 'issue') {
    case 'issue': return 'implementation';
    case 'pr-comment': return 'follow-up';
    case 'review': return 'review';
    case 'merge_conflict': return 'merge-conflict';
    case 'agent-run': return 'automation';
    default: return null;
  }
}

/** Terminal `task` event types. */
export const TASK_TERMINAL_EVENT_TYPES = ['completed', 'failed', 'cancelled'] as const satisfies readonly TaskEventType[];

/** How a terminal task touched a pull request: `opened` a new one, `updated` an existing one, or neither (null). */
export type TaskEventPullRequestOutcome = 'opened' | 'updated' | null;

/**
 * Payload of every `task` event. Identifiers and coded scalars only: never
 * prompt text, agent or tool output, logs, comments or file contents.
 */
export interface TaskEventPayload {
  taskId: string;
  kind: TaskEventKind;
  issueNumber: number | null;
  prNumber: number | null;
  agent: string | null;
  model: string | null;
  /** Retry attempts recorded on the task so far. */
  attempts: number;
}

/** Payload of `task` / `completed`, `failed` and `cancelled`. */
export interface TaskTerminalEventPayload extends TaskEventPayload {
  /** The terminal state: `completed`, `failed` or `cancelled`. */
  status: (typeof TASK_TERMINAL_EVENT_TYPES)[number];
  /** The coded terminal reason (for example `timed_out`, `cancelled_by_user`), when one was recorded. */
  terminalReason: string | null;
  /** Milliseconds from the latest start to the terminal state; null when the task never started. */
  durationMs: number | null;
  pullRequest: TaskEventPullRequestOutcome;
  /** Short coded failure category on `failed` (for example `claude_execution`, `timed_out`); null otherwise. */
  failureCategory: string | null;
}

/** One journal row as a reader sees it. */
export interface RepositoryEvent {
  seq: number;
  repository: string;
  domain: RepositoryEventDomain;
  type: string;
  /** PR number, epic execution id, plan issue id, or task id, as text. */
  entityId: string;
  prNumber: number | null;
  issueNumber: number | null;
  planId: string | null;
  headSha: string | null;
  payload: Record<string, unknown>;
  occurredAt: string;
}
