---
sidebar_position: 13
sidebar_label: "PR Comment Commands"
title: "PR commands: review, fix, merge, and Ultrafix"
description: "Use GitHub PR comments to request AI reviews, apply fixes, switch models, resolve branch conflicts, and run Ultrafix loops."
---

# PR Comment Commands

Most PR refinement needs only a plain comment. If you want ProPR to make a normal change, write a regular GitHub PR comment with the instruction and any screenshots or context — ProPR picks it up and starts follow-up work. See [PR Follow-up](./pr-followup.md) for how that loop works.

Slash commands are for specific actions: AI review, applying AI review feedback, model routing, branch updates, and automated correction loops. This page is the full reference for every command.

Pull request comment polling checks prior receipts against the authenticated GitHub App, including custom self-hosted Apps. If GitHub cannot verify that identity, ProPR defers comment intake until the next successful poll; it does not guess the bot name or replay old requests. A new comment has its own request ID.

## Works On Any Pull Request

You can run `/review`, `/fix`, and the others on any eligible pull request — including ones opened by a teammate, another agent, or yourself outside ProPR — as long as you are an allowed author. A slash command from an allowed author is processed directly and does not require the PR to carry a processing label; the exception is `/merge`, which only runs on PRs that carry one.

To **take over an existing PR** for ongoing work (so that natural follow-up comments are picked up alongside commands), add a configured processing label such as `AI` or `propr` to the PR. See [Use ProPR On Any Pull Request](./pr-followup.md#use-propr-on-any-pull-request).

Polling uses the same PR command dispatcher, author rules, assignment gate and operation as webhooks, for both conversation and inline review comments. Commands older than the first polling cycle for each repository are not executed retroactively: post a fresh comment to run one. The start boundary survives daemon restarts. Polling sees the original author but not who edited a comment. It does not execute edited command text or observe deletions; post a fresh comment for a new command. Command names are lowercase. A typo such as `/Merge` gets an explanation instead of running a merge or starting a plain-text agent task on an eligible PR.

## Quick Reference

| Command | Use it when | Changes code? | Details |
|---|---|---|---|
| `/review` | You want AI review comments on the PR | No | [`/review`](#review) |
| `/fix` | You want to apply a `/review`'s findings, or named suggestions | Yes | [`/fix`](#fix) |
| `/validate` | You want review findings demonstrated before they are fixed | No — nothing is committed or pushed | [`/validate`](#validate) |
| `/merge` | You want the base branch merged into the PR branch | Maybe, if conflicts need resolution | [`/merge`](#merge) |
| `/switch <model-id>` | You want future PR work to use a different model | No, unless you include follow-up instructions | [`/switch`](#switch) |
| `/use <model-id>` | You want one immediate follow-up run with a temporary model | Yes | [`/use`](#use) |
| `/ultrafix` | You want an automated review-fix loop | Yes | [`/ultrafix`](#ultrafix) |
| `/preview [image|video] [instructions]` | You want a screenshot or recording of the current PR head | No | [`/preview`](#preview) |
| `/scope <decision>` | You want reviews and fixes to respect a scope decision | No — it starts no run | [`/scope`](#scope) |

Enabled [plugins](./plugins.md) can add their own commands, which work on pull requests, issues or both. See [Plugin Commands](#plugin-commands).

## Syntax Rules

- The slash command must be on the first line of the PR comment. A comment with leading blank lines or text before the command is treated as a normal follow-up comment.
- Arguments go on the same line as the command (for example `/review llm-claude-opus5` or `/ultrafix goal=8 max=10`).
- Lines below the command become extra instructions for the run.
- Both top-level PR comments and line-level review comments are processed; line-level comments carry their file, line, and diff context to the agent.

## Preview

Post `/preview` on an open pull request to have the PR's agent generate a visual preview of its current changes, using the repository's configured formats and capture instructions. To request just one format, use `/preview image Show the empty inbox` or `/preview video Walk through checkout`. Additional instructions can continue on the following lines.

Visual previews must be enabled for the repository. The requester needs write access, and the head branch must be in the same repository. The run publishes its preview in a PR comment and never commits or pushes. This command requests a preview, not a deployment or a code change; `/deploy` remains a separate plugin command.

## Model IDs

Commands that take a model accept the model IDs configured in AI Agents. The `llm-` prefix is optional in command arguments — `/switch claude-opus5` and `/switch llm-claude-opus5` are equivalent. `/switch` and `/use` ignore a model that is neither in the catalog nor configured on an enabled agent; `/review` skips models it cannot resolve and fails only when none of the requested models resolve. The built-in catalog is listed in [Agents and Models](./agents-and-models.md).

## Who Can Trigger Commands

ProPR filters PR comments by author before processing anything (commands and natural follow-ups alike):

- Bot accounts (usernames containing `[bot]` or with user type `Bot`) and ProPR's own bot account are ignored by default.
- The GitHub User Whitelist (Settings → Workflow & PR rules) is exclusive: when it has any entries, **only** listed users and bots can trigger processing, and the bot and blacklist checks are skipped for them. Matching ignores a `[bot]` suffix, so `name` also admits `name[bot]`. To exempt a bot, add it to the whitelist in Settings or with the MCP `update_trigger_access_configuration` tool's `addBots` operation — and add every human who should keep access, because adding one bot to an empty whitelist blocks everyone else. The setup environment can supply the initial allowlist.
- Users listed in `GITHUB_USER_BLACKLIST` are ignored when no whitelist is set.
- MCP administrators with `instance.manage_settings` can inspect all three lists with `get_trigger_access_configuration`. User and bot allowlist changes use `update_trigger_access_configuration`; the environment-only blocklist is reported but cannot be edited by the tool.
- Comments containing a configured follow-up ignore keyword are skipped.
- **Assignment gate** (off by default). With **Follow-ups Only From Assigned Users** on (Settings → Workflow & PR rules, MCP `update_execution_settings` `followup_requires_assignment`, or `propr setting update followup_requires_assignment true`), a comment that would start work on a pull request that has assignees is processed only when its author is one of them. This covers slash commands and natural follow-ups alike. It narrows the rules above and never admits a comment they rejected. An **unassigned pull request is unaffected**, and **ProPR's own system comments** (failed-CI follow-ups and the system `/ultrafix` comments) are never gated. The gate fails closed: if the assignees cannot be read from GitHub, the comment is not acted on until a redelivery or the next poll can read them. A refused author receives one explanatory comment per pull request. See [The assignment gate](./assignment.md#the-assignment-gate).

Slash commands from an allowed author are processed directly. Natural follow-up comments are additionally gated: the PR must carry one of the configured processing labels (for example `AI` or `propr`), or the comment must contain a trigger keyword from the configured follow-up keywords (for example `!propr`). The default keyword is `!propr`. When the saved keyword list is empty, every comment from an allowed author triggers a follow-up, labeled PR or not.

## When A Command Cannot Start

A command that ProPR accepted can still fail before any work begins, most often because the worker's worktree disk is below its admission reserve (see [Maintenance](../operations/maintenance.md)). The queue retries such a job three times within a minute; when the last attempt fails, ProPR posts a comment on the pull request that names the cause (for disk pressure: free space on the worker host, then post the command again). That comment carries the usual processed markers, so the original command is not picked up again on its own: once the cause is gone, post the command again.

## Review And Fix

Use `/review` and `/fix` when you want AI review feedback first, then an implementation pass that applies the review comments you kept.

The commands split the work by feedback source. User-authored comments are processed directly when posted as natural follow-up instructions (see [PR Follow-up](./pr-followup.md)). `/fix` deals exclusively with AI review comments generated by `/review`.

### `/review`

Post:

```text
/review
```

Or request specific models (one review comment per model):

```text
/review llm-claude-opus5 llm-codex-gpt55
```

Without arguments, `/review` uses the PR review model configured in Settings.

You can add focus instructions on the lines below the command; they are included in the review prompt as additional review instructions:

```text
/review
Focus on security and error handling.
```

Reviews are read-only — the agent is instructed to leave files untouched.

A review judges the PR against its *effective objective*: the original objective (the linked issue, or the PR description) as amended by follow-up requests ProPR accepted and completed on the PR — GitHub follow-up comments, `/fix` instructions (after the selectors on the command line, or on the lines below), prose written below a `/use` or `/switch` command, follow-ups sent from the Web UI or Desktop, and decisions recorded with [`/scope`](#scope). A request counts only while its comment still reads exactly as it did when ProPR accepted it: editing a comment after it was completed removes it from the effective objective, and requests completed before ProPR recorded that binding are not included. A completed request that explicitly changes an original requirement supersedes it, so the review does not ask to undo it; every original requirement the request leaves untouched is still enforced. Earlier reviews and their suggestions, bot summaries, `/fix` selections and comments ProPR did not act on are shown as context only and never become requirements.

The original objective includes every issue the PR links (its closing references, or the `Closes #n` lines of its description when those cannot be read), in link order: each issue's title, author and body, followed by its clarifying comments. In a review, each issue body is included in full up to 12,000 characters and each comment up to 1,000; anything longer is cut with a truncation notice. `/fix` and follow-up runs keep the 1,000-character cap for issue bodies too.

When a linked issue has an **Acceptance criteria** list, the review prompt lists each criterion, read from the issue's full body rather than the capped copy in the objective (see [Acceptance criteria](./pr-templates.md#acceptance-criteria)):

- **One linked issue.** Criteria keep the ids the implementation run reported against: `AC1`, `AC2`, ...
- **Several linked issues.** Every issue's criteria are listed, in link order, with each id prefixed by its issue number (`#4003-AC1`, `#4003-AC2`, `#4004-AC1`, ...). Each issue contributes at most 20 criteria and at most 60 are listed in total; when the total cap leaves criteria out, the prompt names the issues whose criteria are missing, so they are judged against the objective instead.

The reviewer verifies every listed criterion against the diff, and each unmet criterion is a merge blocker with category `requirement` whose title names its id, prefix included.

#### Out of scope sections and plan constraints

An issue can state what it leaves out. When a linked issue's body has a section headed **Out of scope** or **Non-goals** (any heading level, case-insensitive; a trailing colon, emphasis or a hyphen instead of a space does not matter), the review prompt repeats that section's text in a **Binding scope exclusions** section, right after the original objective and before the authorized follow-up requests. The full issue text stays in the objective as before. For example:

```markdown
## Out of scope

- Races between concurrent processes and crashes at one exact point. Do not add locks, leases or recovery paths for them.
```

When the linked issue belongs to a [plan](./planning.md#scope-exclusions-and-plan-constraints), the sections of the plan brief headed **Constraints**, **Out of scope** or **Non-goals** are added too, as plan-wide exclusions; the rest of the brief is not. An [epic pull request](#epic-pull-requests) gets the plan brief's sections and the exclusions of every plan issue in the epic, read from each issue's current body on GitHub (the plan item's text is used only when that read fails). ProPR reads the sections by heading from the issue body and the plan brief each time it builds a prompt; nothing is stored and no model summarises them. A section is cut after 4,000 characters.

Fixed rules for the reviewer go with the section, and a `pr_review_prompt` override does not replace them:

- A finding that falls under an exclusion is not a merge blocker. The reviewer reports it as an `S#` suggestion that names the exclusion it falls under, and it does not lower the score.
- An exclusion never covers a failure of an acceptance criterion, a security or authorization defect, data loss or corruption on the normal, single-process path, or a regression in behaviour that existed before the pull request. Such findings stay blockers.
- Everything the exclusions do not cover is judged as before: the objective is a scope anchor, not an exhaustive list of correctness invariants.
- A [`/scope`](#scope) decision or authorized follow-up request is newer than the issue and the plan, and overrides a conflicting exclusion. The prompt lists it after the exclusions.

This applies to every review of the pull request: `/review`, each [`/ultrafix`](#ultrafix) review cycle, and epic reviews. The same text reaches `/fix`, follow-up and Ultrafix fix runs as **Scope exclusions and plan constraints** to respect, so a fix does not build what the issue or plan excludes, and [`/validate`](#validate) may demote a finding as `out_of_scope`. A pull request whose linked issues and plan have no such section gets exactly the prompt it got before.

**Settings → AI models & reasoning → Review prompt** (`pr_review_prompt`) replaces the built-in review guidance. The field is prefilled with the built-in default; clear it to restore that default. Whatever the guidance says, the required output sections (Overall Evaluation, Findings, Score) are always appended.

#### Epic pull requests

When the pull request is an [epic PR](./planning.md#reviewing-an-epic-pull-request) and ProPR can find its plan, the review treats it as an integration of issues that were already reviewed, rather than one large change. This applies to `/review` and to every review cycle of [`/ultrafix`](#ultrafix) on the epic PR. The prompt then has five differences:

- **Plan and progress.** A section lists the plan name and every plan issue with its number, title, state (merged, in progress, pending or skipped), pull request, the issues it depends on, and its last review result (for example `7/10, goal 8, 2 blockers`). An issue closed without merge is skipped when no epic queue runs it or the queue settled it (as the `terminal` advance policy does); while the queue still holds it (blocked under the `merged` advance policy) it stays in progress until you skip or retry it in the queue.
- **Objective.** The effective objective is the plan: its name plus each **merged** issue's title and a summary of its body (the first 600 characters). It replaces the epic PR description and linked issues, and the linked issue's acceptance criteria are left out, since they may belong to an issue that is not merged yet. The change-size comparison of the diff against the objective's word count is left out.
- **Integration guidance.** Fixed guidance follows the review guidance and takes precedence over it on scope. Each merged issue's pull request was already reviewed against the epic branch, so the reviewer looks at the seams: interfaces one issue built and another consumes, duplicated helpers and inconsistent naming or API shape across issues, earlier work a later issue broke, bypassed or left dead, whether each merged issue's stated outcome still holds, and whole-epic concerns such as migration ordering, documentation, changelog and checks that fail only on the combined diff. A verified defect inside a single issue's change is still a blocker. The Overall Evaluation names the issues involved in each integration problem.
- **Seams and unreviewed commits.** After the plan, the prompt lists the **seam files**, changed by the pull requests of two or more merged issues, with the issues that touched each (for example `packages/api/x.ts — #3543, #3548`), and the **unreviewed commits**: commits on the epic branch that belong to no merged issue pull request, such as direct commits and conflict resolutions, with their SHA, subject and files. A merge commit, such as a base-branch update, is listed with only the epic diff's files it resolved: files whose merged contents differ from every parent, so neither side's reviewed change accounts for them. The merged branch's own changes are not attributed to it. When those files can't be read (for example, a comparison longer than GitHub lists), the merge is listed and says so. The lists stop at 100 seam files and 30 commits and say how many more there are. When the diff does not fit the review budget, seam files and files of unreviewed commits (including resolved merge files and those past the list limits) are kept ahead of other files of the same priority; when it fits, the diff is unchanged. ProPR reads these from GitHub (each merged issue pull request's files and commits, the epic pull request's commits, and every page of each unreviewed commit's files) and keeps each commit's file list, which never changes, for later review cycles. A rebase-merged issue pull request's rewritten commits are matched to its own commits by author, author date and message, one copy per commit, taking the copy nearest before the pull request's merge commit. Any other commit with the same author, date and message, such as a later cherry-pick, stays listed as unreviewed. If a read fails, or those rewritten commits can't all be matched, the review goes ahead without the lists.
- **Unresolved findings from issue reviews.** For each merged issue whose last review missed its goal or left blockers open, the prompt lists the issue and pull request, the score and goal, and the actionable findings (id, title, location, category) of that pull request's latest successful ProPR review comment. A failed review posted later does not hide them. The reviewer checks each one against the current epic code: a finding that still holds becomes an F# finding of the epic review that cites the originating issue, and a finding fixed later is noted as resolved in the Overall Evaluation. If the comment can't be read or parsed, the issue is carried with its score only. For example:

  ```text
  - Issue #3548, pull request #3561 (score 6/10, goal 8, 2 blockers):
    - F2: Cache key ignores the repository — location: src/cache.ts:41; category: correctness
    - F5: Missing test for the empty plan — location: test/plan.test.ts; category: tests
  - Issue #3550, pull request #3566 (score 7/10, goal 8, 1 blocker): findings unavailable (the latest review comment could not be read or parsed).
  Merged without a recorded review: #3552.
  ```

  If F2 still holds, the epic review reports it as its own finding, for example `F1: Cache key ignores the repository (from #3548's review)`.

**Partial epic reviews.** While some plan issues are still pending or in progress, the review is a partial epic review of the progress so far, not the epic's final review. The prompt adds an epic review scope section that lists the merged issues and the not-yet-implemented ones and states the rule: judge only the merged issues; work a not-yet-implemented issue will add (a missing consumer, a stub it will fill, an interface nothing uses yet) is never a finding, and a seam to such an issue is reported only as a suggestion, and only when the merged code already contradicts what the plan says that issue needs. The Overall Evaluation starts with `Partial epic review: N of M issues merged`. When an earlier review of the epic PR was recorded, the section also lists the issues merged since that review's head and asks the reviewer to concentrate on them and the seams they touch (each epic review records the issues merged when it ran, and the next review compares with that set). A complete epic's prompt has no partial wording.

Each review of an epic PR records its epic progress with its scores: the `review_scores` row and the `review_scored` event carry a partial flag and the merged and total issue counts (`epicPartial`, `epicMergedCount`, `epicTotalCount` in the event). A partial review's score is stored, but its goal verdict (`goal_reached`) is always false. The progress is recorded against the head whose diff was reviewed: after reading the plan, ProPR checks the epic PR's head again, and if an issue merged in between (the head moved) it reads the pull request, diff and progress again. If the head keeps moving after three attempts, the review fails rather than record a verdict for a mismatched snapshot.

The output sections, finding fields and the final `Score: N/10` line are unchanged. A `pr_review_prompt` override still replaces only the built-in review guidance; the epic guidance is added after it either way. If the plan cannot be found, the epic PR is reviewed like any other pull request. The exception is an `/ultrafix` loop that has already reviewed the PR against its plan. Each of its cycles whose plan resolves takes the objective, plan, progress and carried findings from that same read, so an issue merged mid-loop joins the objective with its summary. A cycle whose plan read fails reuses the last set it read and is still an epic review.

### Review Context Budget

**Settings → AI models & reasoning → Review context budget** sets how much of each reviewer's *safe input capacity* a review may use, from 10% to 100% in 10% steps (`pr_review_context_budget_percent`; default 100%). The safe capacity is the routed runtime's context window minus a reserve for the review response (32K tokens) and a runtime reserve (system prompt, tool schemas, compaction headroom), so 100% never uses the reserved space. Each reviewer of a multi-model `/review`, and each model named in a `/review` command, gets its own budget; a smaller reviewer never narrows a larger one.

| Runtime | Context window used | Source |
|---|---|---|
| Claude Code | 1M for models the runtime marks native-1M (Opus 4.7+, Opus 5.x, Sonnet 5.x, Haiku 5.5, Fable, Mythos); 200K otherwise, including Opus/Sonnet 4.6 without the `[1m]` suffix or with `CLAUDE_CODE_DISABLE_1M_CONTEXT` | Model catalog bundled with Claude Code 2.1.329 |
| Codex | 500K for GPT-6.2 Sol, GPT-6.1 Sol and GPT-6.1 Terra; 272K for every other listed model, including GPT-6.3 Astra, GPT-6.2 Astra and the rest of the GPT-6 family | `context_window` in the models catalog bundled with Codex CLI 0.177.3; larger windows are opt-in through `model_context_window`, which ProPR does not set |
| Other runtimes | ProPR model catalog window, with a runtime reserve of 10% of the window (minimum 16K) | Catalog only; the runtime limit is not verified |
| Unknown model | 200K (Codex: its historical 272K) | Conservative fallback |

Prompt size is estimated from token counts, not bytes. Text is tokenized with `o200k_base`; Codex routes use that count plus a 10% margin, Claude applies a calibrated 1.84× ratio, and other runtimes 1.85×. Non-ASCII characters always count at least two tokens each. The fully assembled request, including the runtime's analysis suffix, is measured before it is sent. If it still exceeds the ceiling the review is trimmed again, and if the mandatory instructions alone do not fit the review fails with an explicit error. An oversized prompt is never sent.

When a review does not fit, sections are trimmed in this order: related unchanged context, comment history, full changed-file contents, then whole diff files (lockfiles, generated and binary changes first), then an epic PR's seam and unreviewed-commit lists, then [declined findings](#declining-a-finding), then findings addressed since the previous review. The original objective, an epic PR's plan and progress, completed follow-up requests (newest kept longest), review request and instructions are only trimmed once everything else is gone, and a trimmed section is marked in the prompt.

**Precedence with older settings:**

- A missing percentage or the old `pr_review_max_context_tokens: 0` means automatic (100%).
- A positive `pr_review_max_context_tokens` is kept as a *legacy absolute cap*. Each review uses the lower of the cap and the percentage allowance, so neither a model change nor the percentage can raise it. Settings shows the cap with a **Remove legacy cap** action; the slider never clears it silently.
- `PR_REVIEW_DIFF_MAX_CHARS` is a memory/I/O guard for the fetched diff (default 4,000,000 characters, clamped to 100,000–16,000,000). It applies before any per-reviewer budget and is logged separately from context limits.

When GitHub omits a large text patch, ProPR tries to reconstruct it from the changed Git blob and the pull request's merge base, without checking out or running repository code. Recovery is limited to eight files, 4 MiB per blob, 32 requests and 32 MiB of responses per review, with a 20-second deadline. ProPR verifies blob identities and changed-line counts before applying the usual diff size and reviewer budgets.

A review whose diff is incomplete is marked partial (`partial="true"`), and the comment separates the reasons. **No patch content from GitHub** means GitHub did not return a patch and ProPR could not recover it, so a larger reviewer budget cannot help. The other reasons are **did not fit the review context budget** and **exceeded the diff size safety guard**. Worker logs record the routed model and runtime, capacity source, window, reserves, percentage, effective ceiling, estimated tokens, per-section token sizes and trim reasons. Prompt text is never logged.

The same setting is available as `propr setting update pr_review_context_budget_percent 60` and through the MCP `update_execution_settings` tool.

### Reviewer Repository Access

By default a review is a single prompt: the reviewer gets the supplied diff and context and no repository, which is fast, cheap and records exactly what the reviewer saw. **Settings → AI models & reasoning → Reviewer repository access** (`pr_review_repository_access`) can give the reviewer a read-only checkout of the pull request head instead:

| Value | Behaviour |
|---|---|
| `off` (default) | One prompt, no repository. Prompts and agent invocation are unchanged. |
| `partial` | A read-only checkout only when the review would otherwise be partial, that is when at least one changed file was omitted from this reviewer's supplied diff (by its context budget, the diff size guard, or a missing GitHub patch). Reviews of complete diffs run as with `off`. |
| `always` | A read-only checkout for every review. |

With access, the reviewer runs in a worktree at the reviewed head commit under the same restrictions as the context scout: the checkout is mounted read-only and only the runtime's repository file read, glob and text search tools are available; there is no shell, no network, no write access and no credentials. The prompt states that the full repository is available, that files omitted from the supplied diff can be read from disk, and that nothing may be modified; `executed:` provenance is allowed only for read-only inspections the reviewer actually ran. The worktree is removed after the review, including when the review fails or times out (when the context scout already prepared a checkout of the same head in the job, the reviewer reads that one, and the job removes it as before).

- **Partial status is unchanged.** A review with files omitted from the supplied diff is still marked partial (`partial="true"`), because ProPR cannot know which omitted files the reviewer read. The Review Details footer adds a **Repository access** line saying the reviewer had a read-only checkout.
- **Fallback.** A reviewer whose runtime cannot run with a read-only workspace, or whose checkout cannot be prepared, reviews from the supplied diff as with `off`, and the footer says repository access was not available for that reviewer.
- **Cost.** Reviews with access take longer and cost more: the reviewer makes tool calls, and each one adds input tokens. Pull request code is untrusted input; the checkout never grants more than the scout's sandbox.

The same setting is available as `propr setting update pr_review_repository_access partial` and through the MCP `update_execution_settings` tool.

### Review Output Format

Every `/review` comment follows a fixed structure:

```markdown
## Overall Evaluation
<summary of the change>

## Merge blockers
### F1: 🔴 <problem this PR introduced>
- **Category:** <correctness | requirement | security | tests | complexity | style>
- **Required behavior:** <what the code has to do>
- **Evidence:** <changed file and line that breaks it>
- **Minimum fix:** <smallest correction that resolves it>

## Suggestions
### S1: 🟢 <optional improvement>

<why it is worth doing>

## Score
Score: N/10
```

The four sections always appear in this order. **Merge blockers** holds the problems the PR introduced that have to be resolved before merging, each published as a numbered `F#` record carrying those four fields. **Category** says what kind of problem the blocker is, from a closed vocabulary: `correctness`, `requirement`, `security`, `tests`, `complexity` (unrequested complexity the issue did not call for) or `style`. A review comment written before categories existed has no **Category** line; its blockers are read as `correctness`; **Suggestions** holds the non-blocking follow-ups, each published as a numbered `S#` record with its explanation. A review that found nothing prints `No merge blockers.` or `No suggestions.` in place of the records.

Both identifier sequences are PR-wide and never reused, so `F20` or `S5` names one record for the life of the pull request — that is what makes them selectable by [`/fix F20 S3 S5`](#fix). The comment ends with a `Score: N/10` line, which [`/ultrafix`](#ultrafix) reads to decide whether its goal is reached. ProPR also stores every parsed score, with the reviewer, the implementing model, the reviewed head and (for Ultrafix) the cycle number, so the Analytics page can compare review quality per model; see [Review scores](../operations/metrics.md#review-scores).

### Review Markers

Each AI review comment carries a hidden HTML marker identifying it as machine-generated review output:

```html
<!-- propr:ai-review model="<model-id>" -->
```

Failed reviews carry the error variant (`error="true"`) and are never picked up by `/fix`.

Marker matching skips the author check: any comment carrying a valid `propr:ai-review` marker is treated as review feedback by the next `/fix`. Control who can run commands (and who can comment) through the trigger permissions above, and review pending AI review comments before running `/fix`.

### Edit Before Fixing

AI review comments are intentionally human-editable before `/fix` runs:

- Delete suggestions you do not want applied.
- Rewrite vague suggestions into clearer instructions.
- Leave only the comments you want implemented.

Edited comments keep their marker, so `/fix` applies your edited version. That gives you full control over what the next implementation pass applies.

### `/fix`

Post:

```text
/fix
```

To address every pending merge blocker **and** every optional suggestion across
all current review comments, post:

```text
/fix all
```

`all` is case-insensitive and must stand alone on the command line, apart from
trailing commas or whitespace. Use `;` for inline instructions, as in
`/fix all; keep the API stable`, or put instructions on following lines.
`/fix all the failing tests` keeps the bare `/fix` meaning: blockers only, with
`all the failing tests` passed as instructions. `/fix all F3` or `/fix all S3`
is rejected and nothing is applied: use `/fix all` alone, or name the records
explicitly. `/fix all` with context on following lines still selects every
pending finding and suggestion.
Like bare `/fix`, `/fix all` is not subject to the explicit identifier count cap.

Or name exactly what to address. A review publishes merge-blocking findings as
`F1`, `F2`, … and non-blocking follow-ups as `S1`, `S2`, …; list them in any
order, mixed freely:

```text
/fix F20 S3 S5
Keep the public helper signature unchanged.
```

Every valid review comment with records includes a fenced, copyable `/fix` line
listing exactly its published findings first and suggestions second, for example
`/fix F20 S3 S5`. Copy it into a new PR comment, delete any IDs you do not want,
and post it to use explicit selection. The line uses the permanent PR-wide IDs.

- Both sequences continue across every review on the pull request and are never
  reused: a second review that finds two suggestions after `S5` publishes them as
  `S6` and `S7`, exactly as findings continue from `F5` to `F6`. An `S#` you read
  once identifies that one suggestion for the life of the pull request, so
  `/fix S6` cannot select a different record later. The two sequences advance
  independently — a review with no merge blocker still continues the `S#` count.
- Identifiers are read from the command line only, and are case-insensitive
  (`/fix f20 s3` is `/fix F20 S3`).
- Identifiers end at the first word on that line that is not one (commas may
  separate identifiers, and a `;` ends the list explicitly). That word, the rest
  of the line, and every following line are passed to the agent as
  instructions. The identifiers themselves are not.
- An identifier no current review offers fails the whole command closed, even
  when other identifiers in the same request are available: nothing is applied,
  and ProPR names the identifiers it could not resolve on the pull request. This
  is the same rule the `fix_review_findings` MCP tool applies before it posts.
- A malformed or unsupported identifier such as `S0`, `F007`, `F1x` or the range
  `F1-F2` fails the whole command closed too: nothing is applied, and ProPR names
  the invalid identifiers so you can correct them. A partly misunderstood request
  is never acted on in part, and never silently widened to every pending blocker.
- Selecting a suggestion changes nothing about merge blockers: blockers stay
  required, suggestions are implemented only because you asked for them, and an
  unselected blocker is never treated as in scope.
- `/ultrafix` continues to select findings only; it never takes on a suggestion
  on its own.

With no identifiers, `/fix` keeps its original meaning — every pending merge
blocker, no suggestions — and any text you add becomes extra instructions:

```text
/fix
Only address the critical findings.
```

`/fix` applies a `/review`'s pending feedback: it collects the unprocessed AI review comments on the PR (identified by their `propr:ai-review` marker), narrows them to what you selected, applies them in one implementation pass, and then marks exactly those records processed. Unselected findings stay pending for a later `/fix`, and a suggestion is only ever included when you name it or request `/fix all`. Comments that reported an error (`error="true"`) are excluded. User-authored comments are ignored by `/fix`; ProPR processes those directly as natural follow-ups.

The MCP `fix_review_findings` tool accepts explicit IDs only; it
supplies `selectableFindingIds` and `selectableSuggestionIds` for callers to
select. Like `/fix`, it runs against the current head even when new commits
landed after the review: it reports the selected records that still apply and
skips, by name, any whose cited files were deleted since the review when no
surviving file gained lines the code could have moved into. Passing
`expectedHead` keeps the stricter behaviour and refuses a moved head.

#### Declining a finding

The agent may decline a selected finding instead of implementing it, but never
skip one silently. A decline needs one of these reasons, each with evidence:

| Reason | Evidence required |
| --- | --- |
| `not_reproduced` | What was run or traced, and what happened instead of the reported failure |
| `already_fixed` | The commit or code that already resolves it |
| `contradicts_decision` | The issue text, authorized follow-up request or `/scope` decision it conflicts with |
| `immaterial` | How likely the trigger is in this product, and the consequence if it happens |

Difficulty, size or disagreement with style are not reasons, and a finding that
is partly right is fixed for the part that is right. Missing access, required
data or evidence is not a reason to decline. For example, a skipped required
integration check does not establish that the finding is immaterial or that a
failure was not reproduced. The agent should name the unresolved finding and
what is needed to finish it, rather than claim it is addressed or emit a decline
marker. This is agent guidance: with the default `on_blocker: continue`, the
host can still consume selected finding IDs even if the agent describes them
as unresolved in prose. Configure [blocker reporting](./repository-workflow.md#reporting-blockers)
(`on_blocker: report`) and have the agent explicitly report the blocker with
the prescribed `PROPR_BLOCKED:` marker in its final message. Only a recognized
structured blocker report in that mode triggers the stop-on-blocker behavior
that leaves the selected findings pending; prose alone does not.

The agent reports each decline on its own line of its final message:
`PROPR_DECLINED: <id> | <reason> | <one-paragraph explanation>`. ProPR removes
these lines from the published summary. A line naming a record outside the
selection, or a reason outside the table, is ignored and logged, and the finding
counts as addressed. The completion comment then reads, for example,
`> Addressed findings F1, F2 · declined F3 · suggestion S4`, lists each declined
finding with its reason and explanation under **Declined Findings**, and carries
one hidden `<!-- propr:declined-finding … -->` marker per decline in its footer.
When every selected finding is declined and nothing is committed, the comment
keeps the "Analyzed the follow-up request" headline.

A declined finding is consumed like an addressed one: a later bare `/fix` or
`/fix all` does not select it again. Naming it explicitly (`/fix F3`) selects
it again, and that run must implement it or report a blocker; it may not
decline it a second time. In an [`/ultrafix`](#ultrafix) loop, the fix cycle
after a review that raised a declined finding again follows the same rule for
that finding.

The next review evaluates the decline. Every review — a `/review` and each
[`/ultrafix`](#ultrafix) review cycle — reads ProPR's own fix summary comments on
the pull request and, when they record declines, adds a **Declined findings**
section to the review prompt. It lists each declined finding with its id, the
title and required behavior from the review that raised it, the reason and the
agent's explanation (only the id, reason and explanation when that review
comment is gone). A decline counts only while both its hidden marker and its
item under **Declined Findings** are in the comment: delete the item to
withdraw the decline; an edited explanation is used as edited. The section
lists at most 30 declines, the most recent ones, each shortened, and says how
many were left out. It is trimmed by the [review context budget](#review-context-budget)
before the original objective.

Fixed rules for the reviewer go with the section, and a `pr_review_prompt`
override does not replace them:

- The reviewer first checks that the explanation supplies the evidence required
  by its reason. A supported decline is not a blocker by default. The reviewer
  does not report it again and does not lower the score for it.
- A supported decline may be raised again only with new evidence that answers
  its reason:
  a concrete reproduction for `not_reproduced`; why the named code does not
  resolve it for `already_fixed`; why the decision does not cover it for
  `contradicts_decision`; a reachable trigger and a consequence that matters
  for `immaterial`.
- Missing access, required data or evidence does not justify a decline. When an
  unsupported decline leaves a finding that still meets the actionable-finding
  criteria, the reviewer explains why the evidence is insufficient and raises
  the finding again against the current code and unmet requirement. No new
  reproduction is needed merely to show that required verification is missing.
- A finding raised again is a new `F#` record with an extra
  `reraises: <declined id>` field, published as `- **Reraises:** F3`.
- The Overall Evaluation lists each declined finding on one line as accepted
  or raised again.

These evidence rules are instructions to the agents, not an independent proof
that the evidence is sufficient. A pull request without declines gets exactly
the prompt it got before.

The next review also checks the findings a fix claimed to address. From ProPR's
own fix summary comments posted after the previous review, it collects the
finding ids each completed run lists on its `> Addressed findings …` line,
leaving out any finding the declined findings section lists (whichever run
declined it, before or after), and adds a
**Findings addressed since the previous review** section to the prompt of every
review, `/ultrafix` review cycles included. Each finding is listed with its
title and required behavior from the review that raised it and the commit of
the fix run. Partial, unfinished and blocked runs do not count. The section
lists at most 30 findings, newest first, and is trimmed by the
[review context budget](#review-context-budget) right after the declined
findings. Its fixed rules, which a `pr_review_prompt` override does not
replace, ask the reviewer to give one line per listed finding in the Overall
Evaluation: `fixed`, `not fixed`, or `could not check` with the reason, the
last only when the relevant code is not in the review's material. A finding
judged `not fixed` is raised again as a new `F#` blocker with
`reraises: <addressed id>`. In `/ultrafix` such a chain of unsuccessful fixes
is followed like a declined finding's chain, but it never counts toward the
must-implement or `findings_disputed` rules, which need a decline: the loop
keeps cycling within its cycle limit. The verdict lines are requested, not enforced: a
review that leaves some out is still posted and scored. Without a completed
fix run since the previous review, the prompt is unchanged.

Two separate time windows govern which comments `/fix` touches:

- **7-day comment-age filter**: `/fix` gathers only review comments newer than 7 days. Older review comments are left alone.
- **30-day processed-state retention**: once a review comment is applied, its processed state is kept for 30 days, so each suggestion is applied at most once and a later `/fix` skips it.

### `/validate`

```text
/validate
/validate F3 F5
```

A review finding is written from reading the code; nothing was run. `/validate`
starts a run whose only job is to check findings before any code changes: for
each selected merge blocker it tries to demonstrate the failure the finding
describes in a checkout of the pull request head, by running an existing test,
writing a throwaway test or script, or executing the described steps.

- `/validate` alone selects every open merge blocker of the current reviews
  (the findings a bare `/fix` would select). `/validate F3 F5` selects the named
  ones; lines below the command are passed to the run as instructions.
- Suggestions are not validated, and a finding that was already declined is
  not open. When nothing open is selected, ProPR replies that there is nothing
  to validate and starts no run. A named identifier no current review offers as
  an open merge blocker selects nothing, as with `/fix`.
- The run never commits or pushes. Whatever the agent writes stays in its
  workspace, which is discarded when the run ends; the pull request branch is
  unchanged.

The agent reports one verdict per finding on its own line of its final
message: `PROPR_VALIDATED: <id> | <verdict> | <what was run and what happened>`.

| Verdict | Meaning | Effect |
| --- | --- | --- |
| `confirmed` | The failure was demonstrated | The finding stays open. A later `/fix` that selects it receives the reproduction in its prompt. |
| `not_reproduced` | A genuine attempt did not show the failure | The finding is declined with reason `not_reproduced` and the evidence as its explanation (see [Declining a finding](#declining-a-finding)): a bare `/fix` leaves it out, and the next review sees it in its declined findings. |
| `not_testable` | The finding is about requirements, scope or code structure | The finding stays open, unchanged. |
| `out_of_scope` | The finding falls under a scope exclusion and none of the exceptions applies | The finding is declined with reason `out_of_scope`, the evidence naming the exclusion: a bare `/fix` leaves it out, and the next review is told it was demoted and may raise it again only as a suggestion. |

The run receives the same scope exclusions as the review (each linked issue's
**Out of scope** / **Non-goals** sections and the plan brief's constraints, see
[Out of scope sections and plan constraints](#out-of-scope-sections-and-plan-constraints))
and the `/scope` decisions recorded on the pull request, which are newer and
override a conflicting exclusion. When the issue or plan has exclusions, the
run also receives every authorized follow-up request completed on the pull
request, newest first, since each is newer than the issue and the plan: work a
follow-up puts back in scope is never `out_of_scope`, with or without a
`/scope` decision. Without such exclusions, the decisions come with every
authorized follow-up request completed after the oldest of them, since a newer
request supersedes a conflicting older decision. A finding can be both reproducible and out of
scope: `out_of_scope` wins. The exceptions are the same as in reviews: an
acceptance-criterion failure, a security or authorization defect, data loss or
corruption on the normal, single-process path, or a regression is never
`out_of_scope`. When the pull request has no exclusion and no `/scope`
decision, an `out_of_scope` line is ignored and the finding stays open.

ProPR posts a **Finding validation** comment listing each finding with its
verdict and evidence. A `not_reproduced` finding also appears under
**Declined Findings** with its hidden decline marker, so every rule for declined
findings applies: a reviewer may raise a supported `not_reproduced` decline
again only with new evidence (a concrete reproduction). An unsupported decline
must instead be evaluated under [the evidence rules above](#declining-a-finding),
including when required verification could not be performed. `/fix F3` selects
it again explicitly. An
`out_of_scope` finding is shown the same way; the next review's declined
findings section marks it as demoted, and its rules say it may be raised again
only as an `S#` suggestion that names the exclusion, unless a newer `/scope`
decision or follow-up request puts the work back in scope. A finding
without a valid verdict line, or every finding of a run that fails, stays open
and unchanged.

MCP clients post the same command with the `validate_review_findings` tool, which checks the named finding ids before posting, accepts an optional `expectedHead`, and returns a receipt whose `get_operation` reports each finding's verdict and evidence once the run ends.

### `/scope`

Use `/scope` to record a decision about the pull request's scope that reviews must accept, without starting a run:

```text
/scope The retry cap moves to a separate PR.
```

Typical uses:

- **Narrowing the pull request:** `/scope The retry cap moves to a separate PR.`
- **Settling an ambiguous criterion:** `/scope Criterion 3 means every issue in the epic's execution.`
- **Dismissing a finding:** `/scope F17 is not required: renames after a direct commit are out of scope.`

The decision is the text after `/scope` on the command line plus any lines below it. A plain comment that says the same thing without the command is treated as an ordinary follow-up request, as before.

`/scope` starts no agent run and queues nothing. ProPR replies with a short acknowledgement that quotes the decision. The reply binds the decision to the comment as it reads at that moment, the same binding a completed follow-up request gets (see [`/review`](#review)). From then on:

- Every review, manual or an [`/ultrafix`](#ultrafix) cycle, lists the decision under the authorized follow-up requests, marked as a scope decision, with the same precedence rules: newest first, and a decision that explicitly changes an original requirement supersedes it.
- A decision overrides a conflicting **Out of scope** or **Non-goals** section of the issue, or a constraint of its plan (see [Out of scope sections and plan constraints](#out-of-scope-sections-and-plan-constraints)): it is newer, and reviews list it after the exclusions.
- Every follow-up or `/fix` run receives the decision in its prompt as a constraint to respect, not as work to do. A newer conflicting request supersedes it there just as in reviews, whether that request is a later `/scope`, a later follow-up ProPR completed, or the run's own request, so the run also receives the completed follow-ups posted after the decision. They are context only: a `/fix` run still implements only the records it selected.

Editing a `/scope` comment after ProPR acknowledged it unbinds the decision: reviews stop seeing it, and ProPR replies once to say so. The edited comment is not recorded again; post a new `/scope` comment to record the changed decision. A `/scope` comment that was never recorded, such as one refused for having no text, is recorded when you edit it to add the decision.

`/scope` follows the same author rules as `/fix` (see [Who Can Trigger Commands](#who-can-trigger-commands)), and does not need a processing label. A `/scope` with no text is refused with a reply that explains the usage, and a refused author gets the same treatment as for any other command (for example the assignment gate's notice). A refused `/scope` records nothing.

The same acknowledgement is posted whether the command arrives by webhook or comment polling.

MCP clients record a decision with the `record_scope_decision` tool, which posts the same `/scope` command and returns a receipt that completes when ProPR's acknowledgement is posted (or fails with the refusal reason). `get_pull_request_discussion` marks `/scope` comments whose decision is in force with `scopeDecision: true`.

## Model Routing

Use model routing commands when the current PR should use a different configured agent or model.

### `/switch`

`/switch` changes the PR's model label for future work:

```text
/switch <model-id>
```

ProPR replaces the PR's `llm-*` label with the new model's label. Later comments, commands, and ultrafix cycles on this PR use the new model.

`/switch` takes exactly one model argument; extra arguments are ignored. The model must be a known catalog model or a model configured on an enabled agent — otherwise the command is ignored and the label stays unchanged.

If you include instructions on the lines below the command, ProPR switches the label and also queues one follow-up run with the new model using those instructions:

```text
/switch llm-claude-opus5
Re-check the concurrency handling after switching.
```

Without instructions, `/switch` only updates the label and makes no code changes.

### `/use`

`/use` runs one immediate follow-up task with a temporary model:

```text
/use <model-id>
Please investigate the flaky test failure and update the PR.
```

The PR's model label keeps its current value. Later work returns to the PR's configured model unless you use `/switch` or another `/use`. Like `/switch`, `/use` takes one model argument, and the agent sees only your instructions, without the command syntax.

### Choosing A Model

Check AI Agents in the Web UI for the model IDs available in your deployment; the built-in catalog is in [Agents and Models](./agents-and-models.md).

Use routing when:

- A model is better suited to the task
- The current model is stuck
- You want a one-off second opinion
- You need to work around provider capacity or rate limits

## Ultrafix And Branch Updates

Use these commands when the PR needs branch help or an automated correction loop.

### `/merge`

Post:

```text
/merge
```

`/merge` runs only on PRs that carry a configured processing label (for example `AI` or `propr`). ProPR merges the base branch into the PR branch inside an isolated worktree. Merging the PR itself into the base branch remains your call — a human clicks that merge button. An agent run accompanies the branch update:

- On a clean merge, the agent verifies the result before it is pushed.
- On conflicts, the agent resolves the conflict markers.

In both cases ProPR then scans the tree to confirm no conflict markers remain before pushing. If markers remain, the task fails and the broken merge stays unpushed.

On an explicitly Dot-labeled PR, a manual `/merge` uses that Dot account rather than the instance default. Dot can resolve bounded text conflicts on the original same-repository branch. If the selected account or PR changes while queued, request a new `/merge`. Use a local agent when a clean merge requires agent verification or a conflict is not supported by Dot. Automatic conflict resolution still uses the instance default.

ProPR posts a status comment on the PR when the merge starts and updates it with the result.

Use `/merge` before final review when the base branch has moved or the PR has conflicts.

MCP clients can post the same command with the `resolve_merge_conflicts` tool, which pins the PR head (`expectedHead`) and returns a receipt that follows the merge task. The `update_pull_request_branch` MCP tool only performs GitHub's clean branch update and is refused when the branch has conflicts.

### `/ultrafix`

Post:

```text
/ultrafix
```

Or configure the loop:

```text
/ultrafix goal=8 max=10 pause=120 model=llm-claude-opus5 validate=static
```

`/ultrafix` alternates review and fix cycles until the latest review score reaches the goal or the maximum cycle count is exhausted.

Put maintainer findings **below** the command to start with a fix instead of paying for a new review:

```text
/ultrafix goal=8 max=5
1. Keep the existing API compatible.
2. Add a regression test for older clients.
```

The first fix takes these items alongside unprocessed blockers (the same selection as a bare `/fix`), not suggestions. If another job is still running, the loop checks again after it settles. Without either instructions or pending blockers, the loop starts with a review. Static validation can still run before a fix; declining every review finding does not discard the instructions. Later fixes use the instructions as context, not a new independent assignment.

The start comment links to the original instructions and gives a short SHA-256 fingerprint. Fix summaries match items in source order to the agent’s reported status and reason. Missing or conflicting reports are marked explicitly, not assumed complete. MCP `run_ultrafix` and `start_ultrafix` both accept `instructions` and return `instructionsAttached` and `firstAction`; when intake needs to decide, `firstAction` is `pending` until `get_operation` sees the resolved step.

A fix cycle may [decline](#declining-a-finding) findings instead of implementing them. Declines are handled like this:

- A fix cycle that declines some or all of its findings is always followed by a review cycle, even when it declined everything and committed nothing. A decline is neither a stall nor progress for [automatic escalation](#automatic-escalation).
- The loop tracks a declined finding as declined, separately from addressed findings.
- If that review accepts the decline and has no blockers left, the loop ends exactly as after any clean review.
- If the review raises the declined finding again (a new F# record with `reraises`), the next fix cycle must implement it or report it as blocked: it is listed under **Must be implemented or reported as blocked**, and a `PROPR_DECLINED` line for it is ignored. The loop follows the finding through each `reraises` link, so it keeps its identity although every review gives it a new id.
- If that fix cycle still does not resolve it and the following review raises it a third time, the implementer and the reviewer disagree. The loop stops with the outcome `findings_disputed` instead of cycling. Its completion status is not `succeeded`, so the PR does not become eligible for auto-merge through Ultrafix. The stop comment names each disputed finding, gives the implementer's position (the decline reason and explanation) and the reviewer's position on one line each, and says a person must decide: fix it (for example with `/fix F7`), or record the decision with [`/scope`](#scope).

On an [epic PR](#epic-pull-requests) whose plan still has issues that are neither merged nor skipped, each review cycle is a partial epic review. A partial review that meets the goal ends the loop, but not as a success: the loop's outcome is `epic_incomplete`, its completion status is not `succeeded`, ProPR posts a stop comment saying how many plan issues are merged, and the PR does not become eligible for auto-merge through Ultrafix. The loop keeps the progress of its last epic review, so a loop that recovery or a re-arm finishes from a recorded score also ends with `epic_incomplete`. Run `/ultrafix` again once every plan issue is merged or skipped. On a complete epic, a review that meets the goal ends the loop with `goal_reached` as usual.

#### Parameters

| Parameter | Meaning | Constraints | Default |
|---|---|---|---|
| `goal` | Target review score (`Score: N/10`) | Integer 1–10 | 7 |
| `max` | Maximum fix cycles before giving up | Positive integer | 5 |
| `pause` | Seconds to wait between cycles | Non-negative integer | 60 |
| `model` | Model for the review cycles | Configured model ID (`llm-` prefix optional) | PR review model from Settings |
| `validate` | When findings are [validated before a fix](#validation-before-fixes) | `off`, `static` or `on_stall` | The plan's setting, else `ultrafix_validation` from Settings (`on_stall`) |

A bare number is treated as the goal: `/ultrafix 8` is the same as `/ultrafix goal=8`. Defaults can be changed in Settings. Unknown keys and invalid values are ignored with a warning, except an unknown `validate` value: the command is rejected with the list of valid values and no loop starts. Lines below the command become extra instructions for the cycles.

#### Validation Before Fixes

A loop can run a [`/validate`](#validate) run between a review and the fix it calls for, so findings that cannot be reproduced are declined instead of fixed. A validation costs about as much as a fix, so it is optional:

| Mode | When a validation runs before a fix |
| --- | --- |
| `off` | Never; the loop behaves as without validation. |
| `static` | Every cycle, for the selected findings whose evidence carries no `executed:` provenance label (the reviewer only traced or proposed them). When every selected finding was executed, no validation runs. |
| `on_stall` | Only once the loop's [stall count](#stall-stop) is 2 or more, for all selected findings. |

- Findings judged `not_reproduced` or `out_of_scope` are declined and are not sent to the fix. Every rule for declined findings applies: the next review sees them, a finding raised again must be implemented (it is never sent to validation again), and repeated disputes end the loop with `findings_disputed`.
- If the validation declines every selected finding, the loop skips the fix and goes straight to the next review. Otherwise the fix runs on the remaining findings.
- A loop that starts on reviews already pending when `/ultrafix` is posted applies the same rule to its first fix: under `static`, the first step is a validation when a pending finding has no `executed:` evidence, and the fix otherwise. A new loop has no stall count, so `on_stall` starts with the fix.
- If the validation run fails, the loop continues with the fix on all selected findings.
- A validation run is not a cycle: it does not change the cycle count and does not count toward `max`.
- Where it is set: the command key `validate=`, then the plan's execution setting (passed on as `validate=` in the automatic `/ultrafix` of the plan's pull requests), then the instance setting `ultrafix_validation` (Settings → Ultrafix & escalation → Ultrafix, default `on_stall`).
- The **Ultrafix loop started** comment names the mode unless it is `off`.
- A manual `/fix` never validates; post `/validate` when you want it.

#### Stall Stop

The loop keeps a history of its reviews: the cycle, the score and the number of merge blockers each review raised. It also counts the reviews in a row since the best score last improved. A review that beats the best score resets the count to zero; a partial review, or one that reported no score, leaves it unchanged. [Automatic escalation](#automatic-escalation) does not reset it.

When the count reaches the instance setting `ultrafix_stall_limit` (Settings → Ultrafix & escalation → Ultrafix, default `4`), the loop ends with the outcome `stalled` before starting another fix. For example, with the default limit a loop whose reviews score 4, 5, 6, 5, 6, 6, 6 stops after the seventh review. The stop comment shows a table of cycle, score and blocker count, states how many reviews the score has not improved for, and asks a person to look at whether the findings are converging or the approach needs to change: record a decision with [`/scope`](#scope), then run `/ultrafix` to resume. Its completion status is not `succeeded`, so the PR does not become eligible for auto-merge through Ultrafix.

Set `ultrafix_stall_limit` to `0` to turn the stall stop off; the loop then runs until its goal or its maximum cycles as before.

#### Automatic Escalation

Settings → Ultrafix & escalation → Ultrafix provides an instance-wide escalation policy, disabled by default. It does not add repository or PR overrides.

| Setting | Default | Meaning |
|---|---|---|
| `ultrafix_escalation_enabled` | `false` | Enable automatic escalation |
| `ultrafix_escalation_models` | `[]` | Ordered handoff models, as model IDs or `agent:model` pairs |
| `ultrafix_escalation_patience` | `3` | Stalled reviews before each escalation step |
| `ultrafix_escalation_max_reasoning_levels` | `2` | Maximum effort increases per model; `0` hands off directly |

The first model is the model already implementing the PR, including its normal reasoning configuration. Review model selection remains controlled by the existing review setting. Every complete, usable review compares its score with the best score seen during this run: `6 → 6` stalls; `6 → 7` resets patience. Lower scores also stall. Invalid and partial reviews do not drive escalation.

After patience expires, the implementation model climbs one of its own available effort tiers. After the configured number of increases, or when no higher tier exists, ProPR tries the next handoff model at that model's own configured base effort. Each step receives a fresh patience window, while the best score remains shared across the run. Antigravity uses the matching effort variant of its model ID (Pro has low/high; GPT-OSS has only medium). Models without an effort dial hand off directly.

Select escalation models from the ordered dropdowns in **Settings → Ultrafix & escalation**. Fresh Agent Tank session or weekly usage of 100% or higher skips a handoff candidate. Missing, stale, disabled, or failed usage monitoring permits escalation. Unavailable models are skipped too. If no later model is available, the loop continues with the current model and effort until its normal stopping conditions apply.

The policy is captured when the first automatic fix starts and persisted with the run, including its current model, effort, best score, and patience counter. Webhook and polling intake use the same continuation; deferred CI resumes retain this state. Disabling the master toggle also bypasses escalation in existing runs. The existing overall maximum cycle limit and goal/coverage rules still apply across all models. With escalation disabled, model and reasoning selection and stopping behavior remain unchanged.

#### Waiting Rules

Before each cycle, ProPR checks readiness:

- Before each review cycle, CI on the PR head must be passing (every check run and commit status, except checks the repository marks [non-blocking](./pr-followup.md#checks-that-never-block-automation)); if it is not, the continuation is deferred and resumes when check results arrive. Fix cycles do not wait for CI.
- Non-blocking checks never gate Ultrafix: a check run or legacy commit status whose name matches the repository's `nonBlockingChecks` patterns is ignored whether it failed, is still queued, or is running.
- The PR must be inactive — no other queued or running job and no pending batched comments — so the loop does not race other work on the PR.
- The configured `pause` delay is applied between cycles.

When blocking CI defers a review, ProPR posts one comment on the PR naming the checks that hold the next Ultrafix step back (failed or not finished). It is posted once per deferral — per head commit — not on every re-check. The waiting comment does not stay behind: when CI turns green and the next `/review` runs, that review takes over the comment, which becomes its "Starting AI Code Review" and then "AI Code Review Complete" comment, so no second comment is posted. If the comment was deleted or cannot be edited, the review posts its own comment as usual. MCP `start_ultrafix` / `run_ultrafix` receipts report the same deferral reason and blocking checks as the `waiting_for_ci` phase instead of a pickup failure.

The wait is bounded. If the review stays deferred for longer than the CI wait timeout — the `ultrafix_ci_wait_timeout_ms` instance setting (default 2 hours, settable through MCP `update_execution_settings`, `propr setting update ultrafix_ci_wait_timeout_ms <ms>`) — the loop stops with the usual "Ultrafix stopped before reaching its goal" comment and the reason "CI did not settle". That stop comment replaces the waiting comment in place rather than being posted beside it. Fix or re-run the blocking checks, then re-arm the loop with `/ultrafix`.

#### Recovery From CI Failures

A loop paused on red CI does not need to be restarted by hand once CI is fixed:

1. **Pause.** An automatic fix lands, CI on its commit fails, and the next review is deferred, as described in [Waiting Rules](#waiting-rules). The loop stays active and keeps its `ultrafix` label.
2. **Follow-up fix.** A [CI-failure follow-up](./pr-followup.md#automatic-follow-up-for-failed-ci), a `/fix`, or a developer push fixes the build. Each new piece of automatic work starts a new work epoch, which retires the old deferred step so a stale continuation cannot run against the new commit. The loop itself stays active and is not lost.
3. **Green checks wake the loop.** When the checks on the current PR head pass (a head with no checks at all counts as passing), ProPR re-evaluates the loop. Three triggers can do this: successful `check_suite` events (including suites GitHub delivers without a PR number, which are matched to open PRs by commit), `check_run` events when the GitHub App still sends them, and the polling cycle's reconciliation for PRs labelled `ultrafix`, which covers missed webhooks.
4. **Resume.** If the loop is still active and the PR is idle, ProPR moves the loop to a new work epoch of its own and schedules the next review after the configured `pause`. A later `/fix`, `/review`, or follow-up therefore supersedes that review just like any other automatic step. From there the loop continues as normal. The resumed review and later fixes keep the instructions you wrote beneath `/ultrafix`.

If a wake-up finds the PR idle but the checks on the new head still red or running, the loop moves to a new work epoch and its review is deferred again. The usual [CI wait](#waiting-rules) applies: one notice per head, and the loop stops with "CI did not settle" once the CI wait timeout passes.

If a wake-up cannot settle the loop, ProPR records a retry for the PR. This happens when Ultrafix work is still in flight, when the queue cannot be read, when scheduling the review fails, or when the wake-up loses its resume lock without another wake-up taking it over. A retry is also recorded when an Ultrafix step job fails after all its attempts, because no continuation runs for it. This holds even when the job fails before the wake-up that scheduled it hears back from the queue. A periodic sweep, run every minute, retries it without waiting for another webhook. The same sweep also re-checks deferred reviews. When the only work in flight is the loop's own current step, that step's continuation already owns the loop, so the sweep checks back after 15 minutes instead of every minute. Polling reconciliation honours the same delay. Starting `/ultrafix` again drops any retry left by the previous loop.

The sweep runs in both the API server and the daemon, so a daemon-only deployment with PR polling disabled still retries. The per-PR resume lock keeps the two from acting on the same loop at once. When both run against the same Redis, a shared lease lets only one of them sweep each minute. Each sweep reads a Redis index of the PRs that have a retry or a deferred review instead of scanning every key. A full key scan still runs when a process starts and every 30 sweeps after that, to find any record that was never indexed.

If scheduling a deferred step fails, for example because the queue is briefly unavailable, the step is kept and the sweep retries that same step. The same holds if the process stops right after taking the step and before scheduling it: the retry carries a copy of the step, and after a restart that step resumes as long as the loop and its work epoch are unchanged. A deferred final fix is therefore not lost and does not turn into a cycles-exhausted stop. If the loop has moved on in the meantime, for example because a `/fix` superseded the step, the usual recovery applies instead.

The usual protections still apply when the loop is woken:

- **Max cycles.** If the last permitted fix publishes a commit after all budgeted reviews have run, Ultrafix runs one final review outside the budget. It uses the loop’s reviewer and normal CI checks. This review can reach the goal, but never starts another fix or retries invalid output. A no-change fix does not earn an extra review. Recovery preserves a pending final verification, including after a worker restart. A loop stranded after a review with no remaining budget stops instead; an already deferred final fix resumes as usual.
- **Goal reached.** A loop whose review meets the goal finishes immediately, so it is never left waiting. As a safeguard, a waiting loop whose state already records a final score at or above the goal finishes as succeeded and no review is scheduled.
- **Label removed.** If the `ultrafix` label was removed while the loop waited for CI, its state is cleared and nothing is scheduled. If GitHub cannot be asked about the label, for example during an outage or rate limiting, the loop is kept and a retry is recorded instead.
- **Repeated step failures.** If Ultrafix step jobs keep failing after all their attempts, the loop is recovered at most twice. On the third failure in a row it finishes as failed and posts the usual "stopped before reaching its goal" comment, which names the repeated failures as the reason. A step that completes in between resets the count. Only steps that actually failed are counted.
- **No free disk space on the worker.** A step the worker refuses to start because the disk that holds its working copies is nearly full is not a failed step. Nothing ran and nothing was changed, so it does not count toward the repeated-failure limit. Ultrafix posts one "⏳ Ultrafix is waiting for free disk space on the worker" comment instead of a "could not start" comment per attempt. If GitHub rejects that comment, the next refusal tries to post it again, until it has been posted once. It then retries the same step after 2, 5, 10, 20 and 20 minutes. Neither the sweep nor a check event retries it sooner. Once the worker has room again, the step runs and the loop goes on as usual. The refused step was already allowed by the cycle budget, so a refused final fix right after the final review is retried too, rather than ending the loop as cycles exhausted. If other work takes over in the meantime, for example a manual follow-up that pushes a new commit, the refused step is dropped and the usual recovery reviews the new head instead. If every retry is refused (about an hour in total), the loop finishes as failed and posts the "stopped before reaching its goal" comment. That comment says the worker had no free disk space, and gives the last review score and the cycle the loop stopped at. The `ultrafix` label is removed. Free space on the worker host, then restart the loop with `/ultrafix`.
- **Work in flight.** Nothing is decided while an Ultrafix job is queued, running, or delayed, or while batched comments are pending. That work's own continuation owns the loop. The same goes for any other job on the PR, such as a manual `/fix` or a CI-failure follow-up that has not pushed yet. Reviewing before it pushes would review the wrong commit, so a retry is recorded and the loop resumes once that job is done.
- **Just-scheduled steps.** Once a step is scheduled, the loop belongs to that step while it waits out its pause, waits for agent or repository capacity, waits for the PR lock, or runs, even if a queue scan happens to miss the job while it moves between states. The sweep recovers the loop only after that step's job has finished, or when it cannot be found and 10 minutes have passed beyond its pause.
- **Healthy loops.** A loop still driven by its own current step is never taken over. One example is a loop that `/ultrafix` has just started but whose first job is not queued yet. A wake-up that finds such a loop, even after re-reading a changed state, leaves it alone.

Several triggers often fire for the same green commit at once: check runs, the check suite, and polling. Only one review is ever scheduled. Each wake-up first takes a short per-PR resume lock, so concurrent triggers back off instead of deciding twice. A trigger that backs off leaves a re-check request. The wake-up holding the lock runs once more after it finishes, so a check that turned green while it was still reading CI is not missed. Steps are also enqueued under a deterministic BullMQ job ID derived from the PR, the work epoch, and the step number, so a deferred step that is already pending is never inserted a second time. Each recovery reserves its own work epoch, so if a recovery misses an earlier recovery's review that is still in the queue, the earlier review is superseded and skipped when it runs.

#### Stopping The Loop

The loop is controlled by the visible `ultrafix` PR label, which acts as a circuit breaker. Remove the label to stop the loop after the current cycle finishes.

#### Completion

- **Goal reached**: the `ultrafix` label is removed. If the PR belongs to a planned issue labeled `auto-merge`, ProPR re-enables GitHub auto-merge on the PR.
- **Stopped before the goal** (max cycles exhausted, a review that cannot advance the loop, a review whose only remaining blockers are category `style`, a finding raised a third time after a decline (`findings_disputed`), a review score that stopped improving (`stalled`, see [Stall stop](#stall-stop)), repeated step failures, or CI that did not settle within the CI wait timeout): ProPR posts a warning comment with the requested goal, the last score and the reason, removes the `ultrafix` label, and manual review takes over. The stopped result is kept, so auto-merge (including a planned issue's `auto-merge` label) stays blocked even though the label is gone; merge the PR yourself, or start `/ultrafix` again to run a new loop.
- **Style-only findings**: when every merge blocker in the latest review has category `style`, Ultrafix schedules no further fix and stops with the "stopped before reaching its goal" comment, which says only stylistic findings remain. The goal is not counted as reached, because the review still has blockers. Review the remaining findings yourself, or run [`/fix`](#fix) for the ones worth applying. A review that mixes `style` blockers with any other category continues the loop as usual.

Reserve `/ultrafix` for stronger cleanup passes. For small edits and direct changes, a normal PR comment is usually better.

## Plugin Commands

An enabled [plugin](./plugins.md) can add slash commands, such as `/deploy`, that start the plugin's behaviour from a comment the same way `/review` or `/fix` start ProPR's. The plugin's page lists its commands under **What it added**. The commands of the plugins shipped with ProPR are:

| Command | Plugin | Where | What it does |
|---|---|---|---|
| `/example-notes` | Example pack (development builds only, with `PROPR_PLUGINS_DEVELOPMENT=1`) | Pull requests and issues | Writes release notes with the plugin's `example-notes` skill and its `example-remote` read server |
| `/example-status` | Example pack (development builds only) | Pull requests and issues | Calls the plugin's `reportCommand` handler, which logs who ran it and where; starts no task |

A plugin command is one of two kinds. A **prompt** command starts a task, as described below. A **handler** command calls the plugin's own code instead (see [Handler commands](#handler-commands)).

A prompt command:

- **Uses the same syntax** as the built-in commands: the command on the first line of the comment, for example `/deploy staging`. The rest of that line (`staging`) is the command's argument. Lines below the command line are not part of it.
- **Starts an ordinary one-shot task.** On a pull request it queues one follow-up run; on an issue it starts an implementation task, adding the configured processing label (for example `AI`) to the issue as the label itself would. The task appears in the ProPR UI and posts the usual starting and completion comments. A plugin command is never batched with other comments: its run carries only that command.
- **Runs the plugin's instruction, not your text.** The task's instruction is the prompt written in the plugin's manifest. Your argument is appended after it, delimited and marked as untrusted input: the agent treats it as data for the plugin's instruction, and it cannot change that instruction.
- **Gets the plugin's own skills and servers.** The skills and MCP servers the command names in its manifest are added to the run, on top of what applies automatically (see [Agent Extensions](./agent-extensions.md)). Only the manifest decides them; nothing in the argument can add, remove or swap one. Runs get read servers only, unless the command needs write access and is allowed it (see [Commands that need write access](#commands-that-need-write-access)).
- **Follows the same access rules** as the built-in commands on that repository: the author filters and ignore keywords in [Who Can Trigger Commands](#who-can-trigger-commands), and on pull requests the assignment gate. Like the other commands, it does not need a processing label on the pull request.
- **Only applies while the plugin is enabled and inside its repository limit.** In any other repository, or while the plugin is disabled or uninstalled, `/deploy` is an unknown command and the comment is treated exactly as it would be without plugins: not run on a pull request, and ignored on an issue. On a pull request where a follow-up would otherwise run, ProPR explains the unsupported command without starting an agent.

On an issue that already has a ProPR task starting, running or finished (for example the `AI-processing` or `AI-done` label), a plugin command replies with the reason instead of starting a second task.

### Commands that need write access

A prompt command marked `needsWrite` in its manifest may use the plugin's write servers, for example to create a deployment or post to another service. It runs only when both hold:

1. **An administrator allowed it.** On the plugin's page, under **Commands**, the switch **Allow this command to use write access** is on for that command. It is off when the plugin is installed; the Install step says which commands can use write access.
2. **You have write permission on the repository** (write, maintain or admin), as GitHub reports it for your account when you post the comment.

Otherwise ProPR replies with what is missing (for example "an administrator has not allowed it" or "only people with write permission on owner/repo can run it") and starts nothing. When it runs, the write authorization covers exactly that one run and only the plugin's write servers the command names, no other write server of the library. A retry of the run (for example after a crash) and every later follow-up on the pull request get read servers only; run the command again to authorize another run.

### Handler commands

A handler command starts no task. ProPR calls one of the plugin's handlers with the comment's repository, issue or pull request number, your login and the argument, and the handler does the work, for example commenting back on the pull request through ProPR or calling the plugin's service. Each call is recorded in the plugin's **Activity** on the Plugins page, with its outcome and log lines, and a failed call is attempted again after 1 minute, 5 minutes, 30 minutes and 2 hours. A handler command follows the same access rules and repository limit as a prompt command. Posting the same comment again (an edit, a redelivery) does not call the handler twice.

### Shared command names

Several plugins can offer the same command name when each marks it **shared**, for example `/deploy` offered by two deployment plugins. Each such plugin also offers a specific command (for example `/vercel-deploy` and `/netlify-deploy`), which always runs that plugin. For the plain name:

- When one enabled plugin offers it for the repository, `/deploy` runs that plugin.
- When several do, `/deploy` runs the plugin an administrator chose on the Plugins page (**Commands** → **Plugin that /deploy runs when several plugins offer it**).
- When several do and none was chosen, ProPR replies naming the specific commands, for example "/deploy is offered by more than one plugin here: use /vercel-deploy (Vercel) or /netlify-deploy (Netlify) instead", and starts nothing.

Plugin command names are lower-case and can never shadow a built-in command (`/review`, `/fix`, `/validate`, `/merge`, `/switch`, `/use`, `/ultrafix`, `/scope`, `/preview`). Apart from shared names, two enabled plugins never share a command name: enabling a plugin whose command another enabled plugin already has is refused, naming that plugin. Built-in commands always behave as described on this page.

## Completion Comments

When a command or follow-up task finishes, ProPR posts a completion comment on the PR with a summary of what was done, the commit hash when changes were committed, and an expandable "ProPR Slash Commands" reference block listing the available commands.

{/* SCREENSHOT PLACEHOLDER (P1 — public repo only; interim: the site's real-review-1.png + real-pr-propr-claude.png): Capture a PR conversation showing a `/review` comment, the resulting AI review with severity findings and a `Score: N/10` line, and a ProPR completion comment with the expanded slash commands block. */}

## Next steps

- [Observability And Control](/docs/features/observability)
- [Agents and Models](/docs/features/agents-and-models)

### Review coverage on completed epics

When every plan issue has merged or been skipped, an epic review prioritizes files with no verified sub-PR coverage. For an omitted path ProPR checks the actual epic Git history and passing, complete ProPR reviews at the exact merged sub-PR heads. Direct edits, foreign changes, manual conflict resolutions, missing review evidence, and unavailable history are not credited. A high score alone is not proof. The limitations in the review name the credited sub-PRs and any remaining omissions. Only a fully covered result can clear the existing review gate; other merge requirements remain unchanged.

This behavior is on by default. Change **Settings → AI models & reasoning → PR review context → Epic sub-PR review coverage**, set `epic_review_sub_pr_coverage` to `on` or `off` using the settings API or MCP `update_execution_settings`, or run `propr setting update epic_review_sub_pr_coverage off`. Disabling it restores the ordinary partial-review behavior.
