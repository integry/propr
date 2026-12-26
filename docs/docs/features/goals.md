---
sidebar_label: "Goals"
title: "Run continuing coding goals with checkpoints"
description: "Start an ongoing coding objective, follow its session and branch, send corrections, and control checkpoints and completion."
---

# Goals


Goals keep a coding-agent session working toward a continuing objective. Use a [task](./launching-work.md) for a single bounded request, or a [plan](./planning.md) when you want to approve the issue breakdown first.

Goals retain an objective, provider session, goal branch, and delivery history across execution attempts. Choose a configured, goal-capable agent when creating a goal. ProPR probes the configured runtime before accepting it.

## Which agents run goals

| Agent | Goal support |
| --- | --- |
| Claude Code | Native goal execution. Corrections reach the running session live. |
| Codex | Native goal execution. Corrections reach the running session live. |
| Antigravity CLI | Native goal execution with resumable sessions. ProPR resumes the same session after checkpoints; corrections and pause apply at the next safe boundary. |
| Pi coding agent | Whole-session goals. ProPR resumes the goal's saved Pi session after checkpoints; corrections, pause and model changes apply at the next safe boundary. |
| OpenCode, Mistral Vibe | Not supported. Use tasks or plans with these agents. |

Synthetic pools cannot run goals. Availability is also checked against the configured runtime image: an agent listed for ordinary tasks is not necessarily goal-capable in your installation. If no goal-capable agent is available, use the capability diagnostics and recheck after updating the runtime.

## Where goals run

Goals run on the Docker, Sprites and Fly Machines runtimes. The goal uses the runtime of its agent.

| Runtime | Agents | How a running goal takes corrections |
| --- | --- | --- |
| Docker | Claude Code, Codex, Antigravity CLI, Pi | Claude Code and Codex corrections reach the running session live. Antigravity and Pi apply them at the next boundary. |
| Sprites, Fly Machines | Pi, Antigravity CLI | In steps. Each step is one ordinary run on the runtime, admitted and charged to the goal's agent, so a goal holds a Sprite or Machine only while a step runs. When a step ends, ProPR validates, commits and pushes its checkpoint from the returned workspace and starts the next step. Pause, input and model changes stop the running step at once; the goal then pauses, or resumes the same session with your message. Corrections apply at the next boundary, not live. Cancel stops it at once. An Antigravity step ends at its next finished step instead, as on Docker. |

On Sprites and Fly Machines the goal's provider session is kept on the worker and carried into each step and back, because nothing survives on the runtime between steps. The saved session can be up to 1.5 MiB compressed; a goal whose session grows past that fails with a message, and can continue on Docker. This includes the goal's first step: ProPR assigns the step's session ID before it starts, so a pause, correction or model change during the first step stops it too, and the next step resumes that session with the correction. A stop that lands before Pi does anything (while the Sprite or Machine is being prepared, during the clone or `.propr/setup.sh`, or before Pi writes its session) ends the step as not started: the goal pauses, or resumes with your message, from its previous saved session, or from the objective on a first step, and the message stays pending until a step delivers it. If Pi did run but the stopped step returns no usable session, the goal fails with that reason instead of resuming the older saved session or starting over from the objective, and the correction stays undelivered. Restricted network mode follows the runtime, as for tasks: Sprites enforce it with their DNS allowlist, and Fly Machines refuse restricted runs.

