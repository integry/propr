# MCP capability coverage and acceptance checklist

The executable catalog is `packages/api/mcp/tools.ts` and its `tools*.ts`
modules. `tools/list` filters capabilities by the authenticated grant and
current administrator permissions. All listed tools have implementations;
there is no generic REST or shell execution tool.

The catalog covers the supported backend workflows below, including non-secret
configuration. Live provider and chat-host acceptance are separate from this catalog.

## Product-operation mapping

| Product operation | MCP tool(s) or explicit boundary |
| --- | --- |
| Identity, instance, permissions, setup | `get_connection`, `get_setup_status` |
| Configured repositories and enabled agent models | `list_repositories`, `list_models` |
| Exact/fuzzy reference lookup | `resolve_reference`; ambiguous names return candidates |
| Cross-repository “what is happening now” | `get_current_activity`; running tasks, active goals, plans being generated, queued work and blockers waiting on a human, for every repository in the grant at once. Optional exact `repository`; `includeRoutine` keeps filtered Inbox noise; `activity` resource |
| “What has been done recently” | `get_recent_activity`; one merged newest-first timeline of terminal tasks, opened/merged pull requests, finished goals, published plans, reviews, ultrafix loops and blocking notifications. `sinceMinutes` or `since`/`until`, default 60 minutes and at most seven days; `activity/recent` resource |
| LLM cost export | `get_cost_breakdown`; recorded executions grouped by `day`, `repository`, `agent`, `model`, `reasoning_level`, `execution_type` and/or `outcome` (`success`/`failed`), with executions, tasks, input/output/cache tokens, USD cost and runtime-reported compute usage (wall time, CPU-seconds, compute cost) per row plus `totals`. Same rows as `GET /api/stats/cost`; `period` defaults to `30d`; without `repository` it covers only the repositories in the grant, and executions without a task are left out. Unrecorded dimensions and costs are `null` |
| Task/PR work overview | `get_work_overview`; running, recent or all task summaries joined to bounded current PR head, review, checks, merge state, newest ProPR review and ultrafix state, using one aliased GraphQL call per repository |
| Draft list/read/create/update/delete | `list_plans`, `get_plan`, `create_plan`, `update_plan`, `delete_plan`; `list_plans` takes an optional `status` filter (`active`, any persisted plan status such as `draft`/`generating`/`refining`/`review`/`approved`/`executed`/`executing`/`pr_created`/`merged`/`failed`, or `all`, the default), applied in the query so `offset`/`limit` page the filtered set. `delete_plan` removes idle (`draft`/`review`/`approved`) and terminal (`failed`/`merged`) plans; its `expectedRevision` is an optional guard that is rejected with `STALE_REVISION` only when stale, and a plan that is generating, refining or executing is refused with `PLAN_NOT_DELETABLE`. `mcp_revision` (returned by `get_plan`) is an MCP-internal optimistic-concurrency token, not a user-facing number, and is not shown in the web UI |
| Plan revision history | `list_plan_revisions`, `get_plan_revision`, `restore_plan_revision`; every replaced plan is kept (up to 50 per plan), revisions expose their persisted cause (`generation`, `refinement`, `manual_edit`, `restore`, `rename` or `unknown`), and a restore requires the exact `expectedRevision` and is refused for published or busy plans |
| Generate/refine a plan | `generate_plan`, `refine_plan`; refinement output is schema-validated before replacement and an invalid result remains observable as `REFINEMENT_OUTPUT_INVALID` without destroying the prior plan |
| Propose what to work on next (web UI **Improve** tab) | `generate_repository_improvements`; same inputs and category validation as `POST /api/repos/improvements` (`categories` and/or `customPrompt`, optional `branch`, `referenceRepository`, `model`, `contextLevel`). Returns an `accepted` receipt immediately; generation runs in the background and `get_operation` reports `running`, then `completed` with `result.suggestions` (`{ title, description }`) and `estimatedDurationMs`/`actualDurationMs`/`isHistoricalEstimate`, or `failed` with `IMPROVEMENTS_OUTPUT_INVALID`. A generation that does not settle within 30 minutes is reported `unknown` with `IMPROVEMENTS_OUTCOME_UNAVAILABLE`. Nothing is written to GitHub |
| Publish GitHub issues | `publish_plan`; publication does not start implementation. A recoverable partial publication stays inspectable and requires a fresh receipt with `resume: true`, which adopts marked issues before creating missing ones |
| Selected issues, model, epic, bounded ultrafix and explicit auto-merge | `implement_plan`: epics default to sequential selected issues in publication order; `epicExecution: "parallel"` restores fan-out; `epicAdvanceOn: "merged"` (default) or `"terminal"` controls advancement. Sequential mode requires one model. |
| Plan scheduling | `pause_plan` holds the next queued issue; `resume_plan` starts the held queue head. `get_plan.epicQueue` and `get_operation.targetState.epicQueue` expose issues, cursor, head, status, advanceOn and blockedReason; closed/failed heads block merged-only queues until fixed and merged. Receipts remain accepted until queue completion. |
| Blocked epic issues | `list_plan_blocked_events` lists an execution's blocked transitions and resolutions with a cursor (one event per blocked state, also raised as a deduplicated `plan` Inbox notification and plan-domain `blocked` activity); `skip_plan_issue` marks a pending or blocked issue skipped (a graph's dependents wait unless `satisfiesDependents`); `retry_plan_issue` clears a blocker and dispatches the issue under the normal guards. Both actions are guarded by `executionId` and `expectedState` and idempotent. |
| Native goal capabilities/start/read/input | `get_goal_capabilities`, `create_goal`, `list_goals`, `get_goal`, `wait_goal`, `list_goal_inputs`, `list_goal_attention`, `get_agent_activity`, `send_goal_input`; `list_goals` takes an optional `repository` and a `state` filter (`active`/`completed`/`failed`/`all`), `get_goal` adds newest narration, task progress, checkpoint state, `pendingInput`, the open blockers in `goal.attention` and the pull requests the goal produced, `list_goal_attention` lists only goals waiting on the operator (repository-filtered and bounded), `wait_goal` waits at most 30 seconds per request for a confirmed lifecycle state, a new checkpoint or a newly opened blocker (`until: blocked`) on a durable per-goal cursor, and `send_goal_input` takes a `kind` (`instruction` or `question`) that distinguishes the request without changing the single durable goal input this backend persists |
| Goal controls/model changes | `pause_goal`, `resume_goal`, `cancel_goal`, `continue_goal` (reopens a failed, completed or cancelled goal, optionally with a message), `set_goal_model` |
| Start one-off work through a new GitHub issue | `create_task`, `get_task_submission`, `list_task_submissions`, `retry_task_submission`; ordinary issue execution without a plan or goal. Submission progress distinguishes issue creation, queueing, running and terminal task/PR state. `create_task` takes the same bounded `runUltrafix`/`ultrafixGoal`/`ultrafixMaxCycles` and `autoMerge` options as `implement_plan` (an omitted `ultrafixGoal` resolves to the instance `ultrafix_rating_goal` at call time), applied as the shared `ultrafix` and `auto-merge` issue labels. Submission reads return `firstTaskId` (first execution) and `latestTaskId` (newest replacement attempt or label retry) beside the compatibility `taskId`; `create_task` creates the REST submission under the key `mcp-{operationId}` (see [Idempotency and retries](mcp.md#idempotency-and-retries)) |
| Automations: saved definitions, runs and the run trigger | `list_automation_definitions`, `get_automation_definition`, `get_automation_definition_contract`, `list_automation_templates`, `list_automation_runs`, `get_automation_run` (read); `trigger_automation_run`, `approve_automation_run`, `reject_automation_run` (execute). Every repository of a definition is authorized against the grant on every call, so a definition with one inaccessible repository is hidden from lists and refused with `REPOSITORY_FORBIDDEN`; another owner's definition or run is `NOT_FOUND`. `trigger_automation_run` is the shared trigger primitive (trigger kind `mcp`, cost-gated, so a run may be created `deferred` or `skipped`); its `idempotencyKey` maps to one run. `get_automation_run` returns the free-form report, truncated over 200 KB with `reportTruncated: true` and a UI `url`. `approve_automation_run`/`reject_automation_run` decide preview-mode runs awaiting approval. `get_operation` follows trigger and approval receipts through `targetState` (`state`, `reportedAt`, `finishedAt`) to `completed` (run completed, rejected or skipped) or `failed`. A grant issued to an agent run gets `AGENT_RECURSION_FORBIDDEN` from the three mutations |
| Task progress, narrated agent activity, history and bounded execution logs | `list_tasks`, `get_task`, `get_agent_activity`, `get_task_events`, `get_task_logs`; `list_tasks` takes an optional `repository` and the same `state` filter, and `get_task` adds recent events, newest narration, execution timing, `changesSummary` counts, its linked pull request and its automatic-replacement `lineage` (`attemptNumber`, `rootTaskId`, `replacesTaskId`, `replacedByTaskId`, `replacementCause`, `replacementState`, and `attempts` only when there is more than one); `list_tasks` rows of a replacement lineage add `attemptNumber`, `replacesTaskId` and `replacedByTaskId` |
| File changes and followup | `get_task_changes`, `send_task_followup` |
| Task/operation cancellation and receipts | `cancel_task`, `get_operation`, `list_operations`, `cancel_operation`; durable lifecycle, timestamps, artifacts, progress and sanitized structured failures. `list_operations` is a bounded receipt index with repository/tool/lifecycle/time filters; refresh one result with `get_operation` |
| Structured failure diagnosis | Every tool failure returns the shared `error` envelope: stable `code`, safe `message`, `stage`, `retryable`, `status`, optional bounded `details`, and optional sanitized `cause`. Mutations with uncertain external effects persist `OUTCOME_UNKNOWN` instead of claiming rollback or safe replay |
| Delete inactive task history | `delete_task`; bulk cleanup uses explicit individual handles |
| Pull request inventory across the grant | `list_pull_requests`; newest-first, with ProPR task/goal/plan correlation, `openedWithinMinutes`/`updatedWithinMinutes` recency filters, an optional newest comment and `propr.ultrafixActive`. Omit `repository` to cover the grant; `repositories/{owner}/{repo}/pulls` resource |
| Ordinary PR follow-up comment | `comment_on_pull_request`; optional `expectedHead`, natural-language message only. An omitted head is resolved by the server and every receipt reports `resolvedHead`/`headSource`. A message that starts a slash command is rejected with `USE_EXPLICIT_TOOL`, naming the tool for that command (for example `record_scope_decision` for `/scope`, `validate_review_findings` for `/validate`) |
| PR model routing by managed label | `set_pull_request_model`; converges the labels the repository already defines onto exactly one enabled agent model. No label is ever created |
| Starting or re-arming an ultrafix loop | `start_ultrafix`; requires `expectedHead` and rejects a moved head with `STALE_HEAD`. Posts the same `/ultrafix` command a hand-typed comment does, whose intake re-adds the `ultrafix` label and starts the loop. Optional `ultrafixGoal`/`ultrafixMaxCycles` default to the instance `ultrafix_rating_goal`/`ultrafix_max_cycles`. Listed under execute scope and additionally requires review scope; returns a durable receipt tracked like `run_ultrafix` |
| Stopping an ultrafix loop | `stop_ultrafix`; requires `expectedHead` because a moved head may contain a human fix the loop should still review. Removes the `ultrafix` label so the loop starts no further cycle. Listed under execute scope and additionally requires review scope; a cycle already running may still finish |
| PR read/review/fix/ultrafix | `get_pull_request`, `get_pull_request_discussion`, `review_pull_request`, `fix_review_findings`, `run_ultrafix`; the three append-only commands accept optional `expectedHead` and report `resolvedHead`/`headSource`, plus exact comment and F#/S# selection (merge blockers required, named suggestions optional), reviewed head, partial coverage and consumed records. `review_pull_request` takes an optional `model` alias or list of aliases; each is validated against enabled models, fans out one independent `/review <model>` per model at the same head, returns one `reviews` receipt per model and never changes the PR's model labels |
| Pull request readiness verdict | `get_pull_request_readiness` (read scope, read-only; args `repository`, `pullRequest`, with `number` accepted as an alias); the same verdict as `GET /api/pull-requests/{number}/readiness` and `propr pr readiness <number> --json`. Returns `verdict` (`merged`/`closed` from the PR state; otherwise `blocked` if any gate fails, else `waiting` if any gate waits, else `unknown` if any gate is unknown, else `ready`), every gate with `status` (`pass`, `waiting`, `fail`, `unknown`, `not_applicable`) and a stable `reason`, plus `blockingReasons` (failed gates) and `waitingReasons` (waiting or unknown gates). Gates and reason codes: `open` (`pull_request_open`, `pull_request_merged`, `pull_request_closed`); `not_draft` (`not_draft`, `draft`); `checks` (`checks_passing`, `checks_not_passing`, `no_ci`, `waiting_for_ci`, `unavailable`); `mergeable` (`mergeable`, `merge_conflict`, `branch_behind_base`, `branch_protection_blocked`, `merge_state_unknown`); `human_review` (`approved`, `no_changes_requested`, `changes_requested`, `review_required`, `review_state_unavailable`); `ai_review` (`goal_reached`, `no_review`, `review_stale_head`, `score_below_goal`, `review_scores_unavailable`; not applicable when ProPR has not reviewed the PR and it has no `ultrafix` label); `ultrafix` (`ultrafix_succeeded`, `ultrafix_failed_review_reached`, `ultrafix_active`, `ultrafix_pending`, `ultrafix_failed`, `ultrafix_state_unavailable`, `ultrafix_not_requested`); `active_work` (`no_active_work`, `propr_work_active`, `active_work_unavailable`; an unreadable queue is unknown, never idle); `policy` (the auto-merge policy reason such as `armed` or `skipped_protected_path`, or `auto_merge_not_requested`; fails as `ultrafix_failed` or `review_failed` when a requested auto-merge is refused for that reason; unknown as `auto_merge_request_unavailable` when the linked issue cannot be read, or `pull_request_changed` when the head or base moved during the evaluation; it changes the verdict only when the PR or its linked issue carries `auto-merge`). Also reports `review`, `ultrafix`, `checks` and `autoMerge` (eligibility, its reason, including `ultrafix_failed` and `review_failed`, and the policy reason). Your repository access is checked as for `get_pull_request`; the evaluation runs as the ProPR GitHub App and never writes to GitHub or Redis, updates the branch, merges, or arms or withdraws auto-merge |
| Repository change events (cursor read and bounded wait) | `list_repository_events` and `wait_repository_events` (read scope, read-only; args `repository`, `afterCursor?`, `fromStart?`, `domains?` (`pull_request`, `epic_queue`, `plan_issue`), `types?`, `pullRequest?`, `planId?`, `limit` (max 100); the wait adds `timeoutSeconds`, default 15, max 30, and receives the request's abort signal). The list returns `{events, cursor, truncated}`; the wait returns `{outcome: events\|timeout, events, cursor, waitedMs, timeoutSeconds}`, at once when matching events already exist after the cursor, with the cursor unchanged on a timeout. Each event is `{cursor, domain, type, repository, pullRequest?, issueNumber?, planId?, entityId, head?, payload, occurredAt}`. Cursors are opaque (`rec1.` + base64url of the repository and journal position); delivery is at-least-once and ordered by journal position, so a client resumes with the last cursor it processed. A call without a cursor starts at the current end of the journal (current cursor, no history) unless `fromStart` is true. Errors: `CURSOR_INVALID`, `CURSOR_WRONG_REPOSITORY`, `CURSOR_EXPIRED` (below the retention floor; never an empty result), `WAIT_LIMIT` (concurrent waits per owner per API process, shared with REST and the CLI), `WAIT_ABORTED`, `INVALID_INPUT`. Repository access is checked as for `list_pull_requests`. The same reads are `GET /api/repository-events`, `GET /api/repository-events/wait` and `propr events list\|wait [--json] [--follow]` |
| Update branch (clean) | `update_pull_request_branch`; GitHub's update-branch for a branch that merges cleanly. `expectedHead` is required to avoid updating code the caller has not seen; a conflicting branch is rejected with `GITHUB_REJECTED` |
| Scope decision (`/scope`) | `record_scope_decision`; `decision` text (multi-line), optional `expectedHead` (an omitted head is resolved by the server; the receipt reports `resolvedHead`/`headSource`, `commentId` and `url`; a moved given head fails with `STALE_HEAD`). An empty decision fails with `INVALID_INPUT` before anything is posted. Posts the same `/scope` command a hand-typed comment does, so the existing intake records and acknowledges it. Execute and review scope. `get_operation` reports `completed` once ProPR's acknowledgement is posted or `failed` (`SCOPE_DECISION_REFUSED`) with the refusal reason. `get_pull_request_discussion` marks acknowledged `/scope` comments with `scopeDecision: true` and unbound or unacknowledged ones with `false` |
| Finding validation (`/validate`) | `validate_review_findings`; optional `findings` (F# ids; S# accepted, never validated; omitted means every open merge blocker) and optional `expectedHead`. Execute and review scope, like `record_scope_decision`; same head handling and receipt shape as `fix_review_findings`; unknown, consumed or expired ids fail with `FINDINGS_UNAVAILABLE` and per-id reasons. Posts the same `/validate` command a hand-typed comment does. `get_operation` follows the validation task to its terminal state and returns `result.validation` with the verdict and evidence per finding as the validation comment reports them |
| Resolve merge conflicts (`/merge`) | `resolve_merge_conflicts`; requires `expectedHead` and rejects a moved head with `STALE_HEAD`. Posts the same `/merge` command a hand-typed comment does, whose intake merges the base into the PR branch and resolves conflicts with an agent. A PR without a ProPR processing label is rejected with `PULL_REQUEST_NOT_MANAGED` before anything is posted. Execute scope; returns a durable receipt that `get_operation` follows to the merge task |
| Guarded PR merge | `merge_pull_request`; `expectedHead` is required to avoid merging code the caller has not seen |
| Close a PR without merging | `close_pull_request`; for a submission that should not proceed (duplicate, out of scope, invalid or harmful). Requires `expectedHead` and a `reason`, which is posted as a comment before the PR is closed; a moved head fails with `STALE_HEAD`. The branch is kept and the PR can be reopened in GitHub |
| Approve waiting GitHub Actions runs | `approve_pull_request_workflow_runs`; approves the runs of an open PR that wait for a maintainer (fork or first-time contributor CI). Requires `expectedHead` (`STALE_HEAD` when moved); a PR that changes workflow or action definitions under `.github` is refused with `CI_CONFIGURATION_CHANGED`, and a credential without Actions write access gets `ACTIONS_WRITE_REQUIRED`. Returns the approved runs; an empty list means nothing was waiting on that head |
| Plain PR labels | `update_pull_request_labels`; adds and/or removes labels the repository already defines on an open PR (for example the trigger label from `get_ai_primary_tag`). Unknown labels fail with `LABEL_MISSING` and are never created; managed labels are refused with `MANAGED_LABEL` (`llm-*` belongs to `set_pull_request_model`, `ultrafix` to `start_ultrafix`/`stop_ultrafix`). `expectedHead` is optional; the receipt reports `resolvedHead`/`headSource` |
| Preview/revert a PR commit | `get_pull_request_revert_preview`, `revert_pull_request_commit`; exact commit, comment and head |
| Published visual evidence | `list_visual_previews`, `get_visual_preview`; list exact task/PR preview metadata, then fetch bounded/downscaled image content. Videos remain metadata-only; `repositories/{owner}/{repo}/previews/{previewId}` resource |
| Comment image attachments | `get_comment_attachment`; fetch one `github.com/user-attachments` image embedded in an issue/PR comment (or description) through the caller's GitHub access as bounded/downscaled image content, independent of ProPR managed preview storage. Discover attachments from `get_pull_request_discussion` comment `attachments`. Videos remain metadata-only |
| Bundled product documentation | `list_docs`, `search_docs`, `get_doc`; stable paths, bounded section/chunk reads, normalized redacted content and `docs/{path}` resource. The MCP guide is `mcp/guide` |
| Configuration discovery | `find_setting`; structured UI/MCP/CLI/environment reachability, permissions, restart requirements and browser/environment-only boundaries |
| Indexed overview/tree/path/search/freshness | `get_repository_context` |
| Repository file search and reading (search-then-read) | `search_repository_files`, `read_repository_file`; read scope, `readOnly`. Search returns paths only: `mode: "semantic"` (default) ranks files with the planner relevance engine (indexed file summaries plus path and git-history signals) and reports `freshness` (`indexingStatus`, `lastIndexedHash`, `usedIndex`, `stale`, `caveat`); an unindexed, in-progress or failed index degrades to path and git-history heuristics with a caveat instead of failing, while an index built from another commit (or one that does not record its commit) still ranks with its summaries but reports `stale: true` and a caveat; a branch with no index falls back to the `HEAD` index, reported as `indexBranch: "HEAD"`. `mode: "literal"` runs an exact, non-regex `git grep` at the resolved commit, case-insensitive unless `caseSensitive: true` (requests a UTF-8 locale), and returns per-file `matchCount` and `lineMatches` (a file the scan budget stopped inside is flagged `countTruncated`, its count a lower bound); no match is an empty `matches` array with `totalMatches: 0`. `literalSearchCaveat` discloses that Git-classified binary files, including text marked `-diff`, are skipped and not counted. Both modes take an optional `branch`/`ref`, a repository-relative `path` prefix and `offset`/`limit` pagination with `nextOffset`. Reads come straight from the git object database at the exact `commit`, bounded by `startLine`/`endLine`, `maxLines` (default 800, max 1000) and `maxBytes` (default 120000, max 200000) and the 256 KiB response limit on the JSON-encoded content; a capped read sets `truncated: true` and `nextStartLine`. File content and line previews are returned as committed (never reformatted as JSON), with only credential-shaped strings masked. Each call refreshes the requested branch/tag/HEAD from GitHub rather than trusting the shared clone's local branches, and answers from the cached commit with a `refCaveat` when GitHub is unreachable. Literal scans are streamed under an output budget and report `scanTruncated`; a page that would overflow the response ends early at `nextOffset`. Failures map to `INVALID_PATH` (`..` segments, absolute or backslash paths, directories, symbolic links), `INVALID_REF`, `FILE_NOT_FOUND`, `REF_NOT_FOUND`, `BINARY_FILE`, `FILE_TOO_LARGE`, `REPOSITORY_FORBIDDEN` and `REPOSITORY_RETRIEVAL_FAILED` (502 retryable for clone/fetch failures, 500 for local git or ranking failures) |
| Indexing launch/cancellation | `index_repository`, `stop_repository_indexing`; explicit repository/branch |
| Repository TODO CRUD/category CRUD | `list_todos`, `get_todo`, `create_todo`, `update_todo`, `delete_todo`, `list_todo_categories`, `create_todo_category`, `update_todo_category`, `delete_todo_category` |
| TODO category movement/order | `move_todo`; order fields on TODO/category update |
| Star/hidden repository preferences | `get_repository_preferences`, `update_repository_preferences` |
| Inbox notifications read/dismiss/clear | `list_notifications`, `get_notification`, `get_notification_unread_count`, `mark_notification_read`, `dismiss_notification`, `update_notifications`, `mark_all_notifications_read`, `clear_notifications`; without `repository` these cover system notifications and every repository in the grant; `notifications` and `notifications/{id}` resources |
| Notification preferences, categories and quiet hours | `get_notification_preferences`, `update_notification_preferences`, `set_notification_category_preferences` |
| Bounded plan/goal attachments and owned upload artifacts | `upload_attachment`, `get_artifact`, `get_attachment`; authenticated download links, no remote URL download |
| Execution/model settings | `get_execution_settings`, `update_execution_settings` |
| Agent-run admission capacity | `get_agent_run_admission`; read-only. Whether admission is enabled, the global limit and its source, and globally and per direct agent the ceiling, holders by state, nested executions apart, waiting launches by reason (global limit, agent ceiling) and deferred jobs; per runner its connection, effective limit, running and waiting counts, wait reasons and the tasks on it; plus queue worker concurrency and repository workflow slots, each labelled. Task IDs and repositories only within the grant. Not subscription usage (`get_provider_usage`). Same data as `GET /api/agent-run-admission` and `propr admission` |
| Runners | `list_runners` (instance-settings permission; read-only) lists every runner with kind, OS and architecture, emulation, connection, last seen, capabilities, inferred, operator-set and effective limit, running and waiting counts with wait reasons, rate and its source, package status, load, health and provider machines (state, age, cost so far). `set_runner_limit` (member-administration permission) sets or clears an operator limit. Same data and change as `GET /api/admin/runners/status`, `PUT /api/admin/runners/:runnerId/limit` and `propr runner list|limit`. Adding, revoking, enabling, disabling and rate changes stay in Settings > Runners, REST and `propr runner` |
| GitHub trigger users, blocklist and exempt bots | `get_trigger_access_configuration`, `update_trigger_access_configuration`; environment-owned values are read-only |
| Repository configuration | `get_repository_configuration`, `create_repository_configuration`, `update_repository_configuration`, `remove_repository_configuration` (branch/alias/enabled/CI followup/follow-up CI cancellation and its selected validation workflows/automatic pull request assignment/visual preview policy); instance permission and explicit repository grant required |
| Direct agent configuration | `get_agent_configuration`, `create_agent_configuration`, `update_agent_configuration`, `remove_agent_configuration`; actual types/models, alias, enablement, model labels/reasoning, CLI versions; new agents start disabled for secure login. `discover_agent_models` lists the models a Pi agent's own credentials can use (`pi --list-models`, read-only, cached per credential state; `refresh: true` asks Pi again) and marks catalog models whose provider needs a login |
| Synthetic-agent composition | `create_synthetic_agent`, `update_synthetic_agent`, `remove_synthetic_agent`; pool models/members, strategy, priority and usage thresholds; existing reference/default guards |
| Advanced indexing policy | `get_indexing_configuration`, `update_indexing_configuration`; primary/fallback alias:model, prompt, enablement and runtime cooldown state |
| Provider policy | `get_provider_policy`, `update_provider_policy`, `get_provider_status`, `get_provider_usage`, `refresh_provider_usage`, `detect_provider_service`; Agent Tank integration mode (`disabled`/`bundled`/`external`) and, for external, the service origin; no credential entry |
| Execution/review/context | `get_execution_settings`, `update_execution_settings`; worker concurrency, analysis/planner models, review model/prompt/context enablement/model/budget, reasoning, bounded ultrafix defaults the `followup_requires_assignment` assignment gate (default off) and `review_status_check_enabled` (publish the `ProPR review` status, default on) |
| Workflow labels and keywords | `get_`/`update_` tools for `followup_keywords`, `followup_ignore_keywords`, `primary_processing_labels`, `pr_label`, `ai_primary_tag` |
| Runtime package configuration/build | `get_runtime_configuration`, `update_runtime_configuration` |
| Held follow-up handoffs (maintenance) | `list_followup_handoffs`, `get_followup_handoff`, `resume_followup_handoff`, `release_followup_handoff`; the operator decisions behind `/api/admin/followup-handoffs` and the Settings → Maintenance → Held follow-ups section, under `instance.manage_runtime` |
| Instance membership administration | `list_instance_members`, `add_instance_member`, `set_instance_member_role`, `remove_instance_member`, `get_instance_role_audit` manage directly assigned instance roles; existing last-admin guards. Trigger whitelist changes stay separate: follow up with `update_trigger_access_configuration`, as the web UI offers after an add or remove |
| Plugin state (read-only) | `list_plugins`, `get_plugin` (`instance.manage_settings`): installation state, Needs approval, enable blockers, connection states, settings and recent audit events; never connection secrets. Install, configure and enable through `/api/instance/plugins/v1` |
| Shared repository chat history | `get_repository_chat`, `save_repository_chat_message`, `delete_repository_chat_message` |
| MCP access observability | Durable `mcp_access_log` row per tool call, resource read, prompt fetch and authentication failure; `GET /api/admin/mcp/logs` and `GET /api/admin/mcp/logs/stats`, both behind the existing `instance.manage_settings` permission; last-used and 24-hour request counts per connected app on `/mcp/apps`. Only names, identifiers, counts, sizes and outcomes are stored, and no MCP tool reads the log |
| GitHub credentials, provider login, agent secrets, push subscription | Browser settings/login links from connection/setup; never collect secrets through tools |
| Deployment/release | Existing operator CLI/scripts only. No corresponding deployment backend was found; no fictitious deployment tool is advertised. `deploy` is reserved and confers no operation by itself. |

## Settings reachability

The generated [Where Each Setting Lives](./docs/operations/settings-locations.md)
page is the single source of truth for UI, MCP, CLI, and environment locations.
MCP clients can query the same structured catalog with `find_setting`, including
settings that are intentionally browser-only or environment-only.

## Implementation checklist

- [x] Official maintained SDK and published protocol/package verification.
- [x] Both protocol eras on the same URL with one real tool implementation.
- [x] Separate MCP authentication before GitHub-bearer middleware.
- [x] Standalone direct OAuth, durable encrypted grants, S256 PKCE, code
  consumption, refresh rotation/reuse revocation, metadata, public CIMD/DCR.
- [x] Exact redirect validation and explicit callback/loopback limitation.
- [x] Browser consent with requested-scope subset and repository selection, CSRF protection, connected
  apps and revocation; Chromium desktop/mobile behavior and image evidence.
- [x] Opt-in signed Connect delegation, audience/instance/installation/user
  binding, persistent key/proof registration, per-request online validation and
  proof-bound server-to-server GitHub credentials against the actual routing contract.
- [x] Scope, configured-repository, current GitHub and instance access checks;
  owner checks for plans/goals/TODOs/artifacts and private native goal tasks.
- [x] Revision counter invalidated by all draft writers through a SQLite trigger.
- [x] Durable mutation keys, atomic duplicate exclusion, restart-readable
  receipts, bounded polling, explicit uncertain external outcomes.
- [x] Fixed tool schemas, annotations, bounded results and credential redaction.
- [x] Resources and mutation-free workflow prompts; durable text/voice handles.
- [x] Cross-repository activity digest and recent-activity timeline, with the
  Inbox noise filter applied inside the bounded scan.
- [x] Repository-optional goal/task listing with a lifecycle filter, one-call
  goal and task detail, and the persisted operator-input history behind it.
- [x] Pull request inventory with ProPR correlation, newest-first discussion,
  ordinary follow-up comments, managed model-label routing and clearing the
  ultrafix circuit breaker.
- [x] Durable MCP access log with its bounded retention sweep, the
  permission-guarded admin read/stats API, and per-app last-used activity.
- [x] Direct/Connect operator docs, wire contract, rollback and capability mapping.
- [x] The bundled `propr` operator skill served through the MCP Skills extension
  (`io.modelcontextprotocol/skills`, SEP-2640) with the SDK's `ext/skills`
  helpers: declared capability, `skills/list`/`skills/get`, digest manifest and
  byte-identical `resources/read`, one source of truth with the CLI.

## Verification checklist and known limits

- [x] OAuth HTTP token exchange, invalid PKCE/resource/redirect, replay,
  concurrent refresh reuse, revocation and encrypted storage tests.
- [x] Both official SDK clients discover tools/resources/prompts, invoke real
  SQLite draft creation/revision/publication and observe worker-state fixtures.
- [x] Both SDK eras invoke real implementation/followup handlers with GitHub
  and queue fixtures; concurrent starts enqueue once; explicit auto-merge
  false clears the label. Guarded PR review/fix/ultrafix/update/merge transitions.
- [x] Both SDK eras exercise persisted goal lifecycle, TODO/category movement,
  deletion replay, notifications, settings, preferences and attachment chunks.
- [x] Real ES256/JWKS tests plus the pinned actual Worker/core integration check
  online validation, proof/key/instance/installation/repository restrictions,
  encrypted credential handoff and membership/revocation denial.
- [x] SQLite file reopen and concurrent durable dedup test.
- [x] One end-to-end operator-surface regression drives the real catalog through
  `get_current_activity` → `get_goal`/`get_task` → `list_pull_requests` →
  `get_pull_request_discussion` → `comment_on_pull_request` →
  `set_pull_request_model` → `stop_ultrafix`, then asserts the access log
  recorded every invocation, including a scope denial and a forbidden-repository
  denial, and reads that session back through the admin log API
  (`packages/api/test/mcpOperatorSurface.test.ts`, wired into `test:mcp`).
- [x] Repository retrieval runs `search_repository_files` and
  `read_repository_file` through the catalog, the real executor and an MCP
  client against a real git clone and the SQLite index state: indexed, stale
  and unindexed semantic search, literal grep with case sensitivity, empty
  results, pagination and path prefixes, whole/ranged/bounded reads, byte-exact
  JSON content and previews, response-limit paging, reads that follow origin
  past a stale shared clone, and the `FILE_NOT_FOUND`, `FILE_TOO_LARGE`,
  `BINARY_FILE`, `INVALID_PATH` and `REPOSITORY_FORBIDDEN` envelopes. Only the summary-ranking LLM is faked
  (`packages/api/test/mcpRepositoryRetrieval.test.ts`, wired into `test:mcp`).
- [x] Browser consent/revocation test, CSRF denial and mobile overflow check.
- [ ] A live end-to-end agent run through generation → publication →
  implementation → followup → review/fix → guarded merge. Local tests do not
  provision Docker agents, spend provider credits or merge real PRs.
- [ ] Live GitHub login, ChatGPT/Claude OAuth and host voice sessions.
- [x] Paired Connect gateway/core integration runs locally against an authorized routing checkout.
- [ ] Live tunnel unavailability/version mismatch/cancellation/streaming
  verification against the deployed gateway. The expected mapping is in
  `mcp-connect-contract.md`; the gateway is not part of this checkout.

Only secure setup boundaries remain browser/operator-only: GitHub/provider login,
agent secrets and environment variables, credential mount paths, custom agent
images/install sources, push subscriptions, and OAuth consent expansion. These
configure credentials, host execution or grant boundaries rather than ordinary
model/workflow preferences. Agent creation uses managed credential paths (Vibe
uses its supported fixed default path); the tool cannot choose a host path.
Creation does not authenticate or enable an agent. Repository addition outside
the current explicit grant returns `browser_required`, `changed: false`, and a
browser continuation; no repository or grant is silently added. Membership
administration retains its existing instance permission and last-admin guards.
Raw Docker streaming logs are not exposed; bounded persisted execution events
are available through `get_task_logs`. Deployment has no supported backend here.

Repository, direct-agent and synthetic-agent adapters include a revision of the
snapshot they read. The existing shared persistence lock checks that revision
before writing. A concurrent REST or MCP change produces a conflict; retry with
a fresh read and new operation key. No unrelated changes are overwritten. Indexing receipts track their actual indexing
queue job through completion and expose repository context freshness; they do not
pretend the indexing job is an implementation task.

Follow-up receipts retain `sourceTaskId` separately from the new durable
`jobId`/`continuation.taskId`. States distinguish `posted`, `queued`, `running`,
`completed`, `failed`, and `unknown`. A queue acknowledgement failure keeps the
posted comment/job handles and reports uncertainty, never success. Polling can
resolve an uncertain submission when its task appears. PR command receipts link
to tasks by their exact triggering comment in persisted job data, expose posted
review result IDs/URLs, and report the resulting current PR head. Ultrafix polls
the associated work epoch through loop completion; a newer loop cannot satisfy
an earlier receipt. A PR command receipt whose comment no worker has picked up
within ten minutes reports `unknown` with a `COMMAND_NOT_PICKED_UP` failure
instead of remaining accepted forever; a later poll that finds the task still
adopts it.

`get_pull_request_discussion` pages GitHub issue comments (maximum 20 per page),
returns 4096-character body chunks and parsed F# findings and S# suggestions
(`currentFindingIds` and `currentSuggestionIds` honor the worker’s seven-day age
limit, known head and consumption state; `selectableFindingIds` and
`selectableSuggestionIds` drop the head condition, as `/fix` does), and supports exact
comment/task lookup. A comment embedding GitHub user attachments lists them under
`attachments` (`index`, `attachmentId`, `type`, untrusted `alt`, `fetchable`);
`get_comment_attachment` returns the image itself. New reviews persist reviewed head and task identity in the
existing review marker; legacy reviews explicitly report an unknown head.
GitHub code review lives outside the issue comments, so `source=reviews` pages
submitted reviews (state, summary body, commit) and `source=review_comments`
pages inline review comments (path, line, review and reply ids), both
oldest-first by page number with the same body chunks; the conversation-only
selectors (newest-first, comment and task lookup) are refused for them.
`fix_review_findings` requires `reviewCommentId` and at least one identifier
across `findingIds` (merge blockers) and `suggestionIds` (non-blocking
follow-ups), which may be mixed freely; it rejects consumed, unknown, malformed
or mismatched identifiers by name. A review of an older head is re-anchored onto
the current head rather than rejected: records whose cited files were all
deleted since the review, with no surviving file gaining lines the code could
have moved into, are reported in `skipped` and left out, the rest are
posted and listed in `applied`, and `reviewedHead`/`resolvedHead`/`reanchored`
report the move. A moved head alone never refuses the call; the only refusals
are `NOT_A_REVIEW`, `FINDINGS_UNAVAILABLE` (per-identifier `reason` of
`not_in_review`, `consumed` or `expired`) and `FINDINGS_CODE_REMOVED` (nothing
selected can still be located). A caller-supplied `expectedHead` still fails
with `STALE_HEAD` on a mismatch. A suggestion is
in fix scope only because it was named, and naming one never relaxes a merge
blocker. Comment content remains untrusted data.

Uncertain external side effects remain `unknown` and require inspecting the
target. They are never reported as rolled back or blindly retried. In
particular, a partly published plan remains busy with persisted created issue
links. Cancelling a receipt cannot undo already published issues or comments.

- [x] Skills extension: `packages/api/test/mcpSkills.test.ts` declares the
  extension and `resources` (no `directoryRead`), lists and gets the `propr`
  entry against a manifest computed independently from
  `packages/cli/skill/propr` (SHA-256 and size per file), checks that the
  frontmatter equals SKILL.md's and that its `name` is the last segment of the
  skill path, reads every manifest URI back byte for byte (also through the
  SDK's verifying `SkillsClient`), answers -32602 for unknown skills and skill
  files, records each read in the access log, and keeps `resources/list` and
  `prompts/list` unchanged for both protocol eras. It also runs the build's copy
  step and requires the built server to load that copy. The app image smoke
  check (`scripts/smoke-check-app-mcp-skill.sh`) hashes the copy inside the
  image against the checkout and loads it through the built module.
- [x] Official conformance: `packages/api/test/mcpSkillsConformance.test.ts`
  runs every server scenario of the extension from the pinned
  `@modelcontextprotocol/conformance` dev dependency (enumeration, manifest,
  directory) against the endpoint on a loopback port, with nothing fetched at
  test time. The manifest scenario's two SHOULD checks on the SKILL.md
  resource's `name` and `description` report warnings, because SKILL.md is
  deliberately kept out of `resources/list`; the directory scenario skips,
  because `directoryRead` is not declared.
- Known limit: hosts load the skill only if they implement the Skills
  extension. It has been exercised against the official TypeScript SDK host
  helper and the conformance scenarios, not against a chat host. Other clients
  keep using `propr skill install`.

## Verification in CI

The public core repository's required `Build & Lint Check` → `Validate Changes`
job builds shared/core/CLI dependencies, installs Playwright Chromium, and runs
`test:mcp` and `test:mcp:browser`. These self-contained checks cover core OAuth,
policy/security, both SDK eras, workflow persistence, cancellation and command
identity, concurrency, and real TLS browser consent/revocation. Any failure
fails the existing required job; missing Chromium is a failure, not a skip.
They require no private checkout, extra token, or permission change.

Paired gateway coverage runs against the separately maintained Connect routing service and is not
part of core CI.

For local paired verification:

```sh
npm run test:prepare
npm run test:mcp
MCP_ROUTING_REPOSITORY=/path/to/routing-checkout npm run test:mcp:connect  # requires an authorized routing checkout
npx playwright install --with-deps chromium
npm run test:mcp:browser
npm run build
npm run typecheck -w @propr/api
```

The concurrency regression pauses an MCP adapter after loading its snapshot,
lets a second repository/agent mutation persist, then resumes the first and
verifies a conflict plus preservation of the second edit. Workflow regressions
keep the original task completed while the new task advances, exercise queue
uncertainty/failure, and persist posted reviews/F# findings before selecting and
observing a fix. No live agent credits, merges, deployments or permission changes
are part of these tests.

## Cancellation and security behavior

Cancellation receipts remain `accepted` while the goal only has
`desired_state='cancelled'`, the task only has an abort signal, or a planner abort
has reset the draft without background exit. Confirmed stop resolves the receipt
to `completed` with `result.cancellation='confirmed'` and
`result.targetOutcome='cancelled'`. If the target completed or failed first, the
receipt resolves with `cancellation='not_applied'` and that actual `targetOutcome`.
This describes resolution of the cancellation request, not successful execution
of the target. Terminal outcomes are persisted for idempotent replay.

Plan generation/refinement cancellation is bound to the start response's `runId`;
a conditional abort cannot cancel a replacement run. Background exit writes a
minimal durable `planner_stop` record in `mcp_records` (run/draft IDs and stop
time only), surviving draft edits and restart. An unavailable stop record never
means a confirmed stop. Legacy planner receipts without a run identity require
inspection rather than risking cancellation of a replacement. Existing goal/task
cancellation receipts still resolve from their persisted targets; older
`cancel_operation` receipts also reauthorize their source repository when their
own repository field is absent.

The `/authorize` limiter is constructed directly in the Express middleware list,
with shared quota/header/proxy-key options. The previous two factory returns hid
the middleware construction from CodeQL's routing model. Its
[ExpressRateLimit model](https://github.com/github/codeql/blob/main/javascript/ql/lib/semmle/javascript/security/dataflow/MissingRateLimiting.qll)
recognizes the package constructor and maps that node into routing order. No
query is disabled or dismissed; runtime rejection still precedes body parsing
and client lookup. The existing Secure-cookie TLS browser fixture is preserved.

## Operator surface limits

Every tool name, argument, resource URI and prompt named above exists in `tools.ts`,
`toolsActivity.ts`, `toolsPullRequests.ts`, `goalTaskDetail.ts`, `pullRequestInventory.ts`,
`accessLog.ts` and `server.ts`. `docs/mcp.md` carries the operator walkthrough.

What this surface deliberately does **not** claim:

- **Bounded scans, not exhaustive ones.** The digest reads at most 100
  configured repositories in the grant (every repository of the largest grant)
  in one query per section, resolves live narration for at most 10
  goals, and the recent-activity timeline merges at most 500 collected rows
  within a window of at most seven days. `repositoriesTruncated`, a section's
  `truncated`, and `scanTruncated` say a scan stopped early; they never mean the
  remainder is empty; `repositoriesNotScanned` counts the repositories left out.
  The inventory scans at most 20 granted repositories per call — continue with
  `repositoryOffset` set to `nextRepositoryOffset` while it is not null; its
  `repositoriesNotScanned` counts every repository outside that call's window,
  earlier windows included — and at most four GraphQL pages of 50 pull
  requests per repository and attaches the newest comment to at most 10 results.
- **A repository the credential lost access to is skipped, not failed.** The
  cross-repository fan-outs drop a repository that answers 403, exactly as
  `list_repositories` does. Naming that repository explicitly is denied with
  `REPOSITORY_FORBIDDEN`, and the denial is recorded.
- **Narration and change counts are evidence, not guarantees.** Agent narration
  is best-effort context: an unresolvable live session reports no entries rather
  than failing the read. `changesSummary` is `null` when no file-change data is
  persisted for that task; it never reports zero for unknown. Raw provider
  reasoning, tool inputs and tool results stay excluded.
- **Delivering a correction is not the agent acting on it.** `send_goal_input`
  accepts a correction into the durable goal-input queue; `kind` only
  distinguishes the request, because this backend persists exactly one operator
  input kind. Reusing an idempotency key with a different `kind` is an
  `IDEMPOTENCY_CONFLICT`, not a second correction. Confirm with `get_goal` or `list_goal_inputs`; `pendingInput` reports
  undelivered corrections so a second one is not sent blindly.
- **Cancellation acceptance is still not proof of stopping.** The existing
  cancellation receipts are unchanged: `accepted` means the request was
  recorded, and only a confirmed stop resolves it.
- **Clearing the ultrafix circuit breaker does not abort an in-flight cycle.**
  `stop_ultrafix` removes the `ultrafix` label so the loop starts no further
  cycle, requires review scope, and says so in its own message. A cycle already
  running may still finish, and inspecting the pull request is the only proof.
  `propr.ultrafixActive` is `null`, not `false`, when the label list GitHub
  returned was truncated: the breaker is undetermined, not absent.
- **Model routing uses labels the repository already defines.** A model with no
  managed label fails with `MODEL_LABEL_MISSING`; an incomplete label read fails
  with `MODEL_LABEL_LOOKUP_INCOMPLETE` rather than claiming absence. No label is
  created, and adding the new label precedes removing superseded ones so routing
  is never dropped.
- **Pull request titles, labels and comment prose remain untrusted data.**
  `comment_on_pull_request` posts ordinary prose only and rejects a message that
  starts a slash command with `USE_EXPLICIT_TOOL`, naming the dedicated command
  tool, so scope and optional head preconditions are checked by that tool. Append-only PR
  commands resolve an omitted head from their single PR read, return
  `resolvedHead`/`headSource`, and put that resolved SHA in their marker.
- **The access log deliberately stores no argument or payload content.** One row
  per tool call, resource read, prompt fetch and authentication failure records
  the surface, the name, the grant and client identity, the repository, scope,
  status, outcome, error code, duration, result size and durable operation
  handle. Tool arguments, message bodies, plan/goal text, comment prose,
  credentials and result payloads never reach the table. A write that fails is
  swallowed, so logging can never change a result, a status code or a response
  body — which also means the log is operational observability, not a
  tamper-proof audit store. Rows are pruned to a 30-day window and a 200,000-row
  ceiling by an opportunistic sweep.
- **The log is an operator surface only.** No MCP tool reads it. It is served by
  `GET /api/admin/mcp/logs` and `GET /api/admin/mcp/logs/stats`, both behind the
  existing `instance.manage_settings` instance permission, and summarized per
  connected app on `/mcp/apps` as a last-used time and a 24-hour request count.
  In the web UI it is the **MCP Log** page (`/mcp-logs`), under the sidebar's
  **Logs** group next to **LLM Log**; the entry and the page require the same
  `instance.manage_settings` permission. See `docs/docs/features/web-ui.md`.

## Observable surface verification

The regression at `packages/api/test/mcpObservableSurface.test.ts` covers the
receipt/error, work overview, plan recovery, docs, preview and
configuration-discovery surface using the production catalog, policy, schemas,
operation ledger, docs index and SQLite migrations. GitHub, queue/dispatch,
Redis compatibility and preview-media fetches are the external fixtures. It
also extracts every backticked `^[a-z_]+$` token in `docs/mcp.md` and requires it
to be an admin-visible catalog tool or a named non-tool token. It connects the
admin grant over the protocol and requires the Skills extension declaration,
the `propr` skill entry and the server-instructions pointer, and requires
`docs/mcp.md` to describe the extension, the clients it needs and
`propr skill install` as the path for clients without it.
