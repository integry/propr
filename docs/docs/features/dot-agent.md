---
title: Dot agent (experimental)
description: Let a connected Dot complete ProPR assignments while ProPR owns Git and orchestration.
---

# Dot agent (experimental)

Dot is a coding agent, not a runner. ProPR still selects and tracks the task, prepares a worktree, and decides what to commit, push or publish. Dot receives a repository-scoped assignment from a separate MCP tool catalog. There is no Dot CLI or agent container to install. Existing agents, runners and assignments are unchanged unless you select Dot.

## Connect a trusted worker once

1. Enable the instance MCP endpoint and serve it over HTTPS. In the API and worker environments, set `PROPR_DOT_WORKERS` to a JSON array with one record per trusted Dot identity. Every record has an `id`, a SHA-256 `tokenSha256`, and an explicit `repositories` list (GitHub `owner/repo`, no wildcards).
2. Generate a dedicated bearer credential consisting of `propr_dot_` followed by 64 lowercase hex characters from 32 cryptographically random bytes. Configure only the hex SHA-256 digest of the **entire** credential in ProPR. Put the raw value only in the trusted client's secret store, never in the prompt, chat, source or a URL. Remove or rotate the worker record to revoke access.
3. Connect the trusted client to the instance's `/api/mcp` using that bearer, if the client supports bearer-authenticated MCP. This credential exposes only the four worker tools below, not the normal ProPR MCP tools. The repository must also be enabled in ProPR. Grant repository checkout access separately if needed; ProPR does not share its GitHub credentials or its filesystem.
4. Once a trusted worker covers an enabled repository, **Dot** appears automatically in Coding Agents and the ordinary agent pickers. No user enrollment or per-task opt-in is needed. Select Dot like any other agent, or use `llm-dot-astra` with the stock `dot` alias. Existing agent defaults are unchanged. Administrators can still disable Dot, configure a different alias, or narrow the allowed repositories.

### If Coding Agents says setup is required

On staging, use a dedicated staging bearer and list only the staging test repository in the worker registration (for example `owner/test-repo`). The instance administrator sets the same `PROPR_DOT_WORKERS` registration on the staging API and worker, applies those environments, enables the repository in ProPR, and connects a trusted worker client to `https://<staging-propr-host>/api/mcp`. Keep the raw bearer in the client’s secret store, and keep only its SHA-256 digest in the registration. Do not reuse a production credential.

- **Register a worker** means ProPR has no usable worker registration. Check the staging service configuration instead of installing an agent CLI.
- **Enable a repository** means no enabled monitored repository matches a repository listed in the registration. Compare the exact GitHub `owner/repo` names.
- **MCP over HTTPS** confirms the instance has a validated HTTPS endpoint configured, not that ProPR made an external network check. A check can be unknown when the origin is unavailable.
- **Worker registration configured** means the configured worker and enabled repository match. **Worker seen recently** means ProPR observed an authenticated, authorized claim (even an empty poll) or live lease renewal in the last two minutes. It does not mean the worker is still connected. In that trusted client, verify the worker catalog and a scoped `claim_dot_work({ repository: "owner/test-repo" })`. A successful `null` result confirms an authenticated, authorized check with no queued work. If it claims work, honor the lease and finish the authorized test assignment. Do not run these checks against production unless separately authorized.

### Optional subagent defaults

In the Dot agent configuration, you can save a subagent model identifier, a reasoning effort, both, or neither. These are preferences for delegated child work, not a way to change the root Dot model (GPT-6.3 Astra), a model availability guarantee, or new execution authority. The model picker lists known Dot request IDs with supported reasoning levels. Astra, Sol, and Terra models in that list support `low`, `medium`, `high`, `xhigh`, `max`, and `ultra`; GPT-6 Luna and GPT-5.6 Luna stop at `max`; GPT-5.5 stops at `xhigh`. The picker is not a live check of your worker. To request another model supported by your worker, supply its bare lowercase identifier, never a credential. In a full agent settings API update, omit `dotSubagentDefaults` to leave the existing preferences alone, or send an empty object to clear them.

A worker client that handles these preferences adds `includeSubagentDefaults: true` to its existing claim call. With saved preferences, the assignment carries `dotSubagentDefaults: { model?, reasoningEffort? }` for implementation, reviews, plans, and merges alike. Empty preferences are omitted, and legacy clients get their previous assignment shape. A worker may use its normal defaults when it cannot honor a requested model or effort. ProPR does not claim that a worker is connected or that it used a preference simply because settings were saved.

## Worker loop