An Antigravity goal on Sprites or Fly Machines runs each invocation of its conversation as one such run. Checkpoints, input, pause, cancel and model changes keep their Antigravity semantics (see [Antigravity goals](#antigravity-goals)): ProPR ends the invocation at the next finished step, the run returns its workspace and conversation store, and the next run resumes the same conversation. A checkpoint is committed from the returned workspace before the conversation resumes. Work that isn't checkpointed yet travels into the next run's clone, so the agent continues from where it stopped. If an invocation returns no conversation store, or one it recorded nothing in, the goal fails instead of resuming older state.

Claude Code and Codex goals are refused on Sprites and Fly Machines for now, with that reason shown at goal creation. Their boundary mode, described below, is built but not yet enabled: it stays off for each CLI until it has been verified on a real Sprite and a real Fly Machine (that the session survives a stop, resumes from the carried files and stays under the size cap after a long goal). Run their goals on Docker until then.

In boundary mode a Claude Code or Codex goal on Sprites or Fly Machines runs in steps, because those runtimes have no interactive stdin to steer a live session through. Docker goals are unchanged and keep live steering.

- **A step.** Each step is one run of the goal's native session: `claude -p --resume <session>` with the step's messages written once, or an in-run client that resumes the Codex App Server thread and its native goal. The agent works until the step's boundary.
- **Boundaries.** A step ends when the agent declares a checkpoint (Codex at the end of that turn), finishes, asks you a question, or ProPR stops it for a correction, pause, cancel or model change. ProPR commits the checkpoint from the returned workspace, reads the goal's verdict from the returned session, and resumes the same session in the next step with the acknowledgement, your message, or a nudge to continue. Work that isn't checkpointed yet travels into the next step's clone.
- **Questions.** A question ends the step and pauses the goal, so no Sprite or Machine is held while you decide. The goal shows the question under **Needs you**; your next goal input is its answer and resumes the session in a new step. Resume without an answer continues the goal, and Cancel ends it.
- **Session state.** Only the goal's own session travels. For Claude Code that is the session transcript, `~/.claude/projects/-home-node-workspace/<session>.jsonl`, kept on the worker in the agent's configuration as on Docker, so the goal can switch between Docker and the remote runtimes. For Codex it is the thread's rollout under `~/.codex/sessions/` and the goals database `~/.codex/goals_1.sqlite` (with its WAL and shared-memory files), which holds the native goal; they are kept in a per-goal store on the worker, under `codex-goal-sessions/<goal-id>` in the data directory (`DATA_DIR`, the volume on Fly), or `/tmp/git-processor/codex-goal-sessions/<goal-id>` when `DATA_DIR` is not set (set `CODEX_GOAL_SESSIONS_PATH` to move it), and a Codex goal continues on the kind of runtime it started on. Credentials, configuration, logs and other sessions are never carried.
- **Failures.** A step that returns no session, or one it recorded nothing in, fails the goal instead of resuming older state; the input it carried stays pending, so Continue resends it. A Claude transcript that outgrows 1.5 MiB compressed can continue on Docker; a Codex thread that does must start a new goal.

OpenCode and Mistral Vibe have no goal support on any runtime.

## Start and monitor a goal

1. Open **Goals**, choose **New Goal**, then select a repository.
2. Enter the objective in **Prompt** and attach supporting material. Respect the character limit shown for the selected provider.
3. Under **Advanced Options**, choose a goal-capable agent and model, a launch strategy (see below) and, optionally, the maximum number of parallel tasks and whether the agent runs Ultrafix before it finishes. Choose **Start goal** and open it from the work queue.

![Goals work queue showing an active analytics goal and a completed billing goal with status and progress](/img/screenshots/0.9.0/goals.png)

The detail console brings together context, current activity, progress, artifacts, logs and published [visual previews](./visual-previews.md). Repository and status filters narrow the queue. A finished task is distinct from a finished goal; use the goal's result and final PR to assess completion.

## Launch strategies

**Direct** (agent implements directly). The agent works in the goal workspace. ProPR opens a draft PR on the goal branch and owns every commit and push. When a coherent set of changes is ready, the agent requests a checkpoint; ProPR validates the listed paths, commits only that scope, pushes, records the commit and publishes current visual previews to the draft PR. The **Checkpoint target cadence** defaults to roughly every 15 minutes and can be set from 5 to 120 minutes. It is guidance to the agent, not a timer that interrupts it.

**Orchestrate through ProPR.** The agent decides how to break the objective down, creates GitHub issues, and starts and monitors their implementation through ProPR, optionally building an epic PR from the resulting PRs. It must track every issue and PR it creates and finish with a validated draft PR containing the final implementation. Each issue it creates for ProPR carries a hidden `propr-parent-execution` marker, so while the goal session runs its tasks are charged under the goal's agent capacity instead of waiting for the slot the goal holds; see [Nested executions](../architecture/agent-run-admission.md#nested-executions).

In both strategies, **max parallel tasks** is a limit the agent enforces itself; ProPR does not schedule a plan graph for goals. With **Ultrafix** enabled, the agent runs Ultrafix as part of delivery before declaring the goal complete; with it disabled, the agent runs Ultrafix only if a later correction asks for it. Ultrafix does not merge: the goal still ends with a draft pull request. The web UI, API and MCP's `create_goal` share the same limits: 1–32 parallel tasks, and a checkpoint cadence of 5–120 minutes for direct goals only.

## Corrections, pause and cancel

Send a correction from the goal console or through MCP's `send_goal_input` to steer the existing session. The timeline records your message verbatim so you can distinguish operator input from agent output. Codex and Claude deliver it over their live control channels, Antigravity by stopping at the next finished step and resuming the same conversation, and Pi by stopping the current run and resuming the goal's saved session with your message (see below). A queued input is not proof that the agent has already acted on it.

**Pause**, **Resume** and **Cancel** also follow provider boundaries. A pending pause or cancellation can take time to acknowledge; watch the displayed state. Model changes apply at a boundary. Terminal goals no longer accept corrections; continue them instead (see below).

Goals are launched and managed from the Web UI, the [ProPR CLI](./propr-cli.md#goals) or [MCP](./mcp.md). All three use the same owner-scoped controls and status projection:

| Action | CLI | MCP |
| --- | --- | --- |
| Check which agents can run goals | `propr goal capabilities` | `get_goal_capabilities` |
| Create and start a goal | `propr goal create` | `create_goal` |
| List goals | `propr goal list` | `list_goals` |
| Progress, current activity, checkpoints, pending input, PRs | `propr goal inspect <id>` | `get_goal` |
| Wait for a confirmed state or a new checkpoint, with a deadline | `propr goal wait <id> --until <condition>` | `wait_goal` |
| Send a correction or question | `propr goal input <id>` | `send_goal_input` |
| Earlier inputs and their delivery state | `propr goal inputs <id>` | `list_goal_inputs` |
| Goals waiting on you, and what resolves each | `propr goal attention` | `list_goal_attention` |
| Pause, resume, cancel | `propr goal pause\|resume\|cancel <id>` | `pause_goal`, `resume_goal`, `cancel_goal` |
| Change the model | `propr goal model <id> <model>` | `set_goal_model` |
| Continue a failed, completed or cancelled goal | `propr goal continue <id> [message]` | `continue_goal` |

A typical terminal session:

```bash
propr goal create -p owner/repo -a codex -m <model> --file objective.md   # starts work; prints the goal ID
propr goal inspect <goal-id>
propr goal input <goal-id> "Keep the public API unchanged"
propr goal pause <goal-id>
propr goal resume <goal-id>
propr goal model <goal-id> <model>
propr goal wait <goal-id> --until terminal --timeout 3600   # exits 0 when finished, 2 at the deadline
propr goal inspect <goal-id> --json   # final PR in goal.finalPr and goal.pullRequests
```

Waits read the goal's durable event journal, so they only match persisted, confirmed states: a requested pause or cancellation, a finished child task or an idle agent never counts. See [Waiting for a goal](./propr-cli.md#waiting-for-a-goal) for conditions, cursors and exit codes.

Mutations accept an idempotency key, so retrying a create or input never starts a second goal or queues a duplicate correction.

## When a goal needs you

A goal that is waiting on you shows a **Needs you** panel in the goal console, a badge in the goal list, an item in the dashboard's *Needs attention* list, and an entry in `propr goal attention` and MCP `list_goal_attention`. All of them read one shared projection, so they agree on what is needed, why, and which action resolves it. A question or approval the agent raises also creates one Inbox notification (and a push, a Voice Briefing item and an activity-digest blocker) that opens the goal; the Inbox shows a bounded, redacted summary of the question, push text stays generic, and your per-kind Inbox and push preferences and quiet hours for *Task* notifications apply. The notification is dismissed once the question is answered, times out or its attempt ends. `propr goal wait --until blocked` and MCP `wait_goal` with `until: "blocked"` return as soon as a question opens.

Only explicit signals count:

- **Paused** — the goal confirmed a pause and no resume is queued. Resume it, or send input.
- **Question** — the provider sent a structured question. Send goal input to answer; ProPR delivers it as the reply. While several questions wait, a goal input cannot name the one it answers, so none is offered a direct answer until only one remains. A Codex question clears when the provider confirms it, not when you send; a Claude question clears once your answer is delivered.
- **Approval** — the provider sent a structured approval request. ProPR never approves for you; pause or cancel the goal to hand it off.

Silence, slow work, rate limits, infrastructure failures, the agent's narration and corrections you have queued never raise one. Blockers are tied to the execution attempt that raised them: if the worker recovers the goal onto a new session, or the goal finishes, they are closed and cannot reappear.

| Provider | Questions | Approvals |
| --- | --- | --- |
| Codex | Supported. In boundary mode a question ends the step and the goal pauses for your answer | Reported on Docker; pause or cancel to hand off. Declined in remote steps |
| Claude | Supported through the `ask_operator` tool. In boundary mode a question ends the step and the goal pauses for your answer | Not available (headless, permissions bypassed) |
| Antigravity | Not available (print mode, permissions bypassed) | Not available |
| Pi | Not available (print mode, no permission prompts) | Not available |

Confirmed pauses are reported for every provider.

### Claude questions

Claude goal sessions are started with one extra tool, `ask_operator`. It takes a single question of up to 1,000 characters, optionally with 2 to 10 suggested answers, and waits until you reply. Claude is told to use it only for a decision it cannot settle from the goal, the repository or a sensible default, and never to ask for credentials. Answers are stored as goal input like any other, so do not send secrets.

- **Answering.** The question appears under **Needs you**. The next goal input you send after it appeared is returned to Claude as the tool's answer. Input you had already queued before the question appeared is delivered as an ordinary correction.
- **Waiting.** While Claude waits, the goal keeps its heartbeat and is not treated as stalled or nudged to continue.
- **Pause and cancel.** These still work while a question is open. The question is closed and Claude's tool call fails.
- **No answer.** After the `goal_question_max_wait_ms` instance setting (default 24 hours), Claude is told nobody answered, so it can continue with a stated assumption or stop. A question also stops waiting shortly before the attempt's agent timeout (5 minutes, or a tenth of a shorter timeout), so Claude gets that result before the attempt ends; with less than a minute left, a new question gets the no-answer result straight away and is not shown. Change it with `update_execution_settings` or `propr setting update goal_question_max_wait_ms <ms>`.
- **Attempt end.** If the attempt ends or is replaced, the question is closed and the tool call fails.

In boundary mode on Sprites and Fly Machines (not yet enabled, see [Where goals run](#where-goals-run)) the tool asks differently: asking ends the goal step instead of waiting inside it. ProPR reads the question from Claude's tool call, pauses the goal with the question open under **Needs you**, and delivers your next input as the answer when the session resumes in a new step. The maximum wait does not apply there, because no step is running while the goal waits.

On Docker the tool runs inside the agent container and passes questions and answers through the log directory ProPR already mounts there. It works in restricted network mode, does not need to reach the ProPR API, and puts no new credentials in the container. Ordinary task runs (issue implementations, PR follow-ups, `/fix`, reviews, merge-conflict resolution, automations) never get the tool. They run once without stopping, and a task that cannot proceed reports a blocked outcome instead.

## Antigravity goals

ProPR launches an Antigravity goal with the CLI's native `/goal` command, sent together with ProPR's delivery context. Antigravity then owns the goal loop: it keeps working until it marks the goal complete. ProPR saves the conversation ID from the first stream event. On Docker it mounts persistent Antigravity configuration for goals; ordinary tasks keep disposable state.

The CLI's print mode holds new messages until a goal finishes, so ProPR reaches control boundaries itself. When a checkpoint is declared, input is sent, or a pause, cancel or model change is requested, ProPR interrupts at the next finished step. It then resumes the exact conversation, where the goal is still set, with the checkpoint acknowledgement or your message. Resumed messages are sent with slash commands disabled, so they reach the conversation verbatim.

On Sprites and Fly Machines a goal's invocations get disposable state, as tasks do, so the conversation is kept in a per-goal store on the worker, under `/tmp/git-processor/antigravity-goal-sessions/<goal-id>` (set `ANTIGRAVITY_GOAL_SESSIONS_PATH` to move it):

- **What is carried.** The CLI's state directory (`~/.gemini`), which holds the conversation databases and the per-conversation `brain/<conversation-id>/` directories. The OAuth token and `settings.json` are never carried: each run gets them from the agent's configuration, and a refreshed token is written back as for tasks. Neither are the run's MCP configuration and skills, nor the CLI's logs, caches and bundled assets.
- **How.** Before each invocation the worker packs the store into one archive and uploads it with the run. Inside the run, a wrapper unpacks it into the run's home, runs `agy`, and packs the store again when `agy` exits. The archive is checked the same way as Pi's sessions: relative paths only, no `..`, no absolute paths, no links, and the same size limits. Each returned store replaces the saved one as a whole, so a database journal from an older invocation never sits beside newer state. Docker has no copy of a remote goal's conversation, so a goal whose store compresses to more than 1.5 MiB fails with a message that the conversation has outgrown what remote steps can carry and the goal can't continue on a remote runtime; start a new goal to go on. When an invocation's store is not saved (it did not come back, came back empty or unchanged, or was rejected, for example as too large), the goal fails instead of queuing another attempt, which would hit the same failure. The saved store keeps the previous conversation and the input the invocation carried stays pending, so Continue resends it. The store is removed when the goal is deleted.
- **Boundaries.** ProPR stops a running invocation the way the runtime stops a step; the wrapper passes that stop to `agy` as Ctrl+C, so it ends its turn and saves the conversation before the store is packed. A stop that lands before `agy` does anything (while the Sprite or Machine is being prepared, during the clone or `.propr/setup.sh`, or before `agy` prints an event) ends the invocation as not started when its store comes back unchanged or not at all: the goal pauses, or resumes with your message, from its saved store, and the message stays pending. If `agy` did run and the store is missing or unusable, the goal fails as above.
- **Where a goal can continue.** A goal started on Docker keeps its conversation in the agent's configuration, so it continues on Docker. A goal started on Sprites or Fly Machines continues on the worker that holds its store, on Sprites or Fly Machines: switching it to Docker is refused, because Docker has no copy of the conversation.

The stream supplies live narration to goal details and `get_agent_activity`. A goal completes only when Antigravity marks it complete; a turn that ends without that mark is nudged to continue, and repeated unexplained stops fail the goal. The capability check requires the pinned CLI to expose `--print`, `--output-format`, `--conversation`, `--disable-slash-commands` and the built-in `/goal` command.

## Pi goals

Pi has no native goal command, so a Pi goal is a whole session that ProPR drives. The first run sends the objective and ProPR's delivery context as the first message of a new Pi session (`pi -p --mode json --session-id <id>`), under a session ID ProPR assigns. ProPR saves that ID as soon as Pi has written the prompt to its session file, so a run interrupted later still resumes the same conversation. Every later run reopens the exact saved session file with `--session <file>`, so the goal keeps its whole conversation, and sends the next message: the checkpoint acknowledgement, your correction, or a request to continue.

Pi's own agent directory is disposable and recreated for every run, so goal sessions are kept outside it. Each goal has its own directory under `/tmp/git-processor/pi-goal-sessions/<goal-id>` (set `PI_GOAL_SESSIONS_PATH` to move it), mounted into the run and passed as `--session-dir`. The directory and its session files are owner-only, before and after each run. The directory stays owned by the user ProPR runs as, so a goal whose run was killed can still be resumed or deleted. They are removed when the goal is deleted; a finished goal keeps them so that it can be continued. If a goal's saved session file is missing, the next run fails instead of continuing the goal with an empty conversation.

Checkpoints, model changes, pause and input take effect at a boundary. A checkpoint is declared at the end of a run, as for the other agents. When you pause, send input or change the model, ProPR stops the current run and later resumes the same session with your message or the new model. The capability check requires the pinned CLI's `pi --help` to list `-p`, `--mode`, `--session`, `--session-id`, `--session-dir` and `--no-session`, run offline with no credentials mounted.

Pi's RPC mode (`--mode rpc`, with steering and follow-up queues) could deliver corrections into a running Pi goal without stopping it. ProPR does not use it yet, so Pi corrections wait for the next boundary.

## Checkpoints and controls

For direct implementation, ProPR prepares the branch and opens the draft PR before agent execution. The agent edits the prepared worktree and requests checkpoints by ending its turn with JSON:

```json
{"checkpointReady":true,"message":"feat(example): implement the next coherent change","summary":"Describe the completed work."}
```

Optional `include` and `exclude` arrays select repository-relative files. ProPR validates, commits, pushes, and records the checkpoint, then resumes the conversation with acknowledgement. A rename reported by Git is one logical change: including either old or new path selects both, while excluding either leaves the whole rename out. Conflicting include and exclude choices on the same rename are rejected. If Git reports an unstaged move as a separate deletion and addition, list both paths to checkpoint both changes. The agent must leave Git operations and PR creation to ProPR.

## Continuing a finished goal

A goal that failed, completed or was cancelled can be continued from the goal console (**Continue goal**), with `propr goal continue`, or with MCP's `continue_goal`. You can add instructions or attachments, or continue without them, for example to retry after a provider error.

The goal reopens with the same agent, branch, draft PR and provider session. The agent first receives a message saying why the goal stopped (including the failure reason), followed by anything you added. Codex, Claude and Antigravity all switch their native goal back on, even if they had judged it complete.

If the pull request changed while the goal was stopped:

- **Merged:** the goal continues on a fresh branch from the base branch and opens a new draft PR, so already-merged commits are not proposed again.
- **Closed without merging:** the goal keeps its branch and opens a new draft PR.
- **Marked ready for review:** it is converted back to a draft, since goals publish to draft PRs.

An expired worktree is rebuilt from the remote branch. If the branch was deleted, the goal continues on a fresh branch. If the branch or PR cannot be prepared, the goal fails again with the reason, and you can continue it once more.

## Completion

ProPR publishes the final direct-implementation checkpoint and validates an **open draft PR on the saved goal branch against the expected base branch**. A provider saying it is finished, or reporting a different PR, cannot bypass this validation. Inspect goal details for checkpoint, input-delivery, and final PR evidence.

When validating a runtime upgrade, run a disposable goal through creation, activity, a checkpoint, operator input, pause/resume, cancellation, and successful final draft PR validation. Unit tests and CLI help probes alone do not establish that the authenticated integration works end to end.

## Next steps

- [Observability And Control](/docs/features/observability)
- [PR Comment Commands](/docs/features/pr-commands)
