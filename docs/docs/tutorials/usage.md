---
sidebar_position: 2
sidebar_label: "Daily Use"
title: "Use ProPR daily: plan, implement, and review"
description: "Plan work, run labeled GitHub issues, refine pull requests, and monitor or recover tasks in your daily ProPR workflow."
---

# Daily Use

This page is for the person using ProPR after setup. Most work happens in the Web UI and GitHub pull request comments.

ProPR is modular: each section below is a stage you can use on its own. Plan without implementing, implement issues you wrote by hand, or review and fix pull requests ProPR never created. The end-to-end flow ties these together, but you only need the stages you want.

## Start With The Web UI

Use the Web UI to:

- Add repositories
- Choose base branches
- Configure agents and default models
- Check queue and task status
- Open task records, logs, commits, and pull requests
- Review repository summaries and context

Environment variables and CLI commands are mostly for install and development work.

![Dashboard showing current activity, attention items and completed work](/img/screenshots/0.9.0/dashboard.png)

## Run Work From An Issue

1. Create or choose a GitHub issue.
2. Make sure the issue is clear enough for implementation.
3. Add your configured processing label, such as `AI` or `propr`.
4. Optionally add a model label, such as `llm-claude-fable` or `llm-codex-gpt56-sol`.
5. Watch the task in the Web UI.
6. Review the pull request ProPR creates. The PR body links the issue with `Closes #N`, so merging it closes the issue.

The issue can come from anywhere. It does not have to be created by Planner Studio — a hand-written issue, or one produced by another planning tool, works the same way. Adding the processing label is what triggers ProPR to implement it. This makes "issue implementation only" a valid way to use ProPR: write the spec yourself, then label it.

With polling, webhook or routing relay intake, repository collaborators with write access who pass the configured author filters can revise the issue body or comment while implementation is queued or running. The first turn includes authorized updates already received. Updates that arrive during a turn are delivered in a new agent invocation on the same worktree at the next safe boundary; they do not interrupt or live-steer the provider's session. The task timeline shows whether a batch was applied. If the run has already opened a pull request, ProPR points further issue updates to that PR for follow-up. A pause in new agent intake does not discard authorized updates to existing runs. Notices directing authors to a pull request wait until intake resumes. A processing label added while new agent intake was paused is rechecked when intake resumes. That run's original scope is the issue body at the recheck, so edits made during the pause, including those by authors who could not otherwise update the issue, are part of it. Review the issue body before resuming intake.

Polling records the issue body at discovery (at dispatch for a request without a snapshot), then checks for new comments and body changes before the first turn and at each subsequent turn boundary. It can recover an unedited comment or a single verifiable edit since the last known body. It does not guess the editor from the issue author. If history is incomplete, revisions cannot be ordered, or the GitHub GraphQL request fails, check the task timeline and restate changes in a new comment. With PR comment polling enabled, the poller continues to check the source issue for up to seven days while the PR remains open. Post follow-ups on the PR directly for the fastest pickup.

The exact labels and model IDs come from your repository and AI Agent settings.

### How Labels Work