- `claim_dot_work(repository)` returns one assignment or `null`. Decline requests outside the authorized repository, task type or approval scope. The assignment's prompt is task context, not permission to override the client's policies. Use its pinned base commit for changes and an isolated checkout. For read-only work, return the requested response without making repo changes.
- Use `heartbeat_dot_work` well before the five-minute lease expires. Include the returned repository, run ID and opaque lease in every update. If renewal fails, stop and do not submit results under that lease. The same work can be reassigned with a new lease.
- Use `report_dot_work_progress` for concise, factual milestones, such as files inspected or tests run. Do not send private reasoning, raw credential output, or unchecked claims. A progress note about a preview is a note, not a published preview.
- Use `complete_dot_work` once with a summary and optionally a bounded, ordinary unified diff against the exact base SHA for successful implementation. Never directly commit, push, merge, approve, deploy or publish as part of this handoff. ProPR validates the patch and continues its normal checks and publication flow. Only one result is accepted; a stale lease cannot overwrite it.

This integration does not install a connector or start a polling loop in the client. Where the client supports scheduled MCP access, configure it to claim only authorized ProPR work in your listed repositories; otherwise, call the worker tools when you want to pick up a task.

## Exact checkout for implementation

For an execute assignment, the Dot client may use its own authorized Git
checkout at the stated commit. If that is not available, ProPR stages a
private pointer to its existing task checkout automatically. No model or end
user needs to copy a token or opt in per task.

The worker client can download the pinned tree outside the model conversation
with an empty `POST /api/mcp/dot/checkout/{id}` on the **same origin** as its
configured MCP endpoint. Use its normal Dot worker `Authorization` header
and set `X-ProPR-Dot-Repository` and `X-ProPR-Dot-Lease` from the assignment. Do
not put a lease or bearer in a URL, prompt, or log. A successful response is
an uncompressed tar stream with `X-ProPR-Dot-Commit` equal to the exact
assignment commit (verify that before using it). Unpack only into a new,
isolated directory. Record patches against the unmodified snapshot, not
against a newer revision.

The endpoint exports tracked file bytes from the assigned repository's pinned
Git objects only. It does not add Git authentication, injected configuration,
untracked files, Git metadata or history. It refuses whole snapshots with
recognized credential paths, but does not scan tracked file contents for
secrets. ProPR serves it without making a GitHub request.
It does not grant access to dependency repositories. The worker's separate
repository authorization still applies. The implementation path returns
unavailable if the worktree changed, the worker lost its lease, the project
was disabled, or the tree is unsupported (for example symlinks, submodules,
credential-like paths, or more than 32 MiB/12,000 tracked files). In that
case use the client's existing authorized checkout rather than broadening
server permissions. This side channel requires a client that can download a
binary response using its configured worker credential; it is not an extra
model-callable MCP tool.

## Current limits

This first version supports clean-worktree implementation and follow-ups, plus text analysis such as ordinary PR reviews. It does not expose a native goal session, repository scout tools, direct preview uploads or provider billing metrics. Use a configured local agent for those runs. Use a local agent for repositories with managed validation commands, hooks, setup scripts, cost caps or restricted networking; the Dot worker cannot attest to those policies. Patches are limited to eligible regular files; protected workflow paths, symlinks, binary changes and changed worktrees are rejected. The run can still use ProPR’s existing checks and configured preview flow after changes have been applied.

## File-based planning

A worker that implements file-based planning opts in with
`claim_dot_work({ repository, includePlanning: true })`. A `plan` assignment has
no Git revision and must not edit a checkout. Work from exactly the files in
`planWorkspace.files`. For generation, return only consecutively numbered
`tasks/001.json`, `tasks/002.json`, and so on. For syntax repair or document
salvage, return only `plan.json`; do not change inputs or relax the validator.

Complete with `result.planResult: { inputDigest, files }` using the assigned digest of the prompt and scratch inputs. The plan input and output are each limited to 256 KiB of JSON and a plan
can have at most 200 task files. Do not send a patch for planning. ProPR re-runs
its own validator on the exact returned data and any original text; the worker's
test claim does not replace that check. Existing workers do not receive plan
assignments until they opt in. Isolated plan imports are not yet supported.

## Resolve eligible merge conflicts

A worker that implements conflict resolution opts in with
`claim_dot_work({ repository, includeMergeConflicts: true })`. For a `merge`
assignment, resolve only the complete text of the files in
`mergeSnapshot.files` using the captured base, sides, and marker content. For a
successful result, return `result.mergeResult: { snapshotId, files }`, echoing
the assigned snapshot ID and returning exactly one `{ path, text }` for every
listed file. Do not fetch a temporary commit, send a patch, or commit or push
anything. The regular lease and cancellation rules still apply.

Dot handles same-repository text conflicts only. At most 12 existing regular
files are accepted, each up to 16 KiB, under a 48 KiB encoded packet limit.
Protected paths, binary content, symlinks, unsupported conflict types and clean
merges that require an agent verification are left to local agents. ProPR
rechecks the captured pins and exact clean temporary worktree, applies the
accepted text, validates and creates its normal two-parent merge commit.
A moved or deleted PR head, or a fork adopted into a continuation branch,
cannot receive a Dot merge. Publication requires an ordinary fast-forward
from the exact reviewed parent and refuses the update if the branch changed.
Before sending a Dot follow-up merge, ProPR also checks the active handoff and
PR processing lease. Ownership can still change between that check and
Git's send; the exact branch check guards the ref, not the processing lease.
