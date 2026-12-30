import { CreatedPlannerDraft, CreatePlannerDraftRequest } from './schemas.js';
import { EpicQueueActionError, EpicQueueActionResult, EpicQueueBlockedEventPage, EpicQueueBlockedEventsQuery, EpicQueueRetryRequest,
  EpicQueueSkipRequest, ImplementPlanIssueRequest, PlanIssuesQuery, PlanStartRefusal, QueueRemainingRequest } from './schemasPlanQueue.js';
import { CancelPlanWaitingStartResponse, ExecutionSettings, PlannerDraft, PlanPauseState, PlanImplementRefusal, PlanPrerequisiteRefusal, PlanResumeRefusal, PlanWaitingStartResponse, UpdateExecutionSettingsRequest, UpdatePlannerDraftRequest, PeerReviewPlanRequest, PeerReviewPlanAccepted } from './schemasPlanSpend.js';
import type { RouteDoc } from './types.js';

const PLAN_ID = 'The plan (draft) id.';
const ISSUE = 'GitHub issue number of an issue in the execution.';
const refusals = {
  400: { description: 'The body or issue number is invalid.' },
  404: { description: 'The issue is not part of the execution.', schema: EpicQueueActionError },
  409: { description: 'Refused: a stale execution (`STALE_EXECUTION`), an issue in flight (`IN_FLIGHT`) or already done (`ALREADY_DONE`), a changed state (`STATE_CHANGED`), or, for retry, an issue that is not blocked (`NOT_BLOCKED`) or waits for setup (`NOT_RETRYABLE`).', schema: EpicQueueActionError },
};