- **Trigger/processing labels** (configurable, e.g. `AI`, `propr`) start a run. "Trigger label" and "processing label" refer to the same label you add yourself.
- **State labels** are applied automatically as the run progresses: `<trigger>-processing`, `<trigger>-done`, and `<trigger>-failed-*` variants on failure (for example `AI-processing`, `AI-done`).
- **Model labels** (`llm-...`) select the agent and model, for example `llm-claude-fable52`, `llm-codex-astra`, `llm-antigravity-hydrogen`, `llm-opencode-big-pickle`, `llm-vibe-mistral`. Adding several model labels to one issue produces one run, branch, and PR per model, so you can compare results.
- **`disable-mcps`, `disable-skills`, `disable-extensions`** remove the instance [extension library](../features/agent-extensions.md#opt-out-labels) items that would otherwise apply automatically: no MCP servers, no skill bundles, or neither. Put them on the issue for issue tasks, or on the pull request for follow-ups. They only remove items and do not affect automation runs.
- **`base-<branch>`** targets a non-default base branch, for example `base-develop`.
- **`level-<level>`** overrides the configured reasoning level for that issue, for example `level-xhigh` or `level-max`. Valid levels are `low`, `medium`, `high`, `xhigh`, `max`, `ultra`, `ultracode`, and `auto`. Claude receives `auto` as adaptive effort; Codex omits the override for `auto` and uses its own default selection. Unlike model labels, adding a reasoning level does not fan out extra runs; if multiple reasoning labels are present, the highest-priority valid level applies to every run created for the issue. For PR follow-ups, a level label directly on the PR takes precedence over labels inherited from its linked issue.

Throughout these docs, "processing label" means the configured trigger label you add yourself (for example `AI` or `propr`). The `<trigger>-processing` state label is a separate label that ProPR applies automatically while a run is in progress.

## Run Work From A Plan

Use Planner Studio when the work needs a plan before it runs:

1. Create a draft.
2. Add the request and supporting context.
3. Preview context and cost.
4. Generate and review the plan.
5. Split large work into smaller issues.
6. Configure execution and run the issues.

See [Planner Studio](./planner-studio.md) for the guided workflow.

You can also use Planner Studio for **planning only**: review and finalize the plan into GitHub issues (steps 1–5), then stop there and implement the issues manually or with another tool. Finalized issues have no trigger label, so nothing runs until you choose to add one.

## Refine A Pull Request

This works on any eligible pull request, whether or not ProPR created it. To **review or fix only**, comment `/review` or `/fix` on a PR opened elsewhere — slash commands from an allowed author run directly, with no processing label required. To **take over an existing PR** so natural comments are picked up too, add a processing label such as `AI` or `propr` to the PR, then comment normally.

For normal follow-up, post a regular GitHub PR comment:

```text
Please update the empty state copy and add a regression test.
```

ProPR processes normal user comments directly. You do not need a slash command for direct human instructions. Line-level review comments carry their file and line context, and images attached to comments are available to the agent. Natural comments require the PR to carry a processing label or the comment to include a configured trigger keyword (for example `!propr`).

Use slash commands only for specific actions:

- `/review` posts a read-only AI evaluation with severity-ranked findings and a `Score: N/10` line. Run it with multiple models (`/review claude-fable codex-gpt55`), and any text on the lines below the command becomes focus instructions for the review.
- `/fix` applies unprocessed AI review comments generated by `/review`.
- `/merge` merges the base branch into the PR branch, attempts automatic conflict resolution, and reports back.
- `/switch <model-id>` changes the PR's model label going forward.
- `/use <model-id>` runs one follow-up task with that model without changing the PR's model.
- `/ultrafix` runs a review-fix loop. Parameters: `goal=<score>`, `max=<cycles>`, `pause=<seconds>`, `model=<model-id>`, for example `/ultrafix goal=9 max=5`. It waits for CI checks and PR inactivity between cycles. The `ultrafix` PR label is the circuit breaker — remove it to stop the loop.

See [PR Slash Commands](../features/pr-commands.md).

{/* VIDEO PLACEHOLDER: Record a 30-second clip: post `/review` on an open ProPR pull request, show the AI review comments appearing with severity findings and the `Score: N/10` line, then post `/fix` and show the follow-up commit landing on the PR. */}

## Monitor And Recover

When something looks wrong, open the task record first. Check:

- Current task state
- Selected agent and model
- Logs or streamed output
- Related commit and PR
- Failure message

Most recovery starts from the PR conversation: add a clearer follow-up comment, switch models, rerun a review/fix loop, or split the remaining work into a smaller task.

## Launch from the UI and follow up

Use [New Task](../features/launching-work.md) for a single instruction, a [goal](../features/goals.md)
for continuing work with corrections, or Planner Studio for a reviewed issue plan.
The dashboard shows current activity and [Inbox](../features/inbox.md) opens
the corresponding task, plan or goal. Notification preferences are personal;
repository settings can suppress future notifications without stopping work.

<span id="common-next-steps" />

## Next steps

- [PR Comment Commands](/docs/features/pr-commands)
- [Observability And Control](/docs/features/observability)
