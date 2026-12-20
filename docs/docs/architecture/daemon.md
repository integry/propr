---
sidebar_position: 2
sidebar_label: "Daemon Architecture"
title: "Daemon architecture and GitHub event intake"
description: "Learn how the ProPR daemon detects eligible GitHub work, filters events, prevents duplicates, and queues jobs."
---

# Daemon Architecture

The daemon detects eligible issues and pull request events, then enqueues jobs for workers. It is responsible for intake, filtering, deduplication, and queue handoff. Workers perform the actual repository setup, agent execution, and pull request finalization.

Runtime settings, reset mode, monitoring, and error handling live in the [Runtime Reference](#runtime-reference) at the end of this page.

## Core Responsibilities

The daemon handles:

- Monitoring configured repositories
- Detecting eligible issues or events
- Resolving processing labels
- Avoiding duplicate work
- Creating queue jobs
- Recording intake state

It should stay lightweight. The daemon decides what should be processed; workers decide how to process it.

## Intake Flow

<div className="propr-flow" aria-label="Daemon intake algorithm">
  <div className="propr-flow__stack">
    <div className="propr-flow__node"><span className="propr-flow__title">Poll or receive repository signal</span></div>
    <div className="propr-flow__connector">↓</div>
    <div className="propr-flow__node"><span className="propr-flow__title">Find eligible issues or PR events</span></div>
    <div className="propr-flow__connector">↓</div>
    <div className="propr-flow__node"><span className="propr-flow__title">Resolve trigger labels and repository config</span></div>
    <div className="propr-flow__connector">↓</div>
    <div className="propr-flow__node"><span className="propr-flow__title">Skip work already processing or completed</span></div>
    <div className="propr-flow__connector">↓</div>
    <div className="propr-flow__node"><span className="propr-flow__title">Create queue jobs</span></div>
    <div className="propr-flow__connector">↓</div>
    <div className="propr-flow__node"><span className="propr-flow__title">Workers pick up jobs</span></div>
  </div>
</div>

## Intake Modes

The daemon supports three intake modes, selected by `GITHUB_EVENT_INTAKE_MODE`, and runs in exactly one of them — they are mutually exclusive:

- **Routing WebSocket** (`routing_websocket`, default): the daemon opens an outbound WebSocket to the hosted ProPR App's routing service and receives events as they happen. No inbound endpoint, no GitHub App of your own, and no webhook secret are required, and latency is near-immediate. The daemon declares which deliveries it can act on (its monitored repositories and the CI/push states its handlers read), so the relay can drop the rest before forwarding them; see [Delivery Interest](../operations/propr-connect.md#delivery-interest).
- **Polling** (`polling`): the daemon queries the GitHub API on an interval (`POLLING_INTERVAL_MS`, default `60000`) for open issues with processing labels and for PR events.
- **Direct webhook** (`direct_webhook`): GitHub delivers events to your own App's public `POST /webhook` endpoint on the dashboard API service (port 4000), verified against `GH_WEBHOOK_SECRET`, and forwarded into the same intake path. This removes polling pressure and latency, but it does not poll for unseen deliveries. If an authorized processing-label delivery reaches the receiver during a known GitHub installation API pause, ProPR keeps a reference and rechecks the current issue after the pause. It does not replay the old payload. Each recovery pass checks at most five due issues by number, without searching repository issue lists. Recovery requires a still-eligible, unambiguous original label application; same-second relabels are not guessed. Inconclusive checks go behind other due work, and unresolved references expire 30 days after the pause.

The intake mode is independent of how the backend authenticates to GitHub (`GH_AUTH_MODE`); see [GitHub Authentication](../operations/github-auth.md). `GH_WEBHOOK_SECRET` is required only for `direct_webhook` and is not used by `routing_websocket` or `polling`.

> **Migration:** the legacy boolean `ENABLE_GITHUB_WEBHOOKS` is **deprecated** and no longer selects an intake mode. If it is still set, the daemon logs a deprecation warning at startup and ignores it. Use `GITHUB_EVENT_INTAKE_MODE` (`routing_websocket`, `polling`, or `direct_webhook`) instead; leaving it unset resolves to `routing_websocket`.

Each intake event receives a correlation ID so the resulting queue job, worker logs, and task record can be traced back to the original GitHub event.

## Repository Monitoring

The daemon monitors repositories configured through deployment defaults and the Web UI. The Web UI is the source of truth for normal repository management.

The daemon checks:

- Open issues with primary processing labels
- PR comments that should trigger follow-up work
- State labels that show whether work is already running or complete

### PR comment polling

In polling mode, the daemon normally checks two repository-wide GitHub comment feeds: [conversation comments](https://docs.github.com/en/rest/issues/comments#list-issue-comments-for-a-repository) and [inline review comments](https://docs.github.com/en/rest/pulls/comments#list-review-comments-in-a-repository). Both use a time cursor with a two-minute overlap. An item in either feed is only a signal to check its currently open PR. For that PR, the daemon still revalidates both complete histories with ETags and applies its existing author, receipt, edit, assignment, and queue rules. It never uses the feed to execute comments or follows a URL in a comment entry.

Redis retains the per-repository cursor, open-PR change fingerprints, and PR numbers deferred for retry across restarts. It does not store GitHub comment bodies as part of this polling state. A new, reopened, or changed PR and a PR with deferred intake are checked even if the feeds show nothing. A failed or interrupted scan cannot advance the cursor. A first scan, expired or missing state, and routine reconciliation every 15 minutes check all open PRs; this also covers deletions and changes that the feeds do not represent. An unsupported or unrecognized feed falls back to authenticated conditional history polling. Transient errors, permission denials, and rate limits do not trigger a sudden full scan. An aggregate-only failure defers comment discovery without interrupting issue-handoff and Ultrafix recovery, unless the active GitHub cooldown also pauses that work.

On a steady-state repository with no comment or PR changes, comment retrieval now needs one page per feed rather than two history requests per PR. A burst can require more pages and history checks for the PRs it touches. Debug logs report the poll mode, feed pages, and reconciled and deferred PR counts; the GitHub request budget monitor records REST route usage. Webhook and Routing WebSocket intake and non-comment polling are unchanged.

## Label Detection

Primary labels decide whether an issue should be processed. Examples include:

```text
AI
propr
```

State labels are derived from the trigger label and are environment-overridable. With the default `AI` trigger:

```text
AI-processing
AI-waiting
AI-done
AI-failed-*   # e.g. AI-failed-post-processing, set when a phase fails
```

Model labels route work to configured models; the worker's dispatch step resolves them. They are matched against `MODEL_LABEL_PATTERN` (default `^llm-(.+)$`):

```text
llm-claude-opus5
llm-codex-gpt56-sol
llm-antigravity-hydrogen
llm-antigravity-opus55
```

Antigravity uses one catalog entry and base label per model. Configure reasoning effort separately through a per-model override in AI Agents, a `level-low` / `level-medium` / `level-high` issue label, or the system reasoning preference. Explicit run / label selections take precedence over per-model overrides; without either, the closest supported effort to the system preference is used. Gemini 4 Carbon and Claude support low / medium / high, and Hydrogen, Neon and Helium also support extra high, and GPT-OSS uses medium.

If an issue carries a trigger label but no model label, ProPR uses the default configured agent and its model. The exact model labels available in a deployment come from AI Agents in the Web UI.

Reasoning level labels override the global `model_reasoning_level` setting for one issue. They match `level-low`, `level-medium`, `level-high`, `level-xhigh`, `level-max`, `level-ultra`, `level-ultracode`, or `level-auto`, case-insensitively. If multiple valid reasoning labels are present on the same item, ProPR chooses the highest-priority level in this order: `ultracode`, `ultra`, `max`, `xhigh`, `high`, `medium`, `low`, `auto`; additional valid reasoning labels are logged as a warning. For PR follow-ups, a reasoning label directly on the PR takes precedence over any reasoning label on its linked issue. Reasoning labels do not expand the job matrix, so an issue with multiple `base-*` or `llm-*` labels still creates the same number of jobs, with the selected reasoning level stamped onto each child job.

## Job Creation

When the daemon finds an eligible issue, it creates one parent `processGitHubIssue` job in Redis containing the repository owner/name, issue number, triggering label, triggering user, and correlation metadata. The parent job ID is deterministic:

```text
issue-<owner>-<repo>-<number>
```

A worker runs the parent job as a dispatcher: it reads the issue's current labels, resolves the `base-*` and `llm-*` labels and any reasoning level override, and enqueues one child job per base branch × model so each result can be tracked independently. Child jobs also get deterministic IDs:

```text
issue-<owner>-<repo>-<number>-<agent>-<model>-<base-branch>
```

## Deduplication

Deterministic job IDs are the primary deduplication mechanism: enqueueing the same issue, or the same issue/agent/model/base combination, again is a no-op while the original job exists. The daemon also checks state labels and task state before enqueueing, which prevents repeated processing when polling sees the same issue across multiple cycles, or when a webhook event arrives for an issue that is already being processed.

## Relationship To Workers

The daemon is an intake service. Workers are execution services. Keeping those roles separate makes it easier to scale worker capacity without changing GitHub polling behavior.

## Runtime Reference

### Configuration

Common settings:

```bash
# Repository monitoring
POLLING_INTERVAL_MS=60000

# Label configuration
MODEL_LABEL_PATTERN=^llm-(.+)$


# Event intake mode: routing_websocket (default), polling, or direct_webhook.
# GH_WEBHOOK_SECRET applies only to direct_webhook (your own GitHub App).
GITHUB_EVENT_INTAKE_MODE=routing_websocket
# GH_WEBHOOK_SECRET=your-webhook-secret

# GitHub authentication
GH_APP_ID=your_app_id
GH_PRIVATE_KEY_PATH=/app/config/app.pem
GH_INSTALLATION_ID=your_installation_id

# Redis connection
REDIS_HOST=redis
REDIS_PORT=6379
```

Repository, label, branch, and agent settings should normally be managed in the Web UI after install.

### Commands

Source or direct local runs can start the daemon with npm scripts:

```bash
npm run daemon
npm run daemon:dev
npm run daemon:reset
npm run daemon:reset:dev
```

Image-based installs start the daemon container through the launcher.

### Reset Mode

Reset mode (`npm run daemon:reset`, or `daemon:reset:dev` with debug logging) is a development and recovery tool. It can clear queue state and remove processing labels so stuck work can be retried.

Use reset mode carefully in shared environments because it can affect active work. Prefer targeted recovery from the Web UI when available.

### Error Handling

Common daemon failures:

- GitHub API rate limits
- GitHub App permission errors
- Webhook signature verification failures (`GH_WEBHOOK_SECRET` mismatch)
- Redis connection failures
- Invalid repository configuration
- Invalid or unavailable model labels

The daemon should log enough context to identify the repository, issue or PR, trigger label, and correlation ID.

### Performance

Important tuning knobs:

- Event intake mode (see [Intake Modes](#intake-modes))
- Polling interval (`polling` mode)
- Number of monitored repositories
- GitHub API rate limits
- Queue depth
- Worker capacity

Shorter polling intervals increase responsiveness but use more GitHub API capacity. Event-driven intake (`routing_websocket` by default, or `direct_webhook`) avoids polling pressure entirely by receiving events as they happen.

### Monitoring

Watch:

- Intake rate
- Queue depth
- Duplicate-skip count
- GitHub API failures
- Redis connection failures
- Time from eligible issue to queued job

These signals help separate intake problems from worker execution problems.

### Best Practices

1. Keep repository configuration in the Web UI where possible.
2. Use clear primary labels for human-triggered automation.
3. Keep model labels aligned with configured AI Agents.
4. Prefer event-driven intake for low-latency processing. Reserve `polling` for environments that cannot receive events, and avoid aggressive polling intervals unless the GitHub API budget supports it.
5. Treat reset mode as a deliberate recovery action.
