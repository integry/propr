---
sidebar_label: "Repository workflow file"
title: "Configure repository workflow policy and hooks"
description: "Version repository instructions, setup hooks, validation commands, and auto-merge policy in .propr/workflow.yml."
---

Version repository policy in the optional `.propr/workflow.yml`. ProPR reads it for each issue implementation and PR follow-up (including fixes), without restarting workers. `propr init` and `propr init repo` scaffold a commented example without overwriting existing files.

To shape the titles and descriptions of the pull requests ProPR opens, use [`.propr/pr-template.md`](./pr-templates.md), which is read from the same base-branch commit.

```yaml
# yaml-language-server: $schema=https://docs.propr.dev/schemas/repository-workflow.schema.json
hooks:
  after_create: bash .propr/setup.sh
  before_run: npm run build --if-present
  after_run: ./scripts/collect-artifacts.sh
  before_remove: ./scripts/cleanup.sh
  timeout_ms: 600000
instructions: .propr/instructions.md
validation:
  - npm test
  - npm run lint
previews:
  types: [image]
  instructions: "Capture the settings page at 1280px"
limits:
  max_parallel_tasks: 3
  max_cost_usd: 5.00
auto_merge:
  enabled: true
  method: squash
  protected_paths:
    - ".github/workflows/**"
    - "packages/core/src/db/migrations/**"
    - "package.json"
  require_up_to_date: true
  update_before_ci: false
  max_branch_updates_per_hour: 3
network:
  mode: restricted
  allow:
    - "registry.npmjs.org"
    - "*.internal.example.com"
on_blocker: report
review:
  risk_paths:
    - "src/billing/**"
    - "infra/**"
```

All fields are optional. Use `{}` for an empty policy; a file that is empty or contains only comments (for example, the scaffold with every section commented out) is also treated as an empty policy. See the [JSON schema](/schemas/repository-workflow.schema.json) for editor validation. Unknown fields, duplicate YAML keys, aliases, unsupported tags, invalid types and missing instruction files fail the attempt before the implementation agent starts. The task's existing issue/PR error reporting surfaces these errors once; the job is not retried, because the same base commit would fail the same way. A malformed instance `worker_concurrency` setting is not a workflow error: ProPR falls back to `WORKER_CONCURRENCY` (default 5). Files must be UTF-8 and at most 128 KiB each. Validation accepts at most 100 commands.

## Base branch and revisions

For issues, policy comes from the selected base branch, or the repository default branch when no override is selected. If the selected base branch does not exist yet (for example, an epic branch that is created when its first child PR opens), policy comes from the default branch, which is also where the task's worktree starts. For follow-ups it comes from the PR's base branch, including when the implementation branch contains a different policy. The loader resolves the branch to a commit and reads both the workflow and instruction file from that same commit. An issue's worktree starts from that commit too, so hooks and validation run against the code they were read with. Changes take effect on the next run; an active run keeps its snapshot. An attempt that waited for repository capacity reads the policy again once it is admitted, so a long wait never runs an outdated policy. A repository without any commits has no workflow; ProPR initializes it as before. Transient GitHub errors while reading the policy are retried.

The task timeline shows the workflow path, base branch and base commit. Hover over it for the full commit and workflow blob revisions. History metadata also records the effective parallel task cap and hook timeout.

## Lifecycle hooks

Commands run with Bash, in the repository workspace **inside the agent container** and as its unprivileged agent user. They never execute on the worker or host. They receive `PROPR_WORKSPACE`, `PROPR_CACHE_DIR`, and `PROPR_AGENT_TYPE`, like the existing setup script. Hook stdin is closed and output goes to execution logs, preserving the agent's prompt input. In those logs, lines from hooks and validation commands are prefixed `ProPR command output:`, and the agent's own stderr is prefixed `ProPR agent stderr:`.

| Hook | When | Failure |
| --- | --- | --- |
| `after_create` | Container startup, before the agent runs | An explicit hook fails the attempt |
| `before_run` | After setup, immediately before invoking the agent | Fails the attempt |
| `after_run` | After the agent exits and validation finishes, including unsuccessful agent exits | Logged and ignored |
| `before_remove` | Before the execution container exits, including setup and `before_run` failures | Logged and ignored |

