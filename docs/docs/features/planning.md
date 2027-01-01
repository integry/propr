---
sidebar_position: 3
sidebar_label: "Planning Before Execution"
title: "Plan GitHub issues before agent execution"
description: "Build a draft in Planner Studio, gather repository context, refine the plan, and approve issues before coding begins."
---

# Planning Before Execution

ProPR is designed to put structure in front of agent runs. Instead of sending a vague issue straight to a coding agent, use Planner Studio to create a draft, gather context, review the plan, refine it, and approve the work when it is ready.

## Why Planning Matters

Planning reduces the two most common failure modes in agent-driven development:

- The agent starts with too little context and solves the wrong problem.
- The agent attempts too much in one branch, making the result hard to review.

Planner Studio gives you a checkpoint before code changes happen. The plan makes the intended work explicit: what should change, what should stay out of scope, which repository and branch are targeted, and how the work should be split.

## The Three Stages

Planner Studio moves a draft through three stages, shown in the stepper at the top of the page:

1. **Define & Context** — enter the request, select the repository (and with it the configured base branch), choose the planning model, adjust the context level, and attach files. ProPR previews gathered context and an estimated issue count before generation.
2. **Review Plan** — inspect the generated issues, edit or delete individual items, restore deleted ones, undo and redo edits, and send the plan back through refinement chat with follow-up instructions.
3. **Execution** — after the plan is finalized into GitHub issues, track each issue's status (Pending, Processing, Review, Merged), pause or resume execution, and open the resulting pull requests.

A draft can be reset back to setup if the inputs were wrong, which makes planning useful for exploratory work as well as well-defined tickets.

A generated plan is saved only when every issue has a title, a body and an implementation section. If the planning model's JSON is malformed, the default coding agent repairs it in a scratch workspace, fixing syntax only, and a validator rejects any repair that drops, rewords or adds content. A response that holds only part of a plan, for example because the model stopped mid-plan, fails the generation with an error instead of being saved as a partial or empty plan; regenerate it, or choose a lower granularity for a shorter plan.

## Import an Existing Plan

Select **Import existing plan** when starting a draft in Planner Studio. Choose the repository, its configured base branch, and the planning model. Paste the plan, attach text files such as Markdown, plain text, CSV, JSON, or logs, or do both. The existing text attachment size limits apply.

The model converts the source in one pass without reading repository code. It keeps each recognizable item in source order, preserving titles and wording as closely as possible. It uses dependencies or ordering constraints stated in the source and keeps file paths as written. Acceptance criteria and file references are included where the author supplied them.

The draft opens in **Review**. From there you can refine it by chat, restore a previous version, publish the issues, or run the plan as an epic. If the source contains no recognizable work items, the draft shows an error and saves no plan items.

## Revision history and refinement

Open **Plan history** in the plan editor to inspect the plan saved before each generation, refinement, edit or rename. Each version is labeled with how it was created (**Generated**, **Refined**, **Manual edit**, **Restored** or **Renamed**; older versions show **Legacy**), and edits made within a few minutes of each other share one version. History keeps the latest 50 versions. Select a version to preview its tasks, then choose **Restore this version**. Restoring also saves the current plan in history. This persistent history is separate from the editor's immediate undo/redo controls and does not undo already-created GitHub issues or code changes.

Refinement returns the complete plan, including unchanged tasks, so review the full result before finalizing. Generation uses a structured file output and rejects incomplete issues rather than silently accepting a partial plan. Setup prompts auto-save; returning to setup lets you change context before regenerating.

![Plan history dialog showing a saved version, its two tasks and the Restore this version action](/img/screenshots/0.9.0/plan-history.png)

## Context Assembly

Planner Studio can include several kinds of context before generation:

- Repository selection from monitored repos
- Branch-aware planning based on the configured repository entry (see [Branch Configuration](./branch-config.md))
- A context level setting that controls how much repository context is gathered
- File attachments, selected manually or automatically
- Context statistics and an estimated issue count before generation

To explicitly include a tracked file, reference it in the prompt, for example `@src/components/Button.tsx` or `@app/users/[id]/page.tsx`. A complete repository-relative path wins; shorter directory suffixes or basenames resolve only when unambiguous. For paths containing spaces or unusual characters, quote the entire path, for example `@"docs/release notes.md"`. Either single or double quotes work; escape the chosen quote and literal backslashes with a backslash inside the quotes. Unresolved references are not silently replaced with a different file.

The goal is not to flood the model with every file. The goal is to make the proposed work easy to inspect before it runs, so reviewers can tell whether the agent saw enough relevant context. Repository summaries and indexing improve this step; see [Repository Knowledge](./repository-knowledge.md).

## How The Plan Is Written

The planning agent writes the plan to files instead of returning it in its reply: one file per issue, checked by a validator it runs itself and fixes until the plan is complete. ProPR validates the files again before saving the plan. A plan too long for one model message therefore arrives whole, and a plan with an incomplete issue fails with a clear error instead of being saved. For generated plans, set `PROPR_PLAN_GENERATION_MODE=response` to parse the plan from the reply instead (see the [configuration reference](../operations/configuration-reference.md)).

## Scope Exclusions And Plan Constraints

Two kinds of section limit what a review may count as a merge blocker:

- **In each issue.** The planner puts work an issue leaves out in an **Out of scope** section of the issue body (a **Non-goals** heading works too). Edit or add the section before publishing, or on GitHub afterwards.
- **In the plan brief.** The request you write when starting a plan (the brief) may have sections headed **Constraints**, **Out of scope** or **Non-goals**. They apply to every issue of the plan. The rest of the brief never reaches reviews.

