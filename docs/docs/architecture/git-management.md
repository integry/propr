---
sidebar_position: 6
---

# Git Management

ProPR uses git worktrees and deterministic branch handling so agent runs can happen safely and concurrently. This page explains the model at a high level. See [Git Runtime Reference](./git-runtime.md) for commands, configuration, and troubleshooting.

## Responsibilities

The repository manager (`packages/core/src/git/repoManager.ts`) handles:

- Repository clone and update operations
- Worktree creation and cleanup
- Branch name generation
- Branch push operations
- GitHub App authentication for private repositories
- Retry behavior around transient git failures

Agents should not own these operations. They edit files in the prepared workspace; ProPR handles the surrounding git workflow.

## Repository Clones

Each repository is cloned once and then reused for future work. Reusing clones avoids repeated full network fetches and gives workers a stable base for creating task-specific worktrees.

For large repositories, set `GIT_SHALLOW_CLONE_DEPTH` to clone with `--depth=N`, which reduces disk and network cost. Confirm that the chosen depth still supports your branch and merge workflows before enabling it.

## Worktrees

Worktrees let one repository clone support multiple independent working directories. ProPR creates a separate worktree for each task so concurrent jobs do not share the same checkout.

Worktree directories are named so a run can be identified on disk:

```text
issue-<id>-<timestamp>-<model>-<rand>
```

This matters when:

- Multiple issues are processed at once
- Multiple agents or models are compared
- PR follow-up work is queued while other tasks are running
- A failed task needs inspection without blocking new work

## Branch Management

Branches are generated with task and model information so the result can be traced back to the run that produced it. The format is:

```text
<issueId>/<model>-<sanitized-title>-<YYYYMMDD-HHMM>-<rand>
```

For example:

```text
142/claude-opus-5-5-fix-empty-state-20260612-0915-a3f
```

The name combines:

- The issue, PR, plan, or task identifier
- The model identifier
- A sanitized title or short description
- A timestamp and random suffix for collision resistance

## Repository-Specific Defaults

Repositories can use different default branches. ProPR resolves branch settings in this order:

