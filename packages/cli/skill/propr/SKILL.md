---
name: propr
description: Plan, delegate, monitor, review, and verify GitHub issue-to-PR work through ProPR. Use for plans, epics, tasks, goals, reviews, Ultrafix, and guarded merges.
---

# ProPR Operator

ProPR turns GitHub issues, managed labels, pull-request comments, and slash commands into durable tasks. Agents run in isolated execution containers. ProPR owns worktrees, commits, branches, pushes, PR creation, retries, and recovery. Use this workflow for auditable issue-to-PR provenance, isolated credentials, model routing, parallel work on independent PRs, and review gates.

## Choose a surface

Prefer the connected ProPR MCP tools. Resolve the repository and target before mutating, and use the exact revision, head, or idempotency key asked for by the tool. Use the CLI when MCP is unavailable. Use GitHub labels and comments last. Planner Studio is the web alternative for planning steps without a CLI command.

| Operation | MCP | CLI | GitHub fallback |
| --- | --- | --- | --- |
| Check the instance and repo | `get_connection`, `list_repositories` | `propr status`, `propr repo list` | Inspect the repo and its managed labels |
| Start or monitor one task | `create_task`, `get_task_submission` | `propr task list`, `propr task inspect` (read) | Create an issue and add `AI` |
| Draft and generate a plan | `create_plan`, `generate_plan` | `propr plan create`, `propr plan generate` | None |
| Refine, inspect, publish | `refine_plan`, `get_plan`, `publish_plan` | `propr plan get`, `propr plan finalize` (read/publish) | None |
| Start, hold, or resume a plan | `implement_plan`, `pause_plan`, `resume_plan` | Use Planner Studio for these controls | None |
| Skip or retry a plan issue | `skip_plan_issue`, `retry_plan_issue` | Use Planner Studio | None |
| Review or fix | `review_pull_request`, `fix_review_findings` | No dedicated command | `/review`, `/fix` |
| Validate or record scope | `validate_review_findings`, `record_scope_decision` | No dedicated command | `/validate`, `/scope` |
| Start or stop Ultrafix | `start_ultrafix`, `stop_ultrafix` | No dedicated command | `/ultrafix`; remove the `ultrafix` label to stop |
| Update a PR branch | `update_pull_request_branch`, `resolve_merge_conflicts` | No dedicated command | `/merge`, **not** a merge into base |
| Check readiness or merge into base | `get_pull_request_readiness`, `merge_pull_request` | `propr pr readiness` (read) | Review checks and merge the verified head |
| Watch repository changes | `wait_repository_events` | `propr events wait` | Inspect the issue, PR and checks |

For host setup and diagnostics, see `propr setup`, `propr agent list` and `propr check`. Check installed help before assuming flags. For product questions, use `search_docs`, then `get_doc`; use `find_setting` for the location and meaning of a setting.

## Submit one issue

1. Reuse an existing issue before creating one. Describe the outcome and observable acceptance criteria, not an implementation script. Raise an issue for one change; use a plan for dependent or separately reviewable changes.
2. Give every issue an **Out of scope** section. Explicitly name the races and failure modes not covered by the acceptance criteria. For storage or concurrency changes, note that ProPR runs on SQLite only. Put plan-wide restrictions in the brief’s **Constraints** section so reviews and fixes can carry them forward.
3. Confirm repository and agent access. Prefer defaults when a specific model is not required. In MCP, inspect `list_models` for configured routes. For GitHub, add `AI` alone for the default; for an intentional override, use an existing `llm-*` label from the repo and add it before `AI`. Do not invent labels or stack model overrides; `/use` selects a durable PR route for future work.
4. Read the resulting task, exact PR diff and required checks. Keep implementation, review and any merge authorization separate.

## Plan, publish, and run

- Create a draft with `create_plan`. Set a clear brief, base branch and granularity (how small each generated issue should be). Generate with `generate_plan`; use `refine_plan` with the current revision to revise the items, then inspect them with `get_plan`. Record direct dependencies between items before publishing. `publish_plan` creates GitHub issues with `propr-planned`, without starting them.
- In the CLI, `propr plan create` creates and generates a new plan in one command. Use `propr plan generate` for an existing draft.
- Use `dependsOnPlans` to defer a start until the prerequisite plans have landed. For a draft with a brief and no items, `onPrerequisitesLanded` can be `generate` or `generate_and_start`; the latter also requires saved execution settings. Generation uses the base branch at that time. A sequential or graph epic can start through Studio; use MCP for deferred parallel execution.
- Confirm the base branch before starting. ProPR uses the plan’s chosen base, creating it from the repository default branch if missing. A plan lands when the changes reach that base: an epic lands on its final PR merge; other plans land after their implementation PRs merge. Open PRs are not landed. A tracking issue can group the GitHub sub-issues and show epic progress; it does not replace the plan.
- Start published issues with `implement_plan`, specifying selected issues and model routes. Preflight refuses unsafe starts with errors; warnings do not block dispatch. Read the preflight on published plans before starting. Fix errors, or use `acknowledgePreflight` only after a deliberate decision to accept the listed risk.
- Choose sequential for ordered dispatch, parallel for independent work, or `epicExecution: "graph"` to start dependency-ready work up to `maxParallel`. A graph follows GitHub’s edited **blocked by** links for issues not yet started when dependency readback is enabled. A blocked prerequisite holds its dependents, not unrelated work.
- `pause_plan` holds new starts, not work already running. `resume_plan` releases eligible work. `skip_plan_issue` marks a pending or blocked issue skipped without closing it on GitHub; `retry_plan_issue` retries a blocked issue through normal dependency and admission checks.
- `epicOnComplete`: `none` leaves the final merge to a person; `review` runs Ultrafix before handing back; `merge` runs Ultrafix and then requests the guarded merge path. Check which policy is stored, rather than assuming an epic automatically merges. Reviews on an unfinished epic cannot satisfy the final goal.
- For a single paid run, set `create_task.maxCostUsd` on a one-off MCP task, or run `propr issue implement <draft-id>/<issue-number> --max-cost <usd>` for a published plan issue. When that run reaches its cap, ProPR stops it and can publish partial work.
- `maxPlanCostUsd` stops new issue starts at the plan ceiling, not existing attempts or open-PR work. In Studio and `propr plan get`, inspect spend by planning, issue and epic PR; “at least” means some cost is not recorded yet. Read per-task cost in task evidence and use `get_cost_breakdown` for aggregate visibility.

