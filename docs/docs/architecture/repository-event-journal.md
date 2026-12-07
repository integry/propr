---
sidebar_label: "Repository Event Journal"
title: "Repository change-event journal"
description: "The durable, append-only journal of pull request, epic queue, plan issue and task changes: table, event types, payloads, idempotency and retention."
---

# Repository change-event journal

ProPR records pull request, epic queue, plan issue and task changes in a durable, append-only journal: the `repository_events` table. Each event is appended where the change is already persisted, so a coordinator can read one ordered stream per repository. It does not have to poll several endpoints and diff the results.

The journal is the source of truth. After each append ProPR also publishes a bare `activity:update` event over Socket.IO so the web UI can refresh. That event carries no payload, and a missed one loses nothing: the row is still in the journal.

This page covers the storage, the writer and the event catalog. Clients read and wait on the journal through `GET /api/repository-events` and `GET /api/repository-events/wait` and the MCP tools `list_repository_events` and `wait_repository_events` (see [Repository change events](../operations/api-reference.md#repository-change-events) in the API reference), or with `propr events list|wait` (see the [ProPR CLI](../features/propr-cli.md#settings-logs-and-system) command reference).

## Table

| Column | Meaning |
| --- | --- |
| `seq` | `INTEGER PRIMARY KEY AUTOINCREMENT`, used as the cursor. It only increases, and a position is never reused, even after retention deletes rows. |
| `repository` | `owner/repo`. Every read is scoped to one repository. |
| `domain` | `pull_request`, `epic_queue`, `plan_issue`, `plan` or `task`. |
| `type` | The event type within the domain (see below). |
| `entity_id` | PR number, epic execution id, plan issue id, plan id, or task id, as text. |
| `pr_number`, `issue_number`, `plan_id`, `head_sha` | Optional identifiers to filter on. `plan_id` is the plan (draft) id. |
| `payload` | Small JSON object (at most 4 KiB). |
| `dedupe_key` | Optional key, unique per repository. |
| `occurred_at` | ISO-8601 time of the change. |

Indexes: `(repository, seq)`, `(repository, domain, entity_id, seq)`, and a unique index on `(repository, dedupe_key)`.

`repository_event_floors` stores, for each repository, one past the highest `seq` that retention has deleted (see [Retention](#retention)).

The `domain` column has a CHECK constraint listing the domains; the `task` domain was added by rebuilding the table, keeping every row, its `seq` and the AUTOINCREMENT high-water mark, so existing cursors stay valid.

Rows are written by explicit application appends, not SQLite triggers. A later migration that rebuilds a source table therefore has nothing to recreate. This is different from `goal_events`.

## Writer

`appendRepositoryEvent(db, event)` in `@propr/core` (`packages/core/src/services/repositoryEventJournal.ts`):

- **Idempotent.** An event with a `dedupe_key` that already exists for the repository appends nothing, so webhook redelivery and job retries do not create duplicates.
- **Never throws.** A failed append is logged and counted (`getRepositoryEventJournalStats()`), and the operation that triggered it continues. A review score is still saved, a merge is still handled, and a queue still advances.
- **Transactional where the trigger is a database write.** Pass the caller's transaction and the event commits or rolls back with the change. The activity event is published only after that transaction commits.

`listRepositoryEvents(db, { repository, afterSeq, domains?, entityId?, limit })` returns events in `seq` order after a cursor. `pruneRepositoryEvents(db)` and `getRepositoryEventFloor(db, repository)` implement retention. Shared types (domains, event types, payloads, `UltrafixOutcome`) live in `@propr/shared` (`packages/shared/src/repositoryEvents.ts`).

## Event types

Payloads carry identifiers and small scalars only. They never include PR bodies, comment text, diffs, prompts, agent or tool output, file contents or log excerpts. The free-text reasons below are short, system-generated explanations, capped at 300 characters.

### `pull_request`

`entity_id` is the PR number.

| Type | Written by | Payload | Dedupe key |
| --- | --- | --- | --- |
| `opened` | `pull_request` webhook, `opened` | `baseRef`, `draft` | `pr:{n}:opened` |
| `head_changed` | `pull_request` webhook, `synchronize` | `previousHeadSha` (`head_sha` holds the new head) | `pr:{n}:head_changed:delivery:{X-GitHub-Delivery}` (none without a delivery id) |
| `review_scored` | `recordReviewScores` | `score`, `goal`, `goalReached`, `source`, `cycle`, `reviewerModel`; for an epic PR whose plan resolved also `epicPartial`, `epicMergedCount`, `epicTotalCount` | `pr:{n}:review_scored:{review_scores.id}` |
| `ultrafix_started` | `startLoop` | `goal`, `maxCycles`, `workEpoch` | `pr:{n}:ultrafix_started:{epoch}:{command comment}` |
| `ultrafix_ended` | `completeLoop`, `stopLoop` | `outcome` (`goal_reached`, `cycles_exhausted`, `style_findings_only`, `epic_incomplete`, `findings_disputed`, `stalled`, `stopped` or `failed`), `finalScore`, `reason`, `workEpoch` | `pr:{n}:ultrafix_ended:{epoch}:{command comment}` |
| `auto_merge_decision` | `recordAutoMergeDecisionEvent` | The `autoMergeDecision` metadata of the task timeline event. ProPR's direct merge (`opportunity` `check_merge`) records each merge (`action` `merged`) and each refusal: `action` `refused` with an eligibility `reason` such as `ultrafix_failed`, `review_failed`, `ultrafix_not_succeeded`, `epic_incomplete` or (transient) `ultrafix_active` and `review_unavailable`; `draft` or `propr_work_active`; or a policy `reason` such as `skipped_protected_path`. Only a PR that requests auto-merge gets a refusal event | `pr:{n}:auto_merge:{head}:{opportunity}:{action}:{reason}` (only when the head is known) |
| `merged` | `recordPullRequestOutcome`, and the Inbox merge marker in `notificationService` | none | `pr:{n}:merged` |
| `closed` | `recordPullRequestOutcome` | none | `pr:{n}:closed:{closedAt}` |

Ultrafix loop state lives in Redis, so its events are appended right after the state is saved. The writer is installed by every process that runs loops (the daemon, the worker and the API server) through `createUltrafixDeps()`. When a loop completes without an explicit outcome, its free-text reason is mapped to the coded outcome that MCP command progress already reports.

### `epic_queue`

`entity_id` is the epic execution id and `plan_id` is the plan. Each event is appended in the same transaction as the guarded queue update. If concurrent observers race, only the winner appends.

| Type | Written by | Payload |
| --- | --- | --- |
| `started` | `createEpicExecutionQueue` | `issues`, `advanceOn`, `parallel` |
| `advanced` | `advanceEpicQueue` | `fromIssue`, `toIssue`, `cursor` |
| `blocked` | Every write of a new `blocked_reason`: a head that must be merged, a missing or undispatchable head, an agent-reported blocker (`markEpicQueueHeadBlocked`), and a human-merge wait (`markEpicQueueAwaitingHumanMerge`) | `headIssue`, `blockedReason` |
| `completed` | `advanceEpicQueue` on the last head, and parallel completion | `fromIssue` (sequential), `cursor` |
| `finalization_failed` | `finalizeCompletedEpicQueue`, when a step of the plan's `epicOnComplete` policy (marking the epic PR ready for review, or starting Ultrafix on it) fails; finalization still completes. Once per execution and step (dedupe key). | `step` (`mark_ready` or `start_ultrafix`), `prNumber`, `error` |
| `finalized` | `finalizeEpicPullRequest` (`src/jobs/epicPrFinalization.ts`), when the Ultrafix loop on the completed epic's PR ends and the plan's `epicOnComplete` policy is `review` or `merge`. Once per loop end (dedupe key: execution, PR and the loop's work epoch). Not appended for a plan run without an epic queue. | `prNumber`, `result` (`merged`: GitHub reported the epic PR merged after it was handed to auto-merge, so a pending merge is journaled when the PR merges, from the `pull_request` webhook; `ready_to_merge`; `needs_attention`), `outcome` (the Ultrafix outcome), `score` (last score or null) |

A `blocked` event is appended only when the explanation changes, so rewriting the same reason appends nothing.

### `plan_issue`

`entity_id` is the plan issue id.

| Type | Written by | Payload |
| --- | --- | --- |
| `status_changed` | `updatePlanIssue`, `updatePlanIssueStatus`, `updatePlanIssueByPR` | `from`, `to` |

Each writer reads the rows it changes, with their prior status, in the same transaction as its guarded update and the append. One event is written per changed row, and nothing for rows its filters excluded or rows already at the new status (a redelivered webhook). There is no dedupe key, so a transition that repeats within one clock tick is still its own event. These writers already publish a `plan` activity event, so the journal does not publish a second one.

### `plan`

`entity_id` and `plan_id` are the plan (draft) id.

| Type | Written by | Payload |
| --- | --- | --- |
| `preflight_acknowledged` | `recordPlanPreflightAcknowledged`, after an epic or auto-merge start that passed `acknowledgePreflight: true` over preflight errors went ahead | `codes` (acknowledged error codes), `errorIssues`, `warningCodes`, `issueCount`, `acknowledgedBy`, `source` (`mcp` or `rest`) |
| `paused` | `pausePlanForSpendCeiling`, when the plan's spend reached its [spend ceiling](../features/planning.md#spend-ceiling) before it started an issue | `reason` (`spend_ceiling`), `spentUsd`, `ceilingUsd`, `source` (`plan` or `instance_default`) |
| `landed` | `recordPlanLanding` (`packages/core/src/services/taskPlanning/planLanding.ts`), when the plan's work reached its base branch: for a plan with an epic, its epic PR merged (by a person or by ProPR, by any merge method; seen from the epic PR's `closed` webhook, the `merge` handoff settlement, or the worker's recovery sweep); for a plan without an epic, its last issue merged (`checkAndUpdateDraftStatus` moving the plan to `merged`). An epic PR closed without merging records nothing. Once per plan (dedupe key `plan-landed:{planId}`). `pr_number` is the epic PR. | `baseBranch` (the epic PR's base, or the plan's base branch; `null` means the repository default branch), `epicPrNumber` (`null` without an epic), `mergeSha` (the epic PR's merge commit, `null` when unknown or without an epic) |
| `waiting` | `gateWaitingPlanStart` (`packages/core/src/services/taskPlanning/planWaitingStart.ts`), when a start (MCP `implement_plan` or the REST execution-queue start) was requested while one of the plan's prerequisite plans had not landed: nothing was dispatched and the request was stored | `waitingFor` (ids of the prerequisite plans in the plan's repository not landed yet), `waitingForElsewhere` (how many unlanded prerequisites are in other repositories; their ids are not exposed, since a reader of this repository's journal may not cover theirs), `source` (`mcp` or `rest`), `replaced` (whether it replaced a stored start) |
| `start_refused` | `startWaitingPlan`, when the automatic start of a waiting plan, after its last prerequisite landed, was refused (preflight, spend ceiling, a revoked grant…). Once per stored start (dedupe key `plan-start-refused:{planId}:{requestedAt}`); the owner also gets one Inbox notification | `code` (the refusal's error code, `START_FAILED` without one), `reason`, `source` |
| `generation_started` | `advanceDeferredPlan` (`packages/core/src/services/taskPlanning/planDeferredGeneration.ts`), when the last prerequisite of a plan set to `onPrerequisitesLanded: generate` or `generate_and_start` landed and its deferred generation claimed it. Once per run (dedupe key `plan-generation-started:{planId}:{runId}`) | `runId`, `onPrerequisitesLanded` |
| `generated` | The same chain, once the generation left the plan at review | `runId`, `onPrerequisitesLanded`, `itemCount` |
| `generation_failed` | The same chain, when the generation failed; the plan is `failed` and nothing is published. Also when the recovery sweep finds a `generate_and_start` publication interrupted after it created some issues (dedupe key `plan-publication-interrupted:{planId}:{runId}`): it is not resumed and the plan is `failed`. The owner also gets one Inbox notification | `runId`, `onPrerequisitesLanded`, `reason` (the safe summary the generation trace shows, or the publication step and the issues it created) |

Each acknowledged start appends one event (no dedupe key). A `paused` event is appended in the same transaction as the guarded write that paused the plan, so repeated observers of the ceiling append one. The append publishes a `plan` activity event with change `progressed`.

A `landed` event follows a conditional update that stores `task_drafts.landed_at` (and, for an epic, `landed_merge_sha`) only while `landed_at` is still null. The update and the event append run in one transaction, and a failed append rolls the update back, so a landing is never stored without its event and stays open for a later trigger. When the epic PR's `closed` webhook or the `merge` handoff settlement knows the merge but fails to record it, the landing (base branch, epic PR, merge SHA and merge time) is kept on the plan as `task_drafts.landing_retry`, which the recovery sweep records first, with no GitHub lookup, whether or not the plan has an epic execution queue; a failing retry is tried again after five minutes. The obligation is cleared in the same transaction that records the landing, or by the sweep once the plan is found already landed. A handoff settlement that cannot store that obligation keeps the pending handoff, so a later settlement records the landing. Only the writer whose update changed the row appends the event; once the transaction commits it calls the in-process landing subscribers (`subscribePlanLanded`). A failing subscriber is logged and leaves the landing recorded. A redelivered webhook, the `merge` handoff settling the same merge, or the sweep finding a landing already recorded appends nothing. The worker's recovery sweep (`reconcileEpicExecutionQueues` → `reconcilePlanLandings`) checks finalized epic plans without `landed_at`, however long ago they were finalized (an epic PR may stay open for review for weeks),, at most once every five minutes each and at most ten per sweep. Each sweep continues from where the previous one stopped (newest finalized first, wrapping around at the end), so older plans are reached however many newer epic PRs stay open. It records the landing of those whose epic PR GitHub reports merged, so a lost `closed` webhook is repaired within a few sweep intervals (about one interval per ten waiting plans). `get_plan` (MCP) and the REST plan response report it as `landedAt`.

### `task`

`entity_id` is the task id. `issue_number` holds the issue of an implementation task; `pr_number` holds the pull request of a follow-up, review or merge-conflict task. Events are appended by the task state manager (`WorkerStateManager`) right after it records the state change in `task_history`, so every job path journals the same way (`packages/core/src/services/taskJournalEvents.ts`).

| Type | Written when | Dedupe key |
| --- | --- | --- |
| `queued` | The task state is created (`pending`), or the task returns to `pending` | `task:{taskId}:queued:v{version}` |
| `started` | The task leaves `pending` for a running state, or a failed task is retried | `task:{taskId}:started:v{version}` |
| `completed`, `failed`, `cancelled` | The task reaches that terminal state | `task:{taskId}:{type}:v{version}` |

`version` is the task state's compare-and-set revision, so a republished transition appends nothing. A queue handoff (a `requeued` or `rescheduled` job recorded as `cancelled` without a terminal reason) is bookkeeping, not an end: it appends no `cancelled`, and resuming it appends no second `started`. A retry appends `started` and a new terminal event again.

Every `task` payload has:

| Field | Meaning |
| --- | --- |
| `taskId` | The task id. |
| `kind` | `implementation` (an issue task), `follow-up` (a pull request comment task), `review`, `merge-conflict` or `automation` (an automation run). Other task types, such as goals and task imports, are not journaled. |
| `issueNumber`, `prNumber` | The issue or pull request the task works on; the other is `null`. |
| `agent`, `model` | The agent alias and model the task was queued with, or `null`. |
| `attempts` | Retry attempts recorded so far. |

Terminal events (`completed`, `failed`, `cancelled`) add:

| Field | Meaning |
| --- | --- |
| `status` | The terminal state, the same as the event type. |
| `terminalReason` | The coded terminal reason, for example `timed_out`, `stalled`, `blocked`, `cancelled_by_user`, `cancelled_pr_closed`; `null` when none was recorded. |
| `durationMs` | Milliseconds from the run's `started` event to the terminal state, across any queue handoffs in between; `null` when the task never started. |
| `pullRequest` | `opened` (the task opened a pull request, including a continuation pull request), `updated` (it pushed a commit to an existing one) or `null`. |
| `failureCategory` | On `failed` only: the coded terminal reason, else the recorded error category (for example `claude_execution`, `git_operation`, `worker`), else `unknown`. Free-text categories are reported as `unknown`. `null` on other events. |

Payloads are built from identifiers and coded fields only. They never include the task's reason text, error message, prompt, agent or tool output, comment bodies, logs, notification recaps or file contents. A task event has no activity mapping: the task state update already publishes its own realtime event. Like every append, a failed task event is logged and the task carries on with the same outcome.

## Realtime

The activity envelope (`packages/shared/src/activityEvents.ts`) has a `pull_request` domain. Each event mapping is shown below:

| Journal event | Activity domain | Change |
| --- | --- | --- |
| `pull_request`/`opened` | `pull_request` | `created` |
| `pull_request`/`ultrafix_started` | `pull_request` | `started` |
| `pull_request`/`ultrafix_ended` | `pull_request` | `completed` (the loop ended on its own: goal reached, only stylistic findings left, or a partial epic review that met the goal, `epic_incomplete`, which is not a success), `failed` (cycles exhausted, failed, or `findings_disputed`: a finding raised a third time after a decline, left for a person to decide, or `stalled`: the review score stopped improving), or `cancelled` (stopped); read the event's `outcome` to tell success apart |
| `pull_request`/`merged`, `closed` | `pull_request` | `completed`, `cancelled` |
| other `pull_request` events | `pull_request` | `progressed` |
| `epic_queue`/`started`, `blocked`, `completed` | `plan` (entity: the plan id) | `started`, `blocked`, `completed` |
| `epic_queue`/`advanced`, `finalization_failed`, `finalized` | `plan` (entity: the plan id) | `progressed` |

## Retention

The daemon's hourly maintenance sweep (the same one that reclaims stale draft context) deletes events of every domain, `task` included, older than 30 days, and only those: an unexpired event survives even if an older-stamped event (a delayed delivery, or an outcome stamped with its merge time) was appended after it. For each pruned repository it stores `floor_seq` in `repository_event_floors`. That value is one past the highest deleted `seq`, and it never moves backwards.

A reader holding cursor `c` for a repository may have missed pruned events when `c < floor_seq - 1`. Unexpired events below the floor stay readable. A `fromStart` read pages through them with cursors that also carry the repository's retention generation (a digest of its `repository_event_floors` rows); such a cursor stays valid below the floor until retention next prunes the repository, which rewrites `pruned_at` even when the floor does not move. This tells an expired cursor apart from an empty result. A repository that has never been pruned has floor `1`.

Sequence numbers are assigned independently by every ProPR instance, so two instances that journal the same repository have overlapping `seq` ranges. Each database therefore has a durable journal identity (`repository_event_journal_identity`, created once by migration), and every cursor carries it. A cursor issued by another journal is rejected with `CURSOR_INVALID` before its position is checked, even when its repository and `seq` fall inside this journal's range, so resuming on the wrong instance never silently skips unread events.