export const PLAN_QUEUE_ROUTE_DOCS: Record<string, RouteDoc> = {
  'POST /api/planner/drafts/:id/peer-review': {
    operationId: 'peerReviewPlan',
    summary: 'Start a reviewer panel on the exact plan revision',
    tags: ['Planner'],
    pathParams: { id: PLAN_ID },
    requestBody: { schema: PeerReviewPlanRequest },
    responses: {
      202: { description: 'Peer review accepted; poll the plan for findings, run status, and revised plan.', schema: PeerReviewPlanAccepted },
      400: { description: 'The expected plan revision is required.' },
      409: { description: 'The plan changed, cannot prove its authorship, or a previous execution has not confirmed stop.' },
    },
  },
  'POST /api/planner/drafts': {
    operationId: 'createPlannerDraft',
    summary: 'Create a plan draft',
    description: 'For imports, supply pasted source text in prompt and/or upload text attachments to the draft before starting generation. Set the target branch and generation model when starting generation.',
    tags: ['Planner'],
    requestBody: { schema: CreatePlannerDraftRequest },
    responses: {
      201: { description: 'The draft was created.', schema: CreatedPlannerDraft },
      400: { description: 'The draft input was invalid.' },
    },
  },
  'GET /api/planner/drafts/:id': {
    operationId: 'getPlannerDraft',
    summary: 'Read a plan',
    description: 'The plan draft with its parsed plan and configuration, and `spend`: what the plan has cost so far (planning, implementation attempts and pull request work, per issue, with `lowerBound` set while a linked task is running or has no recorded cost). MCP `get_plan` returns the same `spend` object. `spendCeiling` is the spend ceiling that applies (the plan\'s `maxPlanCostUsd`, else the instance `default_max_plan_cost_usd`) with the spend, and `pause_reason` is `spend_ceiling` (with `pause_details`) when the ceiling paused the plan, null for a manual pause. For a published plan that has not finished, `preflight` lists the errors and warnings an epic or auto-merge start of its pending issues would report. `dependsOnPlans` lists the plans that must land before this one starts (each with `name`, `repository` and `landedAt`); `waitingStart` is the start stored while one of them had not landed, or null. `onPrerequisitesLanded` says what happens when the last of them lands (`none`, `generate`, `generate_and_start`), `executionSettings` holds the stored settings a `generate_and_start` plan starts with, and `deferredGeneration` how far that chain got.',
    tags: ['Planner'],
    pathParams: { id: PLAN_ID },
    responses: {
      200: { description: 'The plan.', schema: PlannerDraft },
      400: { description: 'The id is not a valid UUID.' },
      403: { description: 'The plan belongs to another user.' },
      404: { description: 'The plan does not exist.' },
    },
  },
  'PUT /api/planner/drafts/:id': {
    operationId: 'updatePlannerDraft',
    summary: 'Update a plan',
    description: 'Changes the given fields of the plan. `dependsOnPlans` replaces its prerequisites, the plans that must land before it starts; they may be in other repositories and must be your own plans. They can be changed until the plan starts. A plan cannot depend on itself (400 `PLAN_PREREQUISITE_SELF`), and a change that would create a cycle is refused (409 `PLAN_PREREQUISITE_CYCLE` with `details.cycle`); nothing is changed then. `onPrerequisitesLanded` marks a plan with a brief and no items for generation when its last prerequisite lands: `generate` generates it and leaves it at review with one Inbox notification; `generate_and_start` also publishes it and starts every issue with `executionSettings`, through the execution-queue start (preflight and the spend ceiling apply). Refused: either value without prerequisites, or removing the last prerequisite of such a plan (409 `PLAN_DEFERRED_GENERATION_NO_PREREQUISITES`); either value on a plan that already has items (409 `PLAN_DEFERRED_GENERATION_NOT_DRAFT`); `generate_and_start` without stored execution settings, or with neither `useEpic` nor `autoMerge` (400 `PLAN_EXECUTION_SETTINGS_REQUIRED`); invalid execution settings (400 `PLAN_DEFERRED_GENERATION_INVALID`).',
    tags: ['Planner'],
    pathParams: { id: PLAN_ID },
    requestBody: { schema: UpdatePlannerDraftRequest },
    responses: {
      200: { description: 'The plan after the update, with `dependsOnPlans`, `onPrerequisitesLanded`, `executionSettings` and `deferredGeneration`.' },
      400: { description: 'A field is invalid, the plan would depend on itself, or `generate_and_start` lacks execution settings.', schema: PlanPrerequisiteRefusal },
      403: { description: 'The plan belongs to another user.' },
      404: { description: 'The plan, or a prerequisite plan, does not exist or is not yours.', schema: PlanPrerequisiteRefusal },
      409: { description: 'Refused: a cycle (`PLAN_PREREQUISITE_CYCLE`), the plan has started (`PLAN_ALREADY_STARTED`), a start of it is under way (`PLAN_START_IN_PROGRESS`), or a deferred generation setting the plan does not allow (`PLAN_DEFERRED_GENERATION_NO_PREREQUISITES`, `PLAN_DEFERRED_GENERATION_NOT_DRAFT`).', schema: PlanPrerequisiteRefusal },
    },
  },
  'DELETE /api/planner/drafts/:id': {
    operationId: 'deletePlannerDraft',
    summary: 'Delete a plan',
    description: 'Deletes the plan. A plan another plan lists as a prerequisite is not deleted (409 `PLAN_HAS_DEPENDENTS`, with `details.dependents`); remove it from their prerequisites first.',
    tags: ['Planner'],
    pathParams: { id: PLAN_ID },
    responses: {
      204: { description: 'The plan was deleted.' },
      403: { description: 'The plan belongs to another user.' },
      404: { description: 'The plan does not exist.' },
      409: { description: 'Another plan depends on this plan.', schema: PlanPrerequisiteRefusal },
    },
  },
  'DELETE /api/planner/drafts/:id/pending-start': {
    operationId: 'cancelPlanWaitingStart',
    summary: 'Cancel a plan\'s waiting start',
    description: 'Removes the start stored while a prerequisite plan had not landed; nothing is dispatched and the plan is as it was before. `cancelled` is false when no start was waiting, or when its prerequisites have landed and the automatic start is already running.',
    tags: ['Planner'],
    pathParams: { id: PLAN_ID },
    responses: {
      200: { description: 'The waiting start is gone.', schema: CancelPlanWaitingStartResponse },
      403: { description: 'The plan belongs to another user.' },
      404: { description: 'The plan does not exist.' },
    },
  },
  'POST /api/planner/drafts/:id/issues/:issueNumber/implement': {
    operationId: 'implementPlanIssue',
    summary: 'Start a plan issue',
    description: 'Starts the issue. With `useEpic` or `autoMerge` (from the body or the plan settings) the remaining pending issues are queued behind it and a deterministic preflight runs first: more issues than `plan_unattended_max_issues`, an issue without acceptance criteria the review can parse, or a dependency neither selected nor merged refuse the start (409 `PREFLIGHT_FAILED`) unless `acknowledgePreflight` is true. Warnings (short body, graph without dependencies, no spend ceiling) never refuse; a start that ran the preflight returns it as `preflight`. A single issue started without either option runs no preflight. `maxPlanCostUsd` stores the plan spend ceiling first; every start of a plan whose spend already reached its ceiling is refused (409 `PLAN_SPEND_CEILING_REACHED`), and under a ceiling the started issue\'s run cap is lowered to the remaining plan budget. The plan\'s work targets its base branch (`baseBranch` in the plan configuration, else the repository default branch); a base branch that does not exist yet is created from the head of the default branch before anything is dispatched, and one that cannot be created refuses the start (409 `PLAN_BASE_BRANCH_UNAVAILABLE`). The response names the base branch in use as `baseBranch`. While one of the plan\'s prerequisite plans (`dependsOnPlans`) has not landed nothing starts: the request is stored (replacing one already stored), the answer is 202 `waiting`, and the stored request runs through this route when the last prerequisite lands.',
    tags: ['Planner'],
    pathParams: { id: PLAN_ID, issueNumber: 'GitHub issue number of a plan issue.' },
    requestBody: { schema: ImplementPlanIssueRequest },
    responses: {
      200: { description: 'The issue was started; `baseBranch` names the base branch in use, and `preflight` is present when the start ran one.' },
      202: { description: 'A prerequisite plan has not landed; the start is stored and waits.', schema: PlanWaitingStartResponse },
      400: { description: 'The body is invalid.' },
      409: { description: 'Refused: by the preflight (`PREFLIGHT_FAILED` with `preflight`, listing every error and warning), by the plan spend ceiling (`PLAN_SPEND_CEILING_REACHED` with `spendCeiling`), by a plan base branch that could not be created (`PLAN_BASE_BRANCH_UNAVAILABLE` with `baseBranch`), or by the plan or queue state (only `error`).', schema: PlanImplementRefusal },
    },
  },
  'POST /api/planner/drafts/:id/pause': {
    operationId: 'pausePlannerDraft',
    summary: 'Pause a plan',
    description: 'No new issue starts until the plan is resumed; running tasks and open pull requests continue. A manual pause has `pauseReason: null`; pausing a plan the spend ceiling already paused keeps its `spend_ceiling` reason.',
    tags: ['Planner'],
    pathParams: { id: PLAN_ID },
    responses: {
      200: { description: 'The plan is paused.', schema: PlanPauseState },
      400: { description: 'The plan cannot be paused in its status.' },
    },
  },
  'POST /api/planner/drafts/:id/resume': {
    operationId: 'resumePlannerDraft',
    summary: 'Resume a plan',
    description: 'Resumes scheduling and starts the next issue under the queue\'s guards. A plan paused by its spend ceiling (`pauseReason: spend_ceiling`) is refused while its spend is still at or above the ceiling that applies: raise or clear `maxPlanCostUsd` (execution settings) first.',
    tags: ['Planner'],
    pathParams: { id: PLAN_ID },
    responses: {
      200: { description: 'The plan is resumed.', schema: PlanPauseState },
      400: { description: 'The plan could not be resumed.' },
      409: { description: 'Refused: spend is still at or above the ceiling (`PLAN_SPEND_CEILING_REACHED`).', schema: PlanResumeRefusal },
    },
  },
  'PATCH /api/planner/drafts/:id/execution-settings': {
    operationId: 'updatePlanExecutionSettings',
    summary: 'Update a plan\'s execution settings',
    description: 'Epic, auto-merge, the epic finalization policy (`epicOnComplete`), Ultrafix and the plan spend ceiling (`maxPlanCostUsd`), stored in the plan\'s `context_config`. Once the plan\'s spend reaches the ceiling it pauses instead of starting its next issue; tasks already running and the review and fix cycles of open pull requests continue, so the final spend can exceed the ceiling by what in-flight work costs.',
    tags: ['Planner'],
    pathParams: { id: PLAN_ID },
    requestBody: { schema: UpdateExecutionSettingsRequest },
    responses: {
      200: { description: 'The settings after the update.', schema: ExecutionSettings },
      400: { description: 'A setting is invalid.' },
      409: { description: 'The stored settings could not be read.' },
    },
  },
  'POST /api/planner/drafts/:id/execution-queue': {
    operationId: 'queueRemainingPlanIssues',
    summary: 'Queue the remaining plan issues behind the running ones',
    description: 'Queues every pending issue behind the issues in flight (epic or auto-merge only), after the same preflight as an unattended start; `acknowledgePreflight: true` overrides its errors. While one of the plan\'s prerequisite plans (`dependsOnPlans`) has not landed nothing is queued: the request is stored (replacing one already stored) and the answer is 202 `waiting` with the prerequisites it waits for. Before storing it the route checks that the start would chain (epic or auto-merge) and that the plan has pending issues. When the last one lands, the requester\'s access is checked again (a revoked membership refuses it with `ACCESS_REVOKED`) and the stored request runs as if it were sent then; when nothing is running then, it starts the plan instead: the first pending issue is implemented with the stored settings and the remaining ones are queued behind it. A refusal leaves the plan not waiting, with one Inbox notification and one `plan` / `start_refused` event. `DELETE …/pending-start` cancels it until the automatic start begins.',
    tags: ['Planner'],
    pathParams: { id: PLAN_ID },
    requestBody: { schema: QueueRemainingRequest },
    responses: {
      200: { description: 'The issues were queued; `preflight` reports what the check found.' },
      202: { description: 'A prerequisite plan has not landed; the start is stored and waits.', schema: PlanWaitingStartResponse },
      409: { description: 'Refused: by the preflight (`PREFLIGHT_FAILED` with `preflight`), or by the plan or queue state, for example no pending issues (only `error`).', schema: PlanStartRefusal },
    },
  },
  'GET /api/planner/drafts/:id/issues': {
    operationId: 'getApiPlannerDraftsIdIssues',
    summary: 'List the issues of a plan',
    description: 'Every published issue of the plan. Without `page` and `limit` the response is a bare array (kept for the released CLI and existing UI clients); with either one it is `{ issues, total, page, limit, hasMore }`. In both forms each issue carries `execution`: its standing in the plan\'s epic execution exactly as `GET …/execution-queue` reports it (`state`, including `skipped`, while `status` keeps the plan status; `schedule`; the execution\'s `dependsOn` edges, the chain of a sequential execution; `waitingOn` naming the unfinished prerequisites, through skipped ones; `waitingOnSkipped`; `waitingOnExternal` (open issues outside the plan, read back from GitHub "blocked by" links, that hold a graph issue; `blockedReason` then explains it); `skipSatisfiesDependents`; `executionId`, `executionMode`, `queueStatus`), or null when the issue is not in the execution. `depends_on_issues` stays the plan\'s declared dependencies.',
    tags: ['Planner'],
    pathParams: { id: PLAN_ID },
    query: PlanIssuesQuery,
    responses: {
      200: { description: 'The issues, as a bare array or a page.' },
      400: { description: '`page` or `limit` is invalid.' },
    },
  },
  'GET /api/planner/drafts/:id/execution-queue/blocked-events': {
    operationId: 'listPlanExecutionBlockedEvents',
    summary: 'List the blocked events of a plan\'s epic execution',
    description: 'Every time an issue of the execution became blocked (with its reason kind and text), and every resolution of such a blocker, oldest first. A repeated observation of the same blocked state is recorded once. Page with `cursor`; poll with the last `nextCursor` to read only new events.',
    tags: ['Planner'],
    pathParams: { id: PLAN_ID },
    query: EpicQueueBlockedEventsQuery,
    responses: {
      200: { description: 'A page of events.', schema: EpicQueueBlockedEventPage },
      400: { description: 'The cursor or limit is invalid.' },
    },
  },
  'POST /api/planner/drafts/:id/execution-queue/issues/:issueNumber/skip': {
    operationId: 'skipPlanExecutionIssue',
    summary: 'Skip a pending or blocked issue of an epic execution',
    description: 'The queue treats the issue as finished for scheduling: a sequential execution moves on to the next issue; in a graph execution its dependents wait on the skipped prerequisite unless `satisfiesDependents` is true. The GitHub issue is never closed or edited. Idempotent: skipping a skipped issue answers `already_skipped`.',
    tags: ['Planner'],
    pathParams: { id: PLAN_ID, issueNumber: ISSUE },
    requestBody: { schema: EpicQueueSkipRequest },
    responses: { 200: { description: 'The issue is skipped.', schema: EpicQueueActionResult }, ...refusals },
  },
  'POST /api/planner/drafts/:id/execution-queue/issues/:issueNumber/retry': {
    operationId: 'retryPlanExecutionIssue',
    summary: 'Retry a blocked issue of an epic execution',
    description: 'Clears the blocker and dispatches the issue again under the queue\'s normal guards (a paused plan holds it; a graph starts it once ready within its limit). An issue closed without merge is reopened first; one whose run reported a blocker is put back to pending. A wait for a human merge or a label handoff keeps its claim and is re-evaluated. Works for issues started through MCP `implement_plan`. Idempotent: repeating it answers `already_retried`.',
    tags: ['Planner'],
    pathParams: { id: PLAN_ID, issueNumber: ISSUE },
    requestBody: { schema: EpicQueueRetryRequest },
    responses: { 200: { description: 'The blocker is cleared and the issue is dispatched under the normal guards.', schema: EpicQueueActionResult }, ...refusals },
  },
};