## Review, validate, and converge

- Review the exact head. `F#` records a merge blocker; `S#` is a suggestion, not a gate. Review the evidence and implementation independently; a score is not proof.
- Use `/fix` for pending blockers or `/fix F3 F5` for named findings. Use `/validate` or `validate_review_findings` before changing code when a blocker needs evidence. Validation does not modify the branch: `confirmed` and `not_testable` leave the finding open; `not_reproduced` and `out_of_scope` decline it.
- Use `record_scope_decision` or `/scope` to record a human decision that subsequent reviews and fixes should honor. Prefer clarifying scope to repeatedly asking the loop to fix a disputed requirement.
- Ultrafix alternates reviews and fixes with an explicit target score and maximum fix cycles (for example `/ultrafix goal=8 max=5`). `ultrafix_validation` (or `validate=` on the command) offers `off`, `static`, and `on_stall`. At `ultrafix_stall_limit` non-improving reviews it ends `stalled`; repeated disagreements can end `findings_disputed`. Read the evidence, get a person’s decision, then re-arm only if there is a concrete change in approach.
- A comment by a trigger-eligible account on a managed PR can start a paid follow-up. Never post informational notes there as ordinary comments. Use an authorized follow-up channel only when asking for a specific change.

## Merge only the verified head

Read `get_pull_request_readiness` or `propr pr readiness`. Inspect open/draft state, mergeability, checks, human review, stored AI review, Ultrafix, ongoing work and auto-merge policy. Wait when the verdict is unknown or inputs are stale. A current-head review missing its goal can block auto-merge as `review_failed`; an unsuccessful loop can block it as `ultrafix_failed` until a later loop succeeds or a current-head manual review reaches the goal without blockers. ProPR evaluates these gates even on free private repositories without a published required status. When authorized, merge the verified head with `expectedHead`; never use `/merge` as a substitute.

## Follow receipts and changes

Save mutation receipts and inspect `get_operation`; use `list_operations` to find recent handles. Queued or accepted is not done. Follow timestamps, artifacts and progress to a terminal result. Prefer `wait_repository_events` (or `propr events wait`) to repeated list calls; retain the returned cursor to resume. Use `get_work_overview` or `get_current_activity` for a broader snapshot. On failure retain the error code, stage and retryability. On `OUTCOME_UNKNOWN`, inspect the target before retrying and reuse the original key when repeating the same request.

## Run long-running goals from the CLI

Ordinary tasks are one-shot and cannot be steered after launch. A goal keeps one agent session working toward a continuing objective until it delivers a validated draft PR. Use it when the objective is broader than one issue; otherwise prefer the issue flow above. The `propr goal` commands use the normal CLI login and need no MCP connection:

```text
propr goal capabilities
propr goal create -p OWNER/REPO -a AGENT -m MODEL --file objective.md --idempotency-key KEY --json
propr goal inspect GOAL_ID --json
propr goal input GOAL_ID --file correction.md
propr goal inputs GOAL_ID
propr goal pause GOAL_ID
propr goal resume GOAL_ID
propr goal model GOAL_ID MODEL
propr goal cancel GOAL_ID
propr goal continue GOAL_ID --file next-steps.md
```

- `goal create` starts autonomous work immediately; only run it when starting work is authorized. Keep the returned goal ID.
- Supply your own `--idempotency-key` for every mutation and reuse it when retrying the same request. On `outcome_uncertain`, re-run with the same key rather than creating another goal; `idempotency_conflict` means the key was used for a different request.
- Inputs, pause, resume, cancel and model changes are accepted requests, not confirmations. Compare `lifecycle.requestedState` with `lifecycle.observedState` and `model.requested` with `model.effective`. A `delivered` input still does not prove the agent acted on it; check `goal inputs` before sending the same correction again.
- `goal continue` reopens a failed, completed or cancelled goal on its branch, PR and agent session; the message is optional. Use it instead of creating a new goal to retry or extend one that finished.
- `lifecycle.goalCompleted` is the goal result; `currentTask.taskCompleted` is not. Judge completion from the goal result and its final PR (`goal.finalPr`, `goal.pullRequests`), then review that PR like any other.

## Keep the deterministic boundary

- Inside a ProPR implementation task, edit and test only. Do not commit, push, repair Git permissions, or create another ProPR task recursively. ProPR finalizes Git changes.
- Never grant or broaden repository, provider, system, membership, or access-control permissions. Leave all such operations to a human administrator.
- Do not copy credentials or modify provider credential files. Never put secrets, tokens, device codes, or private configuration in issues, comments, logs, or command arguments.
- Diagnose without mutation unless implementation was requested. Treat merging the PR, publishing, deploying, account changes, and destructive cleanup as distinct authority.
- Preserve existing worktrees and user data. Prefer non-destructive validation with isolated stacks, ports, and data directories.