Each invocation (including provider retries with a new container) has its own lifecycle. `before_remove` refers to container teardown, not later worktree deletion. When the container receives a stop signal, the wrapper forwards it to the running agent and starts `after_run` and `before_remove` once the agent exits. A stop received while a hook or validation command runs ends that command (TERM, then KILL after five seconds) instead of waiting for it to finish, and cleanup hooks start after it. Hooks are still best effort during cancellation: ProPR also removes the container, and forced removal interrupts any cleanup command still running. Read-only analysis calls do not run workflow hooks.

`hooks.timeout_ms` applies separately to each hook and validation command. It defaults to 600,000 ms and cannot exceed that ceiling. Timeout sends TERM to the command process group, followed by KILL after a five-second grace period. The instance's overall agent execution timeout still applies to the entire container, including hooks.

When `after_create` is omitted, `.propr/setup.sh` remains implicit if present and keeps its existing nonfatal failure behavior (`PROPR_REPO_SETUP_STRICT=1` makes failures fatal). A multi-line hook is one `bash -c` script whose exit status is that of its last command, so start it with `set -euo pipefail` to make every step count. An explicit `after_create` replaces it. Repositories **without a workflow file keep the existing setup execution unchanged**, including its timeout behavior.

**External Dot workers** skip the implicit `.propr/setup.sh` bootstrap. The file’s presence alone does not block a task. If required dependencies are unavailable, Dot reports the limitation or fails the task if it cannot complete it. Explicit hooks and validation still require a compatible local agent.

### Fresh worktrees

Every attempt starts from a fresh worktree of the base commit in a new container. Anything that is not committed is absent: `.env` files, generated clients, build outputs and installed dependencies. Anything an earlier container created inside itself is gone too. Several runs of one repository can be active at once (see `limits.max_parallel_tasks`), so anything outside the container that is addressed by a fixed name, such as a test database on a shared server, a Docker volume or a host path, collides across runs. Use `after_create` to rebuild the worktree's ignored state and to name shared resources per run, and `before_remove` to remove them.

Hooks receive this environment:

| Variable | Value | Unique per run? |
| --- | --- | --- |
| `PROPR_WORKSPACE` | The repository checkout inside the container (`/home/node/workspace`); hooks start in it | No, same path in every container |
| `PROPR_CACHE_DIR` | A writable directory outside the repository, created for the container | Private to the container; discarded with it |
| `PROPR_AGENT_TYPE` | `claude`, `codex`, `antigravity`, `opencode` or `vibe` | No, parallel runs often share it |

None of these values identifies a run, so generate an ID in `after_create` and keep it in `PROPR_CACHE_DIR`, where `before_remove` in the same container can read it.

**What the cache directory is for.** `PROPR_CACHE_DIR` is for package-manager caches (`npm_config_cache`, `PIP_CACHE_DIR`), tool downloads and state handed from one hook to the next. It lives outside the worktree, so nothing in it is committed, but it does not survive the container: do not use it to share data between runs. Anything a hook writes inside the worktree must be git-ignored. ProPR commits the workspace after the run, so un-ignored env files or generated output would end up in the pull request.

**Create env files from an example.** Commit a `.env.example` with safe local defaults, git-ignore `.env`, and copy it in `.propr/setup.sh` (or in an explicit `after_create`):

```bash
#!/usr/bin/env bash
set -euo pipefail
cd "$PROPR_WORKSPACE"

# .env is git-ignored; never commit real secrets to the example.
if [ ! -f .env ]; then
  cp .env.example .env
fi
```

**Run code generation before the agent starts.** Generate clients, types and other ignored artifacts in `after_create`, so the agent sees a project that builds. The hook fails the attempt if generation fails, instead of leaving the agent to work against missing files:

```yaml
hooks:
  after_create: |
    set -euo pipefail
    [ -f .env ] || cp .env.example .env
    export npm_config_cache="$PROPR_CACHE_DIR/npm"
    npm ci
    npm run codegen --if-present
```

A multi-line hook is one `bash -c` script whose exit status is that of its last command, so start it with `set -euo pipefail` to make every step count. An explicit `after_create` replaces the implicit `.propr/setup.sh`; call it from the hook (`bash .propr/setup.sh`) if you still need both. Use `before_run` for steps that must run last, such as a build that depends on the generated code. Do not regenerate in `validation`: validation commands must not modify files.

**Name databases, ports and volumes per run.** Derive every shared name from one run ID and write it to the git-ignored `.env`, so the application, the tests and the agent all pick it up. Ports bound inside the container are private to it (containers have their own network namespace), but a free port avoids clashing with services the agent itself starts:

```bash
# In .propr/setup.sh, after creating .env
# One connection for creation, the application and cleanup. libpq tools
# (createdb, dropdb) read these variables; before_remove reloads them.
cat >"$PROPR_CACHE_DIR/pg.env" <<'PG'
export PGHOST=db.internal.example.com PGPORT=5432 PGUSER=app
PG
. "$PROPR_CACHE_DIR/pg.env"

run_id="${PROPR_AGENT_TYPE}_$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')"
echo "$run_id" >"$PROPR_CACHE_DIR/run-id"

db="app_test_$run_id"
createdb "$db"
port="$(node -e 'const s=require("net").createServer().listen(0,()=>{console.log(s.address().port);s.close()})')"

{
  echo "DATABASE_URL=postgres://$PGUSER@$PGHOST:$PGPORT/$db"
  echo "PORT=$port"
  echo "COMPOSE_PROJECT_NAME=propr_$run_id"   # prefixes Compose volumes and networks
  echo "SQLITE_PATH=$PROPR_CACHE_DIR/app.sqlite"
} >>.env
```

The `app` role needs permission to create databases on that server, and its password must reach the hooks and the application without a prompt, for example from a `PGPASSWORD` or `~/.pgpass` your agent image provides (libpq and most drivers read both). Never write the password into `.env.example`.

This recipe connects to PostgreSQL directly, so it needs ordinary outbound networking (`network.mode: open`, the default) and a database server the agent container can reach. A restricted run has no network interface and only an HTTP(S) proxy as its route out, so `createdb` cannot connect there and the failed `after_create` aborts the attempt; adding the database host to `network.allow` does not change that. For restricted runs, use a database server installed in the agent image and listening on loopback, or skip database setup.