1. Repository-specific configuration (Web UI, or the `GIT_DEFAULT_BRANCH_<OWNER>_<REPO>` environment variable)
2. Repository provider default (GitHub API, then the clone's remote `HEAD`)
3. Global fallback branch (`GIT_FALLBACK_BRANCH`, default `main`), then common names such as `master` and `develop` that exist on the remote

Planner Studio and issue automation should use the configured repository entry rather than asking each user to type branch names manually.

## Authentication

Git operations use GitHub App installation access rather than personal credentials for repository access. That keeps repository permissions scoped to the app installation and allows private repositories to be processed consistently.

## Reverts

Reverting a ProPR-created PR runs as a signed system task rather than a direct git command. The revert request is signed with `SYSTEM_TASK_SECRET` and expires after `SYSTEM_TASK_TOKEN_MAX_AGE_MS` (default two hours). Before reverting, the worker verifies that the signed PR head ref **and** head SHA still match the live PR, so a revert cannot apply to a branch that changed after the request was issued.

## Push Salvage

Every job that pushes from a worktree (implementation, PR follow-up, `/fix`, ultrafix cycles, merge-conflict resolution) treats the final push as the last chance to keep the agent's commits: after the job the worktree is removed. If the push fails, the worker runs a salvage ladder before cleanup, inside the same job, so the PR worktree lock is still held while it runs and the success path is untouched:

1. Retry the push once with a refreshed installation token.
2. Push the same `HEAD` to `refs/propr/rescue/<taskId>--<timestamp>` on the same remote; the UTC creation time in the name is what retention is measured from.
3. Write a `git bundle` of `HEAD` (only commits the remote-tracking refs lack, or the full history when there is no usable boundary) to `<DATA_DIR>/rescue/<owner>/<repo>/<taskId>.bundle`.
4. Keep the worktree: record the retention in `PUSH_RESCUE_WORKTREE_RECORD_DIR`, outside the checkout (which `cleanupWorktree` and the daemon's idle worktree sweep honour regardless of `WORKTREE_RETENTION_STRATEGY`; the informational `.retention-info.json` written into the worktree is never trusted, since repository contents could forge it) and detach its `HEAD` so the branch can be checked out by the next job.

The original git error is classified as `push_protection` (with GitHub's unblock URL), `ruleset_or_branch_protection`, `non_fast_forward`, `auth`, `network` or `unknown`. The rung and diagnosis are written to the task timeline and to the `pushFailure` metadata of the task's `failed` history entry, which the task detail view, `propr task get` and the GitHub failure comment render together with the recovery command.

Rescue refs are outside `refs/heads`: GitHub does not list them as branches, the clone fetch refspec does not fetch them, merge-conflict detection ignores pushes to them, and worktree creation refuses them as a task branch. The daemon prunes refs and bundles older than `PUSH_RESCUE_RETENTION_DAYS` (default 14). Recovery steps are in [Troubleshooting → A Push Was Rejected](../operations/troubleshooting.md#a-push-was-rejected).

## Cleanup

Workers clean up task worktrees when they are no longer needed. Operators should still monitor disk usage because repository clones, worktrees, logs, and build artifacts can grow over time.

For troubleshooting and maintenance commands, see [Git Runtime Reference](./git-runtime.md).

### Worktree attempt authority (prerequisite, not enabled)

The shared repository storage lifecycle is a reader lease, not an exclusive producer/remover lock. Existing cleanup therefore still protects an entire repository when active task, goal, remote or handoff evidence cannot identify its exact physical checkout. Neither task IDs nor logical upstream names prove filesystem ownership; no existing task is marked exactly covered by migration.

The additive `worktree_authority_*` tables and internal `worktreeAttemptAuthority` API establish durable, transactional reservations for a future audited lifecycle integration. A trusted producer registers its immutable runtime operation before touching a checkout, then reserves each actual `owner/repository/worktree` path before creation, reuse or mutation. All authority operations require a root database connection: nested database transactions/savepoints cannot acknowledge durable ownership before the outer commit. Nested workflow use keeps the same generated fence; one owner may reserve multiple paths, including physical forks. One path has only one owner. Unknown coverage protects the whole namespace, and a remover claim conflicts with both unknown owners and exact path pins. The reservation transaction also requires an audited database inventory verifier; missing or legacy coverage must block it. No default verifier exists. A remover claim is **not** deletion authorization. All existing Git disposal, salvage, retention, remote, Docker and liveness checks remain required.

The namespace deliberately conflates the same relative path across hosts and ASCII case variants instead of guessing that different host roots or mount aliases are independent. Path validation refuses noncanonical roots, aliases, outside paths and non-directory existing components. This is a conservative prerequisite, not proof of mount namespace identity or a filesystem lock. A future integration must establish authoritative physical root mapping (including bind aliases), ensure path components cannot change during use, and transactionally synchronize registration with any legacy admission path before narrowing the existing repository fallback.

Only an audited caller that can account for every active host/runtime/goal/handoff user may mark coverage exact. Missing registration stays legacy/unknown to existing cleanup. A verified irreversible-stop receipt for the exact operation fences retirement or explicit transfer to a successor; no time-to-live, heartbeat or task result permits releasing a pin. Tombstones survive restart and reject stale releases/reused runtime IDs. There is deliberately no production stop verifier or cleanup caller in this stage. Integration must audit every creator, nested workflow, handoff, retry, cancellation, crash recovery and remover before enabling more selective cleanup. No dirty-worktree expiration or other disposal policy changes accompany these primitives.

The staged ordinary issue creator `createReservedWorktreeForIssue` is a distinct, explicit entry point. It computes the same branch and checkout name as the legacy creator, commits the path reservation under the supplied attempt fence before entering clone preparation, refuses an existing directory or Git registration without cleanup, revalidates the fence after preparation, and creates the checkout directory exclusively before attaching it with Git. It does not release a pin even if creation fails, or if only an empty directory remains. No worker calls this entry point yet; it has no environment activation flag or fallback to the legacy creator. Replacement/reused branches are deliberately excluded.

The future durable issue worker must obtain that fence from the exact admitted `DispatchOwnership` (dispatch generation, execution job and claim token), under an authoritative ownership check, not from task IDs, latest history, branch names or guessed checkout paths. The current issue workflow's `finishRuntime()` records agent stop evidence but does not establish that all host operations, periodic file polling, final PR validation, copyback, cancellation/handoff and replacement users have finished. Final validation also only receives a returned `WorktreeInfo`, so a creator or later operation that throws can lose the local path handle. The job-end and sweep removers now consume a conservative exclusion (below), but those producer boundaries still lack complete stop proof; the staged creator is not activated and the repository-wide fallback remains unchanged. The shared storage root must already be canonical, and future activation must establish that another namespace cannot alias or replace its components during checkout creation.

The next staged boundary is the actual durable child processor. Its explicit internal fourth argument (no production caller, environment or persisted job flag) enrolls only an ordinary issue execution after the effects-admission CAS, using its current exact dispatch generation, child job ID, claim token and process identity. Registration and exact current ordinary-child verification (including the ledger’s handoff marker) share the SQLite authority transaction; the stored runtime identity is a domain-separated fingerprint, not the claim token. The issued proof is opaque and bound to the exact persisted generation and root connection, not a caller verifier callback. Each path reservation revalidates that same admitted child and task binding; the durable-issue owner namespace refuses unverified generic reservation, exact-coverage assertions, generic transfers to/from staged owners and generic retirement until audited host/runtime stop authority exists. Generic operations snapshot immutable fence and path arguments before awaiting transactions, and stop verifiers receive separate frozen identity copies. The worker passes the handle through its in-memory lifecycle; clone preparation, checkout creation, agent and postprocessing boundaries check ownership. Unsupported replacement, publication-only, retry-handoff (including an authoritative ledger handoff with ordinary-looking payload), plugin (including plugin-origin `requestedBy`) and goal children refuse the staged route rather than fall back. The default worker is unchanged.

The staged lifecycle deliberately skips its own job-end worktree cleanup, including publication deferral, suppresses automatic provider-replacement preparation and dispatch (which could detach the retained branch), and retains authority through success, failure, delay, remote uncertainty, crash and restart. Durable interrupted-child reconciliation retains existing work; independent infrastructure-replacement and branch-release paths still require authority integration. Neither runtime-stop receipts, task completion, queue acknowledgment nor process death alone prove all host path and copyback users have stopped. Periodic file polling drains for staged runs; even that is not complete stop proof. No retirement or exact-coverage assertion is wired. The job-end and sweep removers now honor authority exclusions as described below, but other producers and branch-release paths need integration, and the repository-wide fallback is unchanged. This internal stage must not be enabled until complete inventory and a verified stop/recovery protocol are integrated. No release, retention policy change or cleanup enablement is implied.

Legacy job-end cleanup and idle/direct removal now take a conservative durable **removal exclusion** for the canonical checkout coordinate before mutation. This exclusion is not a complete-inventory assertion or deletion authorization: all existing legacy repository/goal/handoff/remote/mount checks, both fresh liveness snapshots, Git proofs and non-force removal still apply. The same scope fences retention/fallback branch detaches, which require an actual linked checkout with matching private Git directory, common-directory registration and backpointer rather than an enclosing or standalone separate-Git-directory repository; a staged producer cannot begin or reserve against a live removal exclusion, and a remover cannot claim an existing registered path or unknown registered owner. Missing schema, database/identity uncertainty and invalid paths retain checkout and branch. Uninstrumented legacy producers still do not reserve, so their existing fallback is not narrowed and staged dispatch remains unactivated. Other branch-release paths outside these two callers still need the same audit.

The local removal scope is retired only after its exact awaited operation exits with no uncertain Git effects, through the matching durable fence. Partial/interrupted removal, lost authority, ambiguous command completion or a failed retirement write retain the exclusion for recovery; no TTL, heartbeat or timeout clears it. An operator must establish that the exact remover and its host subprocesses have stopped and reconcile any interrupted-removal diagnostic before releasing an abandoned exclusion. A later sweep cannot treat the diagnostic or mere elapsed time as permission.

The next smallest producer-release milestone is local Docker bind-mode only. Store the immutable daemon identity and full container ID for each admitted launch against the exact attempt, not the container name or most recent task history. Fence new launches, await the handle's actual exit and inspect that exact ID on the same daemon; an absent name or nonterminal/unknown inspect is not enough. After all launch/stop callbacks and local host work (including file polling, credentials, postprocessing/final-validation and any retained result/copyback users) have settled, a fenced terminal receipt can authorize exact release. Crash recovery additionally needs positive process/launch inventory proof of no further host users. Clone-mode and remote runtimes require separate copyback and remote-stop evidence; no unsupported remote absence inference may release a pin.

For the disabled staged ordinary issue path, a further local-Docker **observation**, not a worktree release receipt, can now be committed alongside the successful terminal child CAS. It covers only a single primary writable bind provider on the built-in Docker admission runner: physical admission must return a full immutable ID, the default Docker client's direct Unix socket identity and daemon ID must remain consistent before create, while that exact container is in its created state with the actual expected writable checkout source/destination bind (only a separate read-only ancestor-source mount such as the shared Git root, and the exact read-only .git overlay, may overlap its source), and after the executor has returned an integer exit status, drained callbacks and released physical admission. All daemon-facing observation commands explicitly pin the resolved Unix endpoint instead of relying on the mutable default context. A successful full-ID inventory query must confirm absence; a name lookup, unrecognized context, remote transport, legacy or extra launch, incomplete result, or daemon/DB error is insufficient. The staged provider wrapper awaits transport, stop watchers and credential completion, and audited host worktree creation, preparation, final validation and file-poll boundaries are tracked and drained before the processor returns. Its async launch scope seals tracked later provider/Docker/host starts and rechecks the exact durable owner before physical create/start. The observation transaction verifies the exact admitted claim, bound task, sole reserved path and terminal runtime evidence; the receipt binds the dispatch generation, job, owner generation, actual container checkout destination and immutable runtime ID without a raw claim token. Unknown-coverage and path pins remain unchanged even after this transaction. It is not crash recovery, proof that every independent host callback or legacy producer is instrumented, or proof of a remote/forwarded socket's underlying host storage topology. No staged production activation, path retirement, exact-coverage assertion, or repository-wide fallback narrowing is introduced.

For the standard Linux Compose topology a staged local stop may additionally record a **physical worker storage observation**. This narrower positive observation never relies on a container name, hostname, a guessed host path, or a forwarded Unix socket alone. The worker's own bounded kernel mount inventory must corroborate its full Docker ID in all three container file bind roots (hostname, hosts, resolver), together with any full Docker cgroup ID and its mount namespace. If no full cgroup ID is available, all cgroup paths must be exactly the private namespace root; unknown/truncated non-root paths are insufficient. On the *same explicitly pinned daemon* the exact immutable running worker ID must have a worker service role, the exact writable direct Docker socket bind, and one unambiguous writable private Git-processor bind at the configured canonical root; the kernel's actual socket/Git-root mount IDs, device and source roots must agree and no nested kernel storage mounts or competing reported source/destination overlaps may exist. The agent's already-proven actual writable checkout bind must be within that same worker storage mapping. Ordinary checkout and clone coordinates, bounded regular reciprocal linked Git registration/backpointer/commondir within the expected clone without Git discovery, canonical paths and device/inode identities for the storage root, checkout and Git admin files are rechecked while the exact agent container is still created, after verified immutable-ID absence, and again after the host processor has returned and sealed its tracked launch/host scope. Missing full kernel identity, mismatched worker ID/mounts, unknown or forwarded socket topology, remote/clone/legacy paths, changed filesystem identity or unreadable inventories leave only the weaker stop observation, never physical evidence. The optional storage observation is committed in the same terminal SQLite transaction; neither observation retires the owner or changes coverage.

**Remaining activation gates:** Docker mount inspection supplies the agent's actual host source path but not its backing host inode. The worker's kernel bind/inode evidence corroborates the standard same-daemon mapping, not remote namespace/host alias equality in every topology or the absence of an independent daemon-host overmount/remap. A trusted direct host/agent inode witness or an independently enforced fixed mount topology is still required for irreversible release. Independent host-side producers are not yet all fenced. In particular infrastructure task replacement can find and release a retained checkout by repository/branch (src/taskReplacement/index.ts), and followup handoff operator/resume/recovery still call branch-detach/release helpers separately from the audited job-end/sweep removal exclusion. Presence of an exact container/path and local host processor drain does not prove those independent actors cannot obtain or use the path later. Their admission and branch-release boundaries need the same durable owner/path exclusion and exact stop/transfer protocol (including crash recovery), and the complete current-path actor inventory must be authoritative before a staged owner can retire or repository-wide fallback can narrow. Standard-topology mapping evidence makes these explicit storage-topology and host-actor gates rather than a guessed daemon/storage alias. The staged entry remains disabled, the owner and pin remain active even after positive physical evidence, and no removal authorization or dirty/unpublished/salvage safety change is implied. Eventual acceptance must use a disposable two-task same-repository fixture on the same image, prove a completed clean checkout is removable while the other task remains live, and preserve dirty, unpublished and salvage controls; that positive removal is deliberately not enabled or claimed by this stage.