```markdown
## Constraints

- SQLite only.

## Out of scope

- Races between concurrent processes and crashes at one exact point.
```

Headings match at any level and case-insensitively. ProPR reads the sections by heading each time it builds a prompt; nothing is stored and no model summarises them, so an edit applies to the next review. Every review of a plan issue's pull request and of the epic pull request (where the exclusions of every plan issue apply) lists them as binding exclusions: a finding inside an excluded area is reported as a suggestion that names the exclusion, not as a blocker, and does not lower the score. An exclusion never covers a failed acceptance criterion, a security or authorization defect, data loss or corruption on the normal, single-process path, or a regression in existing behaviour. Fix runs receive the same sections as constraints, and [`/validate`](./pr-commands.md#validate) can demote a finding as `out_of_scope`. A later [`/scope`](./pr-commands.md#scope) decision overrides a conflicting exclusion. See [Out of scope sections and plan constraints](./pr-commands.md#out-of-scope-sections-and-plan-constraints) for the review rules.

## Task Dependencies

Each plan task has a stable id, and may name its direct prerequisites, the tasks whose code it needs first (`dependsOn`). The planner adds a dependency only when one task cannot be built without another; most tasks have none, and plan order alone implies no dependency. A task lists only its direct prerequisites: in a chain A → B → C, C names B but not A. When the planner lists an indirect prerequisite anyway, ProPR drops it from generated and refined plans; plans you save yourself are kept as written. Each task card shows the steps it depends on. Ids and dependencies are kept through refinement, reordering, plan history and restore; deleting a task removes it from the tasks that depended on it, and restoring it puts it back. ProPR rejects a plan whose dependencies name a missing task, the task itself, or form a cycle.

When the plan is finalized, each created issue records the issues it depends on, and ProPR links it on GitHub as **blocked by** those issues, so people and other tools reading the repository see the order. The links are added after all issues exist and need the repository **Issues: write** permission, which the ProPR GitHub App already requests. Linking is best effort: without the permission, or where GitHub issue dependencies are unavailable, the issues are still published and the links that could not be created are recorded on the plan. Sub-issues are not created, because plans have no parent tracking issue.

By default an epic still runs in task order. Start it in graph mode (MCP `implement_plan` or the REST implement route with `epicExecution: "graph"`, optionally with `maxParallel`) to schedule it by these dependencies instead: an issue starts once every prerequisite it records is merged into the epic branch, at most `maxParallel` issues run at once, and ready issues start in publication order. A prerequisite outside the execution counts only once it is merged. Because each issue branches from the epic branch, it already contains its prerequisites' merged work; no stacked pull requests are created. An issue whose prerequisite is blocked or closed without merge waits on it while the other branches keep running.

### Dependencies Edited On GitHub

A graph epic follows the **blocked by** links as they are on GitHub, not only as the plan recorded them. With the instance setting `plan_dependency_links_readback` on (the default; **Settings → Workflow & PR rules → Processing → Read dependency links back from GitHub**), ProPR reads the links of the epic's issues that have not started yet at two moments: when the plan starts, and when the plan is resumed or an issue is retried. Issues that already started keep their dependencies.

- **A link to another issue of the plan** replaces that issue's stored prerequisites. Add a link and the issue waits for the new prerequisite to merge; remove one and it no longer waits for it. The plan's issues (`depends_on_issues`) and the running execution are updated together.
- **A link to an issue outside the plan** (another repository, or an issue that is not part of the plan) is an external blocker. The issue does not start while that issue is open. The recovery sweep rechecks the external blockers of issues that are otherwise ready (one lookup per blocking issue per pass) and starts the issue once all of them are closed. A link to an issue that is already closed does not block. When every issue that could start waits for an outside issue, the start still succeeds: it creates the epic branch and queues the issues without starting any, and the sweep starts each one once its outside issues close.

An issue held by an external blocker shows it as its blocked reason (`waitingOnExternal` with the blocking issues, and a `blockedReason` naming them) in MCP `get_plan`, the REST execution queue and issue list, and in the Planner issue list.

Safeguards:

- Only a plan whose links were all created at publish is read back. If any link failed then (recorded in the plan's `dependencyLinks`), or the plan records dependencies but no link sync, the stored dependencies stay authoritative; `get_plan` reports this in `dependencyLinksReadback` (`authoritative: "database"` with the reason).
- Links that form a cycle change nothing, and the start's preflight reports a `DEPENDENCY_CYCLE` error naming the issues in the cycle.
- If the links of any issue cannot be read (the API is unavailable, including on a free account with a private repository, or a rate limit), nothing changes for the whole plan in that pass, a warning is logged, and the plan runs on its stored dependencies.

Sequential and parallel epics and starts without an epic read no links. Turn the setting off to schedule graph epics only by the dependencies the plan recorded.

## Review Before Running

Plans stay in draft until you finalize them. Before running anything, you can:

- Edit scope before implementation starts
- Remove risky or low-value steps (and restore them if you change your mind)
- Split oversized steps into smaller issues
- Add acceptance criteria
- Send the plan back through refinement chat
- Undo or redo plan edits

Finalizing the plan creates GitHub issues from the plan items (`propr plan finalize` does the same from the CLI).

## Running From A Plan

After finalization, ProPR runs the planned work in a controlled way:

- Implement one planned issue at a time, or let the plan run sequentially
- Enable Epic mode with auto-merge so planned issues run one after another, each PR merging before the next issue starts
- Pause and resume execution from the Execution view, and bound what a run may spend with a [spend ceiling](#spend-ceiling)
- Track each run as a task record
- Link generated pull requests back to the source plan
- Continue work later from the same planning context

### The Plan's Base Branch

Each plan has a base branch: the branch its work targets. It is the branch chosen when the plan was set up (stored as `baseBranch` in the plan's configuration), or the repository default branch when the plan sets none. ProPR uses it everywhere the plan's work lands:

- **Epic plans.** The epic branch is created from the base branch, and the epic pull request is opened against it, whether ProPR opens it when the plan starts or later, once the first issue merges into an epic branch that had no commits yet. Merging the epic pull request into the base branch is handled the same way as a merge into the default branch: the epic's progress comment is completed, the epic's `base-<epic branch>` label is removed, and a pending merge handoff of the `merge` finalization policy is settled.
- **Plans without an epic.** Each issue's pull request targets the base branch. ProPR finds the plan of an issue from its repository and issue number. An issue carrying a `base-` label (an epic's child) still targets the branch that label names.

Several plans can share one base branch, which then works as an **integration branch**: set the same base branch (for example `release-x`) on each plan, and their epics or pull requests all land on it, while the repository default branch is left alone until you merge the integration branch yourself. ProPR does not open a pull request from the integration branch to the default branch, and does not protect, update or delete it.

When a plan starts (Planner Studio, the REST implement route or MCP `implement_plan`) and its base branch does not exist yet, ProPR creates it from the current head of the repository default branch before anything is dispatched. A second plan that starts with the same base branch reuses it. If the branch cannot be created, the start is refused with `PLAN_BASE_BRANCH_UNAVAILABLE` and nothing is dispatched. The REST implement route and `implement_plan` return the base branch in use as `baseBranch`, and MCP `get_plan` shows the plan's `baseBranch` (null when the plan uses the repository default branch). The base branch of a plan that has already started cannot be changed.

### Plans That Wait For Other Plans

A plan can list **prerequisite plans**: other plans whose work must land before it starts. Use it to run plan B only after plan A's epic pull request has merged, without watching A and starting B by hand. A prerequisite can be in another repository. A plan **lands** when its work reaches its base branch: its epic pull request merged, or, for a plan without an epic, its last issue merged (`landedAt`).

**Setting prerequisites.** Prerequisites can be set and changed while the plan has not started:

- Planner Studio: the **Prerequisites** list in the plan view shows each prerequisite with **Landed** or **Not landed**. **Add prerequisite** offers your plans; **Remove** takes one off.
- REST: `PUT /api/planner/drafts/{id}` with `dependsOnPlans` (plan ids; `[]` clears them). `GET /api/planner/drafts/{id}` returns `dependsOnPlans` with each prerequisite's `name`, `repository` and `landedAt`.
- MCP: `dependsOnPlans` on `create_plan` and `update_plan`; `get_plan` returns it the same way.

You can only add plans you can read (your own plans). A plan cannot depend on itself (`PLAN_PREREQUISITE_SELF`), and a change that would create a cycle, such as A waiting for B while B waits for A, is refused with `PLAN_PREREQUISITE_CYCLE` and the cycle it would close. Once the plan has started, its prerequisites can no longer change (`PLAN_ALREADY_STARTED`), nor while a start of it is under way: a start whose prerequisites were checked and found landed holds them until it dispatches (`PLAN_START_IN_PROGRESS`), and releases them if it is refused. A plan another plan depends on cannot be deleted: the delete is refused with `PLAN_HAS_DEPENDENTS` and the list of dependents.

**Waiting starts.** Starting a plan (MCP `implement_plan`, Planner Studio's start and the REST implement route `POST /api/planner/drafts/{id}/issues/{issueNumber}/implement`, or the REST execution-queue start `POST /api/planner/drafts/{id}/execution-queue`) while a prerequisite has not landed dispatches nothing. ProPR stores the start request (the selected issues, models and execution settings) and answers `waiting` with the prerequisites it waits for. The plan view shows **Waiting for: …** with a **Cancel start** action in place of the running state, and `get_plan` / the REST plan read return it as `waitingStart`. A second start while the plan is waiting replaces the stored one. Cancelling (**Cancel start**, `DELETE /api/planner/drafts/{id}/pending-start`, or MCP `cancel_plan_start`) removes the stored request and leaves the plan as it was. Each stored start writes a `plan` / `waiting` event to the [repository event journal](../architecture/repository-event-journal.md).

A start whose prerequisites have all landed already runs exactly as it would without prerequisites.

**Automatic start.** When the last unlanded prerequisite lands, ProPR starts the plan from the stored request, exactly as if the start had been requested at that moment: authorization, the preflight, the spend ceiling and the pause rules apply then. With two prerequisites, the plan starts only after the second lands. The start itself is recorded by the usual `epic_queue` / `started` event.

- **Refused.** If the start is refused (for example, the preflight finds an issue without acceptance criteria, or the spend ceiling is reached), the plan leaves the waiting state, you get one Inbox notification saying why, and one `plan` / `start_refused` event is written. If the notification or the event cannot be recorded at that moment, the refusal stays stored and the recovery sweep records it later; the refused start is not run again. Fix the cause and start the plan again.
- **Paused.** A paused plan does not start when its prerequisites land. It starts when you resume it.
- **Missed landings.** The recovery sweep also starts waiting plans whose prerequisites have all landed, so a landing whose hook did not run (for example, recorded by another process) is repaired within about a minute.
- **Interrupted starts.** The stored request stays recorded while the automatic start runs, and is removed only once the plan has started or the refusal is recorded; while it runs the plan no longer shows as waiting and the start can no longer be cancelled. If ProPR stops in the middle, the recovery sweep finishes the start about ten minutes later: if the plan already shows that start (every issue it selected left pending, or a sequential or graph execution holding them began) the request is only removed; if it started some of its issues and not others, only the rest are started (an MCP start releases the execution receipts it took for them), and a refusal of that names the issues that started and the ones that did not; otherwise it runs again. An MCP start that stopped before starting any issue first releases the execution receipts it took for its still-pending issues, so when its interrupted call is then reported as refused, the plan can be started again. Another issue of the plan started meanwhile does not count. An MCP start runs again under the same idempotency key, so a call that had already run is not repeated.

An MCP start runs again on behalf of the caller and the MCP grant that requested it: a grant that was revoked or expired in the meantime (grants last 30 days) refuses the start, and so does a lost GitHub authorization. A start requested through ProPR Connect is checked again against your current instance membership and GitHub access. A REST start runs again, through the same route, as the user who requested it, once their access is checked again: a user no longer allowed on the instance, or whose instance membership was removed, has the start refused (`ACCESS_REVOKED`). A stored execution-queue start on a plan where nothing is running (the usual case while it waited) starts the plan: the first pending issue is implemented with the stored settings and the remaining ones are queued behind it, as **Start Epic PR** does. That route checks before storing the request that the start would chain (an epic, or auto-merge) and that the plan has pending issues.

Not covered: dependencies between individual issues of different plans, and plans whose prerequisite's epic pull request was closed without merging. Such a plan keeps waiting until you change its prerequisites or cancel the start.

### Generating A Plan When Its Prerequisites Land

A plan that follows another plan is best written against the code as it is after the first plan lands. A plan that has a brief and no generated items yet can wait to be generated: set **When they land** (`onPrerequisitesLanded`) next to its prerequisites.

| Choice | `onPrerequisitesLanded` | When the last prerequisite lands |
|---|---|---|
| **Wait only** | `none` (default) | Nothing beyond a waiting start (see above). |
| **Generate the plan** | `generate` | The plan is generated and left at **Review**. You get one Inbox notification that it is ready for review. |
| **Generate and start** | `generate_and_start` | The plan is generated, its issues are published, and it is started with the stored execution settings. |

Generation uses the plan's stored generation settings (model, granularity, context) and the head of its base branch at that moment. **Generate and start** needs stored execution settings: the settings a start takes, without an issue list, since every generated issue is started. In Planner Studio these are a model and **Epic** or **Auto-merge** (the start chains every issue, so one of them is needed). Over MCP and REST they are `executionSettings`: `models` plus the `implement_plan` options (`useEpic`, `autoMerge`, `epicExecution`, `maxParallel`, `epicAdvanceOn`, `epicOnComplete`, `runUltrafix`, `ultrafixGoal`, `ultrafixMaxCycles`, `ultrafixValidation`, `maxPlanCostUsd`). They are stored in the plan's execution settings. Saving new execution settings replaces them all: an option the new settings leave out is cleared. Planner Studio offers the model by its name from the instance's agents.

**Setting it.**

- Planner Studio: the **Prerequisites** box under the brief of a draft plan, once it has a prerequisite. **Generate and start** asks for the model and **Epic** or **Auto-merge**, then **Save**. A generated plan shows how the chain went in its plan view.
- REST: `PUT /api/planner/drafts/{id}` with `onPrerequisitesLanded` and, for `generate_and_start`, `executionSettings` (with `useEpic` or `autoMerge`). The REST start runs an epic in sequence or as a graph: a sequential epic advances as the stored `epicAdvanceOn` says (on any terminal outcome when omitted), a graph only on merge. `epicExecution: "parallel"`, and `epicAdvanceOn: "terminal"` with a graph, are refused here (`PLAN_DEFERRED_GENERATION_INVALID`); save a parallel epic through MCP instead. `GET /api/planner/drafts/{id}` returns `onPrerequisitesLanded`, `executionSettings` and `deferredGeneration` (how far the chain got).
- MCP: `onPrerequisitesLanded` and `executionSettings` on `create_plan` and `update_plan`; `get_plan` returns them.

Refused when saved: `generate` or `generate_and_start` on a plan without prerequisites, and removing the last prerequisite of such a plan (`PLAN_DEFERRED_GENERATION_NO_PREREQUISITES`); either one on a plan without a brief or that already has items (`PLAN_DEFERRED_GENERATION_NOT_DRAFT`); `generate_and_start` without stored execution settings (`PLAN_EXECUTION_SETTINGS_REQUIRED`); from Planner Studio or REST, `generate_and_start` with `epicExecution: "parallel"` or `epicAdvanceOn: "terminal"` (`PLAN_DEFERRED_GENERATION_INVALID`).

**What happens.** Each step is recorded as a `plan` event in the [repository event journal](../architecture/repository-event-journal.md): `generation_started`, then `generated` or `generation_failed`. Publishing uses the same publication as Planner Studio's **Publish**, and the start goes through the same start as one you request: by MCP, `implement_plan` again under the grant that saved the setting; by REST, the execution-queue start as the user who saved it. The preflight and the spend ceiling apply.

Any failure stops the chain at that step and leaves the plan as that step normally leaves it, with one Inbox notification naming the step and the reason:

- **Generation failed**: the plan is **Failed**, as after a failed generation; nothing is published. One `generation_failed` event.
- **Publish failed**: nothing is started. A publication that created no issue leaves the plan at **Review**; one where some issues failed keeps the ones created. A publication interrupted after creating some issues marks the plan **Failed**, with one `generation_failed` event (see **Recovery** below).
- **Start refused** (for example the preflight found errors, or the spend ceiling is reached): the issues are published and nothing starts. One `start_refused` event.

If the notification cannot be recorded when the step fails, it stays owed and the recovery sweep delivers it once, even if you set **When they land** back to **Wait only** (`none`) meanwhile; the failed step itself is not retried.

The plan view shows how far the chain got: **Start requested** while the start is stored and has not run yet, **Generated, published and started** once it ran, and **Stopped** with the step and the reason when a step failed, including a start refused later.

Nothing is retried automatically. Generate, publish or start the plan yourself once the cause is fixed; choosing **Generate the plan** or **Generate and start** again on a plan back at draft arms it again.

**Recovery.** If ProPR stops mid-chain, the recovery sweep resumes from the last completed step, recorded by the plan's status and `deferredGeneration`: a plan whose prerequisites have landed and whose generation never started is generated; a generated `generate` plan whose notification was not sent is notified; a generated `generate_and_start` plan that was not published is published and started, without generating it again. A generation or a publication that completed just before ProPR stopped, before its step was recorded, is recovered from its exact completion evidence and the chain goes on; neither is run again. A generation with an unconfirmed prior execution stays held: a draft status change, an Abort request, or elapsed time alone does not establish that its model work stopped. A publication interrupted before it created any issue is published and started by the sweep once its claim has lapsed (about 30 minutes). To tell, ProPR reads back the issues it may have created: the plan's recorded issues, and the `propr-planned` issues created on GitHub since the publication began whose title is one of the plan's items. If those issues cannot be read (GitHub unavailable), the sweep tries again later. A publication interrupted after it created some issues is not resumed: the chain stops at the publish step, the plan is marked **Failed**, and one `generation_failed` event and one Inbox notification name the publication step and the issues already created, so you can finish the plan yourself. Generation runs in the process that handled the landing, or in the worker's recovery sweep.

Deferred generation does not regenerate plans that already have issues or add a summary of prerequisite changes to the brief.

### Plan Peer Review

Peer review is off by default. Enable it under Settings → AI models & reasoning to review newly generated plans before manual review or deferred execution. Planner Studio can override the instance defaults for a draft. Select one to five reviewers (default two) and one to three cycles (default one). When the reviewer list is empty, the planner uses the Ultrafix reviewer pool or the configured review model. Reviewers assess the brief, repository context and tasks in parallel. Major and blocking findings trigger refinement. The generation trace records the results and revision history preserves the replaced plan. Reviewer failures leave the last valid plan available.

For a single generation, pass `"peerReview": {"enabled": true, "panelSize": 3, "maxCycles": 2}` to `POST /api/planner/generate` or MCP `generate_plan`. Omitted fields inherit the instance settings. Each reviewer reports a readiness score from 0 to 100, a verdict, and task-specific findings.

For an existing draft in review with verified model authorship, use MCP `peer_review_plan` (with the exact `expectedRevision` from `get_plan`) or `POST /api/planner/drafts/:id/peer-review` with `{"expectedRevision": 42}` using the draft’s current revision. The operation is asynchronous: poll the draft or MCP operation receipt for completion and review history. Any previous planner generation, refinement or peer-review run must confirm that it stopped before a new operation or publication can start. Abort requests fence late writes immediately; they do not prove execution stopped. Stop an active panel with the refinement abort operation or MCP `cancel_operation`. Plans without verified authorship (including older drafts or manually edited revisions) need regeneration before independent review. An actual model that generated, repaired, or refined the plan is excluded from subsequent panels. Planning spend includes these calls.

If a planner process disappears or loses its runtime connection, the draft owner can inspect the last operation with `POST /api/planner/abort` and `{"draftId":"…","action":"inspect-stop"}`. If the draft is still generating or refining, first use the normal generation or refinement abort with that exact `expectedRunId`. **Verify independently that the planner worker and every provider call for that run have stopped**, including reviewers and fallbacks. If shutdown is uncertain, leave the lock in place. Once verified, send `{"draftId":"…","action":"confirm-stopped","expectedRunId":"…"}` to the same inspection endpoint. This records the owner's confirmation and allows retry or publication.

### When The Epic Completes

An epic pull request is created as a draft (or ready for review on a GitHub Free private repository, where drafts are unavailable). When the last issue of the epic is done, ProPR adds the processing label to the epic pull request and then applies the plan's finalization policy, `epicOnComplete`:

| Value | What happens to the epic pull request |
| --- | --- |
| `none` (default) | Nothing more: it stays a draft and a person finishes the epic. |
| `review` | It is marked ready for review, so CI runs on it, and Ultrafix starts on it. When Ultrafix reaches its goal, ProPR does not merge it and notifies you that it is ready to merge. |
| `merge` | It is marked ready for review and Ultrafix starts on it. When Ultrafix reaches its goal, ProPR merges it into its base branch once its checks pass. |

Set it in Planner Studio (the **When the epic completes** option, shown in the execution options when the plan runs as an epic), with the execution settings route (`PATCH /api/planner/drafts/{id}/execution-settings`), the REST implement route, or MCP `implement_plan`. MCP `get_plan` returns it. It is stored with the plan's other execution settings and applies to the plan's epic whenever it completes. A value other than `none` is refused on a plan that does not use an epic.

Marking ready happens once, inside the epic's finalization, and is safe to repeat: a pull request that is already not a draft is left alone. It uses GitHub's `markPullRequestReadyForReview` and needs no branch protection or other paid feature. If it fails, ProPR logs it, records a `finalization_failed` event (`step: mark_ready`) in the repository event journal, and still completes the rest of finalization; mark the pull request ready by hand.

Once the epic pull request is ready, ProPR starts Ultrafix on it by posting the same system `/ultrafix` command an implementation pull request gets, with a line saying the plan's finalization policy triggered it. The loop uses the plan's Ultrafix goal and cycle limit when the plan sets them (even if the plan did not ask for Ultrafix on its issue pull requests), otherwise the instance defaults, and its review is the usual epic integration review. The command is posted once per plan and epic pull request: a repeated finalization, a redelivered webhook or a restart finds the earlier command by a hidden marker, and an Ultrafix loop already active on the epic pull request is left alone. If ProPR stopped after posting the command but before starting the loop, the next finalization starts the loop from that same comment instead of posting another. A paused plan (including one paused by its spend ceiling) is not finalized, so nothing starts; a plan paused while its epic is being finalized keeps the Ultrafix start owed, and it starts once the plan is resumed. That includes a pause that lands while the command is being posted: the loop is not started from it until the plan is resumed, and then it starts from that same comment. Only finalization starts the loop from this command; the command's own `issue_comment` webhook never does. If posting fails, or ProPR's comment handling refuses the posted command (for example because a follow-up ignore keyword matches its text), no loop starts: ProPR records a `finalization_failed` event with `step: start_ultrafix` and finalization still completes; start Ultrafix by hand with `/ultrafix`.

When the Ultrafix loop on the epic pull request ends, ProPR finishes the epic by the same policy:

| Loop end | `merge` | `review` |
| --- | --- | --- |
| `goal_reached` | ProPR adds the `auto-merge` label to the epic pull request and merges it through the usual auto-merge path | Nothing is merged; an Inbox notification says the epic is ready to merge |
| `cycles_exhausted`, `findings_disputed`, `style_findings_only`, `stopped`, `failed`, `epic_incomplete` | Nothing is merged; an Inbox notification says the epic needs attention, naming the outcome and the last score | The same |

The merge goes through every existing auto-merge gate: the checks on the current head must pass (a failing or pending check holds the merge until the checks pass on that head), the epic must be complete, the Ultrafix result must be a success, and the repository's auto-merge policy applies. The merge method is resolved as for any other auto-merge. Where the repository allows GitHub's auto-merge, ProPR arms it as it does for an issue pull request; otherwise (the setting is off, a GitHub Free private repository, no branch protection) ProPR merges the pull request itself. The `merged` result is recorded only once GitHub reports the epic pull request merged: while GitHub's auto-merge or ProPR's merge waits for checks, the finalization is held, and it is recorded when the pull request merges (`merged`) or is closed without merging (`needs_attention`). If the auto-merge gate refuses the merge (for example a protected path or merging turned off for the repository), nothing is merged and a "needs attention" notification names the gate's reason. If ProPR cannot add the label, nothing is merged and the notification says to add it. Adding `auto-merge` to an epic pull request by hand still works as before.

Notifications are plan notifications (kind `plan`) for the plan's owner and the instance members, with a link to the pull request; a repository with notifications turned off gets none. Each loop end also records one `finalized` event for the epic queue in the repository event journal, with the result (`merged`, `ready_to_merge` or `needs_attention`), the Ultrafix outcome and the last score. A plan with policy `none` is left alone, even if someone runs Ultrafix on its epic pull request.

### Epic Tracking Issue

With the instance setting `epic_tracking_issue_enabled` on (off by default; **Settings → Workflow & PR rules → Processing → Create an epic tracking issue**, MCP `update_execution_settings`, or `propr setting update epic_tracking_issue_enabled true`), starting a plan as an epic also creates one GitHub tracking issue in the plan's repository, so the epic's progress shows on GitHub as a parent issue with sub-issues and a progress bar:

- Its title is `[Epic] <plan name>`. Its body holds the plan's brief shortened to one paragraph, a task list of the plan's issues (`- [ ] #123`, checked as each issue merges) and a link to the epic pull request once that exists.
- Each plan issue is attached as a GitHub sub-issue of the tracking issue. If the sub-issues API is unavailable (it answers 404 or 403) or fails, the failure is logged, the task list in the body is the fallback, and the plan continues. Issues published to the plan after the start are attached when they are published.
- It is created once per plan: its number is stored on the plan (`epicTrackingIssue`, next to the epic pull request number), and starting the plan again or retrying an issue reuses it. If creating it fails, the plan starts without one. If GitHub may have created it but ProPR could not record it, the next start finds that issue (by a hidden marker in its body) instead of creating another.
- MCP `get_plan` and the REST plan response (`GET /api/planner/drafts/{id}`) return its number as `epicTrackingIssue` (null without one), and the epic pull request body links it.
- It is never work: it gets no processing label, it is not a plan issue, and a processing label or a comment command on it starts nothing.
- When the plan lands (its epic pull request merges into its base branch), ProPR closes the tracking issue as completed, with its task list brought up to date. If GitHub fails at that moment, the worker's recovery sweep retries the closure until it succeeds. It does not rely on closing keywords, because the epic pull request may target a branch other than the default branch.

Plans that do not use an epic get no tracking issue.

### Preflight Before An Unattended Run

Starting a plan as an epic or with auto-merge runs it without someone watching each issue, so ProPR first runs a deterministic preflight on the selected issues (no model call). It runs for MCP `implement_plan` with `useEpic` or `autoMerge`, the REST implement route with either (set in the request or in the plan's execution settings), **Queue Remaining**, and Planner Studio's Start buttons. A single issue started by hand without either option has no preflight.

| Check | Code | Level |
| --- | --- | --- |
| More issues selected than the instance setting `plan_unattended_max_issues` (default 25; 0 disables this check only) | `ISSUE_COUNT_EXCEEDED` | error |
| A selected issue's plan item has no acceptance criteria section the review can parse (an `Acceptance criteria` heading followed by a list) | `MISSING_ACCEPTANCE_CRITERIA` | error |
| A selected issue depends on an issue that is neither selected nor merged (or that was never published) | `UNMET_DEPENDENCY` | error |
| Graph mode: the GitHub "blocked by" links read back at the start form a cycle (see [Dependencies Edited On GitHub](#dependencies-edited-on-github)) | `DEPENDENCY_CYCLE` | error |
| A selected issue's body is under 200 characters | `SHORT_ISSUE_BODY` | warning |
| Graph mode with more than 3 issues and no dependencies at all | `GRAPH_WITHOUT_DEPENDENCIES` | warning |
| No spend ceiling is set on the plan and no instance default applies | `NO_SPEND_CEILING` | warning |

Errors refuse the start: nothing is dispatched and no queue is created. The refusal lists every error and warning at once, each with its code, the issue number where it applies, and a message: MCP answers with error code `PREFLIGHT_FAILED` and `details.preflight`, REST with HTTP 409, `code: "PREFLIGHT_FAILED"` and `preflight: { errors, warnings }`. Warnings never refuse a start; a start that ran the preflight returns it as `preflight` (`errors`, `warnings`, `acknowledged`).

To start anyway, repeat the request with `acknowledgePreflight: true`. ProPR records the acknowledgement in the plan's history as a `plan` / `preflight_acknowledged` event in the [repository event journal](../architecture/repository-event-journal.md), with the acknowledged error codes, the issues they named, who acknowledged them and whether through MCP or REST. In Planner Studio a refused start opens a dialog that lists the errors and warnings and offers **Start anyway**.

To check a plan without starting it, read it: MCP `get_plan` and `GET /api/planner/drafts/{id}` include a `preflight` object for published plans that have not finished. It reports what a start of every pending issue would, in the plan's execution settings (an epic when it sets none); `assumes` names those issues and the mode. The graph-mode warning appears there only when the plan is set to graph mode.

### Reviewing An Epic Pull Request

Every issue's pull request is reviewed against the epic branch before it merges, so a review of the epic pull request itself (`/review`, or an [`/ultrafix`](./pr-commands.md#ultrafix) cycle) is an integration review rather than a second review of every issue. ProPR finds the epic's plan from its database and gives the reviewer the plan and progress: each plan issue with its state, pull request, dependencies and last review score. The objective becomes the plan name plus each merged issue's title and body summary. The reviewer looks for problems between issues: mismatched interfaces, duplicated helpers, inconsistent naming, earlier work a later issue broke or left dead, merged outcomes that no longer hold, and whole-epic concerns such as migration ordering, documentation and checks that fail only on the combined diff. It also sees the seam files that two or more issues changed and any commits on the epic branch that no issue review covered. Each integration problem it reports names the issues involved. If the plan cannot be found, the epic PR gets an ordinary review. See [Epic pull requests](./pr-commands.md#epic-pull-requests) for the prompt details.

An epic pull request can be reviewed before every plan issue is done. Such a **partial epic review** judges only the progress so far: the reviewer is told which issues are merged and which are not yet implemented (pending or in progress), judges only the merged ones, and starts its Overall Evaluation with `Partial epic review: N of M issues merged`. Work a not-yet-implemented issue will add (a missing consumer, a stub it will fill, an interface nothing uses yet) is never a finding. A repeat review of the epic PR lists the issues merged since the previous review and concentrates on them and the seams they touch. A partial review's score is stored, but it never counts as reaching the goal: an `/ultrafix` loop whose partial review meets the goal stops with the outcome `epic_incomplete` instead of succeeding, and an epic PR whose plan still has issues that are neither merged nor skipped is not eligible for auto-merge (reason `epic_incomplete`), even with the `auto-merge` label. Run the final review once every plan issue is merged or skipped.

For a **complete** plan, the final integration review spends its diff budget on files no passing sub-PR review can cover. An omitted file counts only if the exact merged ProPR review heads and Git history account for all its epic changes. Skipped issues need no review. A direct change, manual conflict resolution, missing proof, or below-goal review leaves the file uncovered: if it cannot fit, even a 9/10 review stays partial. The [coverage setting and audit details](./pr-commands.md#review-coverage-on-completed-epics) explain the exceptions. With `merge`, a fully covered clean review can reach the Ultrafix goal; CI and the normal merge gates still decide whether the epic actually lands.

### What A Plan Has Cost

ProPR adds up what a plan has cost so far, in USD, and shows it in one place:

- **Planner Studio**: the Execution view shows one line with the total (hover it for the breakdown), and each issue row shows what that issue has cost.
- **REST API and MCP**: the plan read (`GET /api/planner/drafts/{id}`) and MCP `get_plan` return a `spend` object.
- **CLI**: `propr plan get <draft-id>` (also `propr plan show`) prints a Spend section.

All three show the same numbers. The total has four parts:

- **Planning**: plan generation and refinement.
- **Implementation**: every implementation attempt of every plan issue, including retries and provider replacements, not only the latest task of each issue.
- **Pull requests**: follow-ups, `/fix`, reviews, Ultrafix cycles and merge-conflict resolution on the plan issues' pull requests, and the reviews and fixes of the epic pull request itself.
- **Compute** (`breakdown.computeUsd`): the [compute cost](../architecture/coding-agent-integration.md#compute-usage) of all those runs, the sandbox's measured usage (wall time, CPU seconds, memory) priced at its runner's rate. It is the provider's list price for the measured usage, not its invoice: discounts, free allowances and taxes are not reflected. A run on a runner with no known rate (a local Docker run, by default) adds nothing. A runner's idle cost (uptime nobody's run paid for) is never part of plan spend.

Planning, Implementation and Pull requests are model cost; Compute is kept apart. `spend.issues` gives each issue's amount (its implementation attempts plus the work on its pull request, with `computeUsd` the compute part of it), and `spend.epicPullRequest` the work on the epic pull request (`totalUsd` model cost, `computeUsd` compute cost), so the issue amounts plus planning plus the epic pull request add up to the total. When a linked task is still running, or ran without a recorded cost, `lowerBound` is true and the Studio and CLI show the total as "at least". Planner Studio reads the total again every minute while it is a lower bound or could not be read (keeping the last known total meanwhile), and every five minutes once it has settled, so new reviews or fixes on an existing pull request show up too.

How work is linked to a plan:

- Implementation tasks are matched by repository and issue number, and must have started after the plan published the issue, so an older task on a reused issue number is not counted. Replacement attempts are followed through their lineage.
- Pull request work is matched by repository and pull request number. Tasks of another plan, or of an issue with the same number in another repository, are never counted.
- The epic pull request is the one ProPR created or found for the plan's epic branch; its number is recorded on the plan. For older plans it is found from a follow-up or merge-conflict run on the epic branch, and work on an epic pull request that cannot be identified this way is not counted.
- A pull request run recorded without a task row is counted from its LLM log, which names the repository and pull request; its compute cost comes from the run's execution record, found through the agent session the log records. Lightweight analysis calls recorded only in the LLM log of an existing task are not counted.

### Spend Ceiling

A plan can have a spend ceiling in USD that bounds what an unattended run may spend. Once the plan's spend (the total above, model cost and compute cost together, so an unattended epic on billed runners is bounded too) reaches the ceiling, the plan stops starting new issues and tells its owner instead of running to the end.

**Setting it.** The ceiling is stored with the plan's other execution settings (`context_config.maxPlanCostUsd`):

- Planner Studio: the **Spend ceiling (USD)** field under the spend line in the Execution view. Empty or `0` clears it.
- REST: `PATCH /api/planner/drafts/{id}/execution-settings` with `maxPlanCostUsd` (`null` or `0` clears it), or `maxPlanCostUsd` on the implement route (`POST /api/planner/drafts/{id}/issues/{issueNumber}/implement`).
- MCP: `maxPlanCostUsd` on `implement_plan`.

A plan without its own ceiling uses the instance setting `default_max_plan_cost_usd` (Settings → Workflow & PR rules → Processing, `propr setting update default_max_plan_cost_usd <usd>`, or MCP `update_execution_settings`). It defaults to `0`, which means no ceiling. A plan without a ceiling and with the instance default off runs exactly as before; its spend is not even read when issues start.

**What it stops.** Before the plan starts an issue (the first one, the next one of a sequential epic or auto-merge chain, a ready issue in graph mode, or a retried parallel child), ProPR compares the plan's spend with the ceiling. When spend has reached it:

- the issue is not started and the plan is paused with the reason `spend_ceiling`, the spend and the ceiling;
- the plan's owner gets one Inbox notification, "Plan paused: spend ceiling reached", with both amounts and a link to the plan (if delivering it fails, the recovery sweep delivers it later, still only once), and a `plan` / `paused` event is written to the [repository event journal](../architecture/repository-event-journal.md);
- the Execution view shows **Paused: spend ceiling** and both amounts.

However often the check runs (each webhook, the recovery sweep), one pause produces one notification and one journal event.

**What it does not stop.** Tasks already running, and the review and fix cycles (`/review`, `/fix`, Ultrafix, follow-ups) of pull requests already open, are not cancelled or held: the ceiling only stops new issues from starting. The final spend can therefore exceed the ceiling by what that in-flight work costs. Starts that dispatch right away without a queue (a single issue, or the issues of a parallel start) are checked once before anything starts.

**Remaining budget for each issue.** When an issue starts under a ceiling, its implementation run's [spend cap](./execution-safety.md#spend-caps) (which counts model cost only) is lowered to what is left of the plan's ceiling, if that is lower than the cap it would otherwise get. With 3 USD left and a 10 USD instance run cap the run is capped at 3 USD; with 30 USD left it keeps its 10 USD cap. Once the ceiling is cleared, an issue started again runs without the plan budget it was given before.

**Resuming.** Resuming a plan paused for `spend_ceiling` (**Resume** in Planner Studio, `POST /api/planner/drafts/{id}/resume`, MCP `resume_plan`) is refused while its spend is still at or above the ceiling that applies; the message names both amounts (MCP error code and REST `code`: `PLAN_SPEND_CEILING_REACHED`). Raise or clear the ceiling first, then resume: the plan continues with its next issue. Starting a plan whose spend already reached its ceiling is refused with the same message. A manual pause has no reason (`pause_reason: null`) and always resumes; `get_plan` and the REST plan read return `pause_reason`, `pause_details` and `spendCeiling` (`ceilingUsd`, `source`, `spentUsd`, `remainingUsd`, `reached`), so the two are told apart.

For larger work, combine this with [Work Splitting](./work-splitting.md) so the final pull requests stay reviewable. For a step-by-step walkthrough, see the [Planner Studio tutorial](../tutorials/planner-studio.md).

## Planning Only

Planner Studio is a standalone entry point. You can use it purely to produce well-scoped GitHub issues and stop there — implementation does not have to happen in ProPR.

When you finalize a plan, ProPR creates the GitHub issues without trigger or model labels, so nothing runs automatically. From there you can:

- Implement the issues manually, or hand them to another tool or agent.
- Refine the issue text directly on GitHub before anyone picks it up.
- Come back later and add a processing label (`AI` or `propr`) to have ProPR implement them after all.

This makes Planner Studio useful as a planning layer on its own, even for teams that do not use ProPR for implementation.

## Next steps

- [Planner Studio Walkthrough](/docs/tutorials/planner-studio)
- [Repository Knowledge](/docs/features/repository-knowledge)