Keep SQLite files and other local state in `PROPR_CACHE_DIR` or a git-ignored path in the worktree, never at a fixed path on a shared mount. In restricted [network mode](#network), `network.allow` admits only HTTP(S) traffic that goes through the proxy (package registries, HTTP APIs), not direct database or other raw TCP connections. An entry without a port allows only ports 80 and 443, so write `host:port` for a service on any other port, and remember that repository entries never reach private addresses (see [Restricted network mode](./execution-safety.md#restricted-network-mode)).

**Clean up in `before_remove`.** It runs before the container exits, including after setup or `before_run` failures, so it must tolerate a run that never got as far as creating its resources:

```yaml
hooks:
  after_create: bash .propr/setup.sh
  before_remove: |
    run_id="$(cat "$PROPR_CACHE_DIR/run-id" 2>/dev/null)" || exit 0
    . "$PROPR_CACHE_DIR/pg.env"   # same server and user as createdb
    dropdb --if-exists "app_test_$run_id"
    docker compose -p "propr_$run_id" down --volumes || true
```

Cleanup is best effort: a failing `before_remove` is logged and ignored, and forced container removal after a cancellation can interrupt it. Use a recognisable prefix (`app_test_`, `propr_`) so a periodic job can remove resources whose runs never cleaned up.

## Instructions and validation

`instructions` names a repository-relative text file; absolute paths and `..` traversal are rejected. Its contents are appended to implementation and follow-up prompts alongside the instance's existing instructions.

`validation` adds commands the agent must run and report before finishing. ProPR also executes them in order after the agent exits, with the hook timeout applied to each command, and appends the observed results to the completion summary: `Passed`, `Failed (exit N)`, `Timed out` (the command reached its time limit), `Killed (exit 137)` (killed before its limit, for example by the out-of-memory killer) or `Not run`. Validation shares the instance's overall execution timeout with the agent, so ProPR also bounds it as a whole. It stops starting commands early enough to leave time for `after_run`, `before_remove` and container teardown, and shortens a command's timeout to the remaining budget. That reserve is 30 seconds plus, for each configured `after_run` and `before_remove` hook, 60 seconds and a five-second grace period. If `hooks.timeout_ms` is set explicitly, each cleanup hook reserves its full timeout instead (still capped by the instance ceiling), so set it only when cleanup really needs that long. The remaining commands are reported as `Not run (execution time limit reached)`, and the completed agent run is kept rather than reported as an execution timeout. A failing validation command does not suppress later commands or erase implementation work. Command output is available in execution logs. Validation commands should be safe to repeat and **must not modify files**: they run in the task workspace after the agent and before ProPR commits, so changes they make (for example `lint --fix`, regenerated snapshots or build output that is not ignored) are committed with the agent's work. Use check-only variants such as `eslint .` or `prettier --check`.

Results are authoritative only when the container wrapper runs as root and drops repository commands and the agent to the unprivileged `node` user, as the supported agent images do. Otherwise each result is marked `(unverified: container wrapper was not running as root)`, because an agent sharing the wrapper's user could write its own results. If an agent's transport did not capture the container output, results read `Not observed`.

## Reporting blockers

By default (`on_blocker: continue`, or no `on_blocker` key) a run that cannot do what was asked still ends like any other run: a run without changes is reported as complete. Set `on_blocker: report` to let the agent stop and say what blocked it instead:

```yaml
on_blocker: report   # continue (default) | report
```

With `report`, issue implementation and PR follow-up (including `/fix` and Ultrafix fix steps) prompts tell the agent: if the task cannot be completed as specified, do not deliver a reduced or placeholder version; revert any partial changes and end the final message with a line that starts with the marker `PROPR_BLOCKED:`, followed by a short explanation of what blocked it and what is needed. For example:

```text
PROPR_BLOCKED: The payment API credentials are not available in this environment; a sandbox key is needed to run the integration tests.
```

ProPR looks for the marker only in the agent's final message, and only when it starts a top-level line: a marker inside a code block, a quote, a list item or the middle of a sentence (for example quoted tool output or file contents) is ignored. Only runs that end normally are checked; timeouts, spend-cap stops and failures keep their usual handling. The explanation is limited to 2,000 characters and secrets are redacted, as for other agent text.

When the agent reports a blocker:

- **Issues:** nothing is committed and no pull request is opened. The processing label is removed, the done label is not added and a linked plan issue keeps its status. ProPR comments on the issue that the run stopped on a blocker and quotes the explanation.
- **Epic execution queues:** a blocked issue is not finished, so the plan's queue does not advance past it under either advance policy, and a parallel execution does not complete. The queue's blocked reason (shown on the plan page and in MCP `get_plan`) says that the issue stopped on a blocker. Queue recovery does not restart or close the issue. Once you resolve the blocker and request processing again, a run that ends without a blocker clears the reason, and the queue continues as usual when the issue merges or completes without changes.
- **Follow-ups and `/fix`:** nothing is committed or pushed and selected review findings stay pending. The completion comment states the blocker instead of the no-change text.
- **Ultrafix:** a blocked fix step stops the loop with the reason `fix_step_blocked` instead of counting as a completed fix.
- If the agent left changes in the worktree anyway, they are not committed and the comment lists the files.

The task ends `completed` with the terminal reason `blocked`, shown in task history and in MCP `get_task` and `get_task_events`. A blocked run is not retried and is never handed to a replacement provider. ProPR also creates a warning in the Inbox for it (a `task` notification with `metadata.event` set to `task.blocked`).

With `continue` or without the key, prompts and outcomes are unchanged.

## Auto-merge policy

`auto_merge` decides whether ProPR may arm GitHub's native auto-merge on a PR whose issue carries the `auto-merge` label (set by Planner Studio, `--auto-merge` or the MCP `autoMerge` flag). The label states intent; the policy keeps a human in the loop for sensitive changes.

If completion requires access, data or validation that the agent may not have,
consider [`on_blocker: report`](#reporting-blockers) alongside auto-merge. It
instructs issue implementation and PR follow-up agents (including Ultrafix fix
steps) to stop rather than deliver a reduced result when they cannot fulfil the
task. A normally finished run that reports a blocker with the prescribed marker
publishes no changes; a blocked Ultrafix fix step stops the loop. The default
`on_blocker: continue` does not add that stop-on-report behavior. This is not a
separate auto-merge gate or proof that acceptance criteria were verified: the
agent must report the blocker, and required CI checks and human review remain
important when validation cannot be automated.

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | `false` never arms auto-merge, even when the label is present. |
| `method` | repository default | `merge`, `squash` or `rebase`. Without it ProPR uses squash, as before, unless the repository disallows squash merges. |
| `protected_paths` | none | Globs. If any changed file matches one, auto-merge is not armed. |
| `require_up_to_date` | `false` | ProPR's own merge waits until the PR head contains the latest base commit. A behind PR is updated from its base and merged only after CI passes on the updated head. See [Up-to-date branches](#up-to-date-branches). |
| `update_before_ci` | `false` | With `require_up_to_date`, bring the next eligible ordinary auto-merge PR up to date before waiting for CI on the old head. All final merge gates still apply to the updated head. |
| `max_branch_updates_per_hour` | `3` | With `require_up_to_date`, the most branch updates ProPR requests for one PR in any hour (1 to 30). |

`.propr` and everything below it (`.propr/**`) are always protected, whatever the configuration says, including a `.propr` file or symlink added by the PR, so an agent cannot change repository policy and merge it unattended.

Globs are anchored at the repository root. `*` and `?` match within one path segment (including dotfiles), `**` matches any number of directories, and `[...]` is a character class. A pattern that matches a directory protects everything below it, so `infra`, `infra/` and `infra/**` are equivalent. `package.json` matches only the root file; use `**/package.json` to match it at any depth. Matching is case-insensitive. For renames, both the old and the new path are checked.

Use positive globs only; brace expansion (`{...}`) and leading `!` pattern negation are not supported. List alternatives as separate entries, or use `[{]` and `[}]` for literal braces in a filename. Within a character class, `[!a]` and `[^a]` exclude a character; this is not pattern negation. Backslashes in patterns are treated as path separators, not escapes. Empty, root-only and dot-only patterns are invalid; use `"**"` to select every path. Invalid globs make the workflow invalid rather than silently relaxing protection.

ProPR reads the policy from the PR's **base branch** through the GitHub API, never from the PR's head branch, and lists the changed files from a fresh GitHub API fetch of the PR diff, not from the worktree the agent wrote to. A head branch that edits `.propr/workflow.yml` therefore cannot loosen its own policy.

The decision fails closed. Each time ProPR would arm auto-merge (after the PR is created, after Ultrafix reaches its goal, and when an Epic queue head opens its PR) it records exactly one task timeline event with one of these reason codes:

| Reason | Armed | When |
| --- | --- | --- |
| `armed` | yes | The policy allows auto-merge for this diff. |
| `skipped_protected_path` | no | A changed file matches a protected path. The event lists the matching paths. |
| `skipped_disabled` | no | `auto_merge.enabled` is `false`. |
| `skipped_empty_diff` | no | The PR has no changed files. |
| `skipped_policy_invalid` | no | The base branch workflow file cannot be read or is invalid (any invalid field, not just `auto_merge`, or an unknown merge method). |
| `skipped_diff_unavailable` | no | GitHub returned an error, an incomplete file list, or the head moved while it was listed. |

A missing `.propr/workflow.yml` is not an error: the defaults apply and only `.propr` and `.propr/**` are protected. When auto-merge is not armed, ProPR posts a one-line PR comment with the reason and leaves the `auto-merge` label in place, so a maintainer can review the PR and merge it or enable auto-merge manually. ProPR's own fallback merge for labelled PRs (when checks pass) applies the same policy.

**New commits.** When an armed PR receives a new head (or is retargeted to another base), ProPR evaluates the policy again. If it no longer allows auto-merge, for example because a follow-up commit touched a protected path, ProPR disables auto-merge on the PR, records a timeline event and comments. Only auto-merge that ProPR itself enabled is withdrawn; auto-merge a person or another GitHub App enabled is left alone.

**Incomplete epics.** An epic pull request is not eligible for auto-merge while its plan has issues that are neither merged nor skipped, even when it carries the `auto-merge` label; the eligibility reason is `epic_incomplete`. A review of such an epic is a [partial epic review](./planning.md#reviewing-an-epic-pull-request) of the progress so far, so it never counts as reaching the goal. Once every plan issue is merged or skipped, the label rule applies as usual. Completeness is read from the plan issues and the epic queue alone, never from review history. An epic PR whose plan cannot be found keeps the label rule; one whose plan exists but cannot be read right now is held as `epic_progress_unavailable` (transient) and evaluated again later, never merged on its label. An issue closed without merge counts as skipped when no epic queue runs it or the queue settled it; while an epic queue still holds it (blocked under the `merged` advance policy), skip it in the queue, or retry it, to unblock the epic.

**Failed Ultrafix loops and failing reviews.** Auto-merge never merges a PR whose Ultrafix loop failed (`ultrafix_failed`): Ultrafix asks for a manual review and merge, and a manual `/review` or `/fix` on the PR does not clear that. The block lifts when a later Ultrafix loop on the PR succeeds, or when a manual review of the PR's current head reaches the goal with no merge blocker. Independently, auto-merge never merges a PR whose newest ProPR review of its current head did not reach its goal (`review_failed`): a score below the goal, an open merge blocker or a partial review all count, as for the `ProPR review` status. A review of an older head does not count, and a PR that ProPR has not reviewed is unaffected. When the stored review of the head cannot be read, the merge waits for a later evaluation (`review_unavailable`) instead of assuming the review passed. Both rules use the review scores ProPR stored, so they hold whether or not the `ProPR review` status is published, and they apply to epic PRs and to ProPR's own fallback merge alike. Every merge and every refusal of ProPR's fallback merge of a PR that requests auto-merge is recorded as an `auto_merge_decision` event with its reason (`action` `merged` or `refused`), once per head. Temporary refusals count: an active Ultrafix loop (`ultrafix_active`), a review that could not be read (`review_unavailable`), a linked issue whose labels could not be read (`linked_issue_unavailable`), a draft PR (`draft`) and active or queued ProPR work (`propr_work_active`).

**Epic queues.** An Epic queue advances when the head's PR is merged, not when auto-merge is armed. If auto-merge is skipped for the head's PR, the queue stays active and shows *Waiting for human merge* with the reason; it resumes as soon as a person merges the PR.

### Up-to-date branches

GitHub only reports a PR as cleanly mergeable for its current head, and a PR that is merely behind its base waits until something else changes it. Where branch protection does not require up-to-date branches, two PRs that each pass alone can also merge and break the base together. `require_up_to_date: true` gives ProPR's own auto-merge merge-queue-like behaviour:

1. When a labelled PR passes every other gate (labels, Ultrafix state, CI, mergeability, active work, policy) ProPR compares its head with the latest commit of the base branch. A head that contains it merges as before.
2. A behind head is not merged. ProPR updates the branch through GitHub's update-branch API, passing the head SHA it evaluated so a concurrent push is never overwritten.
3. The updated head runs CI. The check-run webhooks and the auto-merge sweep evaluate it again, and it merges only once its own CI has passed (and the base has not moved again).

**Optional earlier updates:** set `update_before_ci: true` together with `require_up_to_date: true` in the base branch policy. When ordinary labelled auto-merge PRs are polled or evaluated by a check event, the next eligible behind PR can take the same update turn while its old-head checks are pending (or have not registered yet). The update-only path still requires a positively mergeable branch, an explicit `auto-merge` label, no native auto-merge request or active review/work, and a passing repository policy. Epic branches and active Ultrafix loops are excluded. Failed or unreadable CI is not a reason to update early. It waits for the updated head's own CI, rather than repeatedly updating it while checks run, and the final merge rechecks every gate. The repository-wide clean branch update setting is independent and can update multiple other PRs; this option does not change it.

ProPR's comparison and the merge that follows run one at a time per repository, so two PRs that are each current against the same base cannot both merge: the second one is compared again against the base the first merge produced, and is updated instead of merged. ProPR renews that ownership while the merge is in progress and checks it again just before merging. If it was lost (for example, the process stalled past its five-minute expiry), the PR is not merged and is compared again later.

A PR that is waiting (for another PR's turn or merge, for its own branch update, or for its update rate limit) is recorded for retry. The auto-merge sweep then re-evaluates it about once a minute, even if no further check event arrives and the PR is not part of a plan. It stays recorded until an evaluation settles it: the PR merges or closes, becomes a draft, loses the `auto-merge` label (or its Ultrafix loop fails), or the repository policy leaves it for a person. Checks that are still running or have failed keep it recorded, and so does any mergeability GitHub reports other than clean (not computed yet, conflicts, blocked): the final result of a re-run or of a new head may arrive while GitHub has not computed mergeability yet or other work on the PR is still running, and an approval produces no check event. An evaluation that could not decide, for example because CI or the PR could not be read, keeps it for the next sweep too. A PR that is not recorded again for a day is dropped.

GitHub's own auto-merge would merge a behind head without this comparison, so ProPR does not arm it under `require_up_to_date`. The `auto-merge` label keeps the merge intent, and ProPR merges the PR itself from check events and the auto-merge sweep. A GitHub auto-merge request ProPR armed earlier (for example before the option was enabled) is withdrawn with a comment the next time ProPR evaluates the PR; a request a person or another App armed is left alone.

Only one PR per repository is brought up to date at a time: the oldest eligible PR (lowest number) holds the repository's turn until its updated head merges, its CI fails, it is closed, or an hour passes without progress. Each PR gets at most `max_branch_updates_per_hour` updates per hour; a PR that reaches the limit gives up its turn so a busy base branch cannot cause an update loop, and is updated again once the hour has passed.

If GitHub cannot update the branch because of merge conflicts, ProPR queues [automatic merge-conflict resolution](./pr-followup.md#automatic-merge-conflict-resolution) when it is enabled for the repository; otherwise it comments on the PR explaining why auto-merge is waiting. Without the option, a behind PR is skipped exactly as before.

Each decision is recorded with the same auto-merge timeline event, at most once per head and base:

| Reason | When |
| --- | --- |
| `updated_branch` | The head was behind; ProPR requested a branch update. |
| `waiting_for_ci_updated_head` | CI has not passed yet on the updated head (or failed on it, which ends the PR's turn). |
| `waiting_branch_update_pending` | The requested update has not produced a new head yet. |
| `waiting_branch_update_serialized` | Another PR in the repository holds the turn, an older PR is eligible, or another PR's comparison and merge are in progress. |
| `waiting_branch_update_rate_limited` | The PR reached `max_branch_updates_per_hour`. |
| `waiting_branch_update_conflict` | The update failed because of conflicts; the event says whether automatic resolution was queued. |
| `waiting_branch_update_failed` | GitHub refused the update for another reason. |
| `waiting_base_comparison_unavailable` | GitHub could not compare the head with the base branch; nothing is merged. |

## Review digest risk paths

Every agent pull request description (issue runs) and every follow-up or `/fix` completion comment that publishes a commit includes a **Review digest** that ranks the changed files by risk, shows the validation evidence and gives the diff size. See [Pull request templates](./pr-templates.md#review-digest) for what it contains.

The digest marks these paths **high risk** by default: CI and workflow files (`.github/workflows/**`, `.gitlab-ci.yml`, `.circleci/**`, `Jenkinsfile` and similar), `.propr/**`, agent configuration (`CLAUDE.md`, `AGENTS.md`, `.claude/**`, `.codex/**`, `.github/copilot-instructions.md`, `.mcp.json` and similar), lockfiles, dependency manifests (`package.json`, `pyproject.toml`, `go.mod`, `Cargo.toml` and others), database migrations (`**/migrations/**`, `**/db/migrate/**` and similar) and auth- or payment-looking paths (`auth`, `login`, `password`, `billing`, `payment`, `stripe` and similar words). Docs and tests are **low risk**, and everything else is **normal**.

`review.risk_paths` lists more globs that mark changed paths as high risk:

```yaml
review:
  risk_paths:
    - "src/billing/**"
    - "infra/**"
```

| Field | Default | Meaning |
| --- | --- | --- |
| `risk_paths` | none | At most 200 globs. A changed file that matches one is high risk, even when it is a doc or a test. |

Globs use the same supported syntax and validation as `auto_merge.protected_paths` (see [Auto-merge policy](#auto-merge-policy)): they are anchored at the repository root, matched case-insensitively, and a pattern that matches a directory covers everything below it. `risk_paths` only changes how the digest ranks files; it does not affect auto-merge, which keeps using `protected_paths`. Like the rest of the policy, it is read from the base branch.

## Network

`network` sets the agent container's network mode for this repository's runs:

```yaml
network:
  mode: restricted      # open (default, current behaviour) | restricted
  allow:
    - "registry.npmjs.org"
    - "*.internal.example.com"
    - "git.example.com:8443"
```

- `mode: restricted` starts the agent container with no network interface. Its only route out is a per-run proxy on the worker that allows the agent's provider API, GitHub, npm and PyPI, the instance's `agent_network_allow` hosts and the hosts in `allow`. `mode: open` gives the container ordinary outbound access. Without `mode`, the instance default (`agent_network_mode`, default `open`) applies.
- `allow` lists extra hosts: exact hostnames, `*.domain` wildcards (subdomains only, not the apex), or IP literals, each optionally with `:port`. Without a port, only ports 80 and 443 are allowed. A bare `*` or one-label wildcard such as `*.com` fails validation. Repository entries reach public addresses only: a host that resolves to a loopback, private or link-local address, or such an IP literal, is refused unless the instance's own `agent_network_allow` lists that address.
- When the instance enforces restricted mode (`agent_network_mode_enforced`), `mode: open` is ignored and the timeline records that it was overridden; `allow` still applies unless the instance also sets `agent_network_ignore_repository_allow`, in which case it is ignored and the timeline says so. A repository can always choose `restricted`.

At the end of each restricted run the task timeline lists every denied host with its attempt count. See [Restricted network mode](./execution-safety.md#restricted-network-mode) for the mechanism, the per-agent compatibility (Antigravity falls back to `open`) and its limitations.

## Instance defaults and hard limits

Repository policy can refine instance configuration but cannot grant permissions:

- `limits.max_parallel_tasks` caps concurrent issue implementations and follow-ups **across all branches and workers for this repository**. It is clamped to the instance `worker_concurrency` setting (or `WORKER_CONCURRENCY`, default 5). Capacity is claimed only after an attempt passes its skip and cancellation checks, and it is released as soon as the agent container exits. Committing, PR creation and completion comments do not count against the cap. Attempts refused admission are delayed in the queue, freeing shared worker slots for other repositories. They check cancellation again on re-entry. Refused attempts are kept in a waiting list in Redis. When a slot is released, ProPR wakes the longest-waiting attempts first instead of leaving them to their backoff. The task timeline shows one **Waiting for Repository Capacity** entry per wait, updated with the number of refusals and the next retry time. While a follow-up waits, its PR is not locked, so a later comment job on the same PR can be admitted first. With per-agent ceilings (`PROPR_AGENT_RUN_ALIAS_LIMITS`), an attempt whose direct agent is at its ceiling is deferred the same way, before it asks for repository capacity, and shows a separate **Waiting for Agent Capacity** entry; see [Physical agent-run admission](../architecture/agent-run-admission.md#deferring-jobs-on-a-saturated-agent). Runs without a workflow participate in the count; when branches have different active caps, the smallest cap governs admission. Lowering a cap does not interrupt already-running work, but an attempt that waited is checked again against the cap in the base-branch policy it re-reads when admitted; if that cap is now full, the attempt gives up its slot and keeps waiting under the new policy. A run's capacity lease is renewed in Redis while its container runs. Every run counts toward capacity, including runs without a cap. So a lease that cannot be renewed (for example during a Redis outage) stops the container before another worker can take its slot.
- `limits.max_cost_usd` caps what **one run** may spend, in USD (estimated from token usage, like every cost figure in ProPR). It applies to issue implementations, PR follow-ups, `/fix`, ultrafix cycles and reviews; goals keep their own controls. A per-task `maxCostUsd` override (task submissions, MCP `create_task`, `propr issue implement --max-cost`) takes precedence over this value, and the instance `default_max_cost_usd` setting applies when the file sets none. `0` means no cap from this file. Values are clamped to 100000. Unlike other fields, a malformed or negative amount does not fail the attempt: it is logged as a warning and treated as no cap from this file, so a typo can never stop every run at $0 (the editor schema still flags it). When the run's estimated cost reaches the cap, ProPR stops its agent container and publishes the partial work as it does for a timed-out run; see [Spend caps](./execution-safety.md#spend-caps). Unlike `max_parallel_tasks`, the cap is not clamped to an instance setting.
- `previews.types` selects a subset of the types enabled in repository Settings. It cannot enable previews when Settings disable them. An empty subset disables capture for the run. Unlike repository Settings, this list also blocks types a request asks for explicitly; a preview of an excluded type is discarded with a **Preview not published** notice. Repository preview instructions are appended to Settings instructions; upload and storage limits remain unchanged.
- `network.mode` can choose `restricted`, or `open` unless the instance enforces restricted mode; `network.allow` only adds hosts to a restricted run. Credentials, other container networking (Docker networks, ports, DNS), mounts, provider choice and other instance settings cannot be declared in this file. Unsupported keys fail validation.

The generated container wrapper (all hooks and validation commands after shell quoting, including wrapper overhead) must fit within 120 KiB of UTF-8 text. This is checked when preparing the workflow, before agent execution. If it exceeds the limit, move long commands into repository scripts and invoke those scripts from the workflow. The 128 KiB source-file limit still applies independently.

This reference covers issue implementations and PR follow-ups. Planning, reviews, imports and long-running Goals retain their existing policies, except that reviews also honor `limits.max_cost_usd`. Effective configuration is recorded per task; the Settings UI and MCP do not yet provide a merged per-branch editor.

## Next steps

- [Isolated And Safe Execution](/docs/features/execution-safety)
- [Troubleshooting](/docs/operations/troubleshooting)
