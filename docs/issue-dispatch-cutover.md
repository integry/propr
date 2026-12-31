# Switching issue dispatch ownership

The additive migration starts every instance in **legacy** mode. Installing or
restarting this build does not enable durable dispatch. These instructions
switch dispatch protocol, not application/database versions. Neither activation
nor rollback resumes a queue, stops a runner, removes a job, rewrites an old
plan/submission, or discards receipts. Do not downgrade SQLite migrations or
restore an older SQLite snapshot against current Redis/GitHub state.

## Inspect without changing anything

From a checkout of the **deployed revision** with its pinned dependencies, run
the following with the deployment's actual SQLite and Redis connection values.
The four variables are required deliberately: a different Redis namespace with
no jobs is not evidence that the production queue is empty. Mount the actual
SQLite file (including its WAL), not a copy, into this operator environment.
Example values below are placeholders; the command won't create a missing DB.
The script does not read a .env file automatically.

```sh
export DB_FILENAME=/absolute/path/to/actual/propr.sqlite
export REDIS_HOST=actual-redis-host
export REDIS_PORT=6379
export GITHUB_ISSUE_QUEUE_NAME=github-issue-processor
./node_modules/.bin/tsx scripts/issue-dispatch-cutover.ts status
```

Status opens SQLite read-only and lists the protocol, observed queue pause, live
legacy jobs (including orphan children and undecodable payloads), versioned
deliveries, local legacy submissions/processing plans/tasks, and durable
slots/attempts/jobs/outstanding refusal reports. The SQL snapshot is consistent;
Redis observations are not atomic with it. When multiple types of live Redis
work exist, the blocking inventory reports legacy first. Terminal Redis job
retention is allowed. No application services, migrations or sweepers are run.

## Fencing and activation

1. Hold an exclusive deployment/maintenance lock across the **whole** procedure.
   Stop new admissions at all sources: API/webhooks, plugin endpoints, pollers,
   schedulers, task/plan submissions and operators. Disable automatic restart,
   autoscaling, cron, sidecars and other deploy automation. Record ingress while
   it is disabled so genuine new requests can be replayed after the change.
2. With the current protocol still in place, let its workers finish existing
   parents, children, delayed jobs, follow-ups and retries. Reconcile *each*
   local executor and external runner (including disconnected remotes) against
   its task, provider execution ID and definitive exit/stop result. Check
   active GitHub label/issue occurrences, queued-but-unbound submissions, and
   any unlinked processing plan or owed legacy follow-up retry. An owed retry can
   exist without a Redis job after a comment/trigger publication was interrupted.
   Reconcile it using the legacy follow-up and trigger recovery paths before
   switching protocols. A missing job, PID from another boot, elapsed
   lease, HTTP timeout, stale task state, or an unreachable runner is not an
   exit result. Do not continue if a still-running remote cannot be ruled out.
3. Globally pause the **same BullMQ issue queue** with your deployment's BullMQ
   administration tooling. Issue queue pause may delay other job types on that
   shared queue. Stop all app/worker processes, including workers that can
   publish children. Prove older binaries cannot reconnect (for example via
   deployment fencing and revoked access). Keep them fenced and the queue
   paused through the switch. Redis pause stops new claims, not processes or
   publications. A mere SQLite mode marker or queue pause is not a fence for an
   old executable.
4. Re-run status. Resolve conflicting records **in the owning protocol**, not
   by deleting rows, jobs or containers to make a check green. If a normal
   drain needs the queue, abort the attempt in its original mode, resume only
   the original version, drain, then repeat the fence and pause. Do not treat
   an unknown outcome as a successful drain.
5. Under that same lock, after both attestations are true:
   ```sh
   ./node_modules/.bin/tsx scripts/issue-dispatch-cutover.ts activate --all-instances-stopped --all-executions-reconciled
   ```
   Require an exit code of zero with `activated`. Checks run before entering
   `transition`, and again before committing `durable`. A process interruption
   can leave the marker in `transition`, which accepts neither protocol. Inspect
   again under the same fence. Rerun `activate` to finish or use `abort` (below)
   to return to legacy. Do not bypass conflicting evidence in a transition.
6. Confirm status now reports `durable` and the queue is still paused. Start
   only the compatible binaries; check readiness, then explicitly resume the
   queue and reopen intake. Re-deliver only genuinely new/recorded ingress,
   not old trigger labels as if they were fresh. Keep historical receipts.

## Roll back dispatch protocol

Drain **in durable mode** before stopping the fleet, following steps 1–4 above.
A refused attempt is not drained until its pending report is settled. A saved
retry, delayed job, orphan attempt, occupied slot or running claim blocks the
switch even if Redis says it is empty. Reconcile any active trigger occurrences
before reenabling a legacy detector, which cannot use the versioned receipts.
A deliberately parked plan with an unchanged durable receipt and terminal task
history appears under `legacyWork.parkedPlans`. It does not block rollback, but
rollback neither clears its blocker nor restarts it. Resolve its active trigger
with the other parked work before reopening intake.
Use the compatible current binary in legacy mode; do not casually replace it
with a binary that does not understand the additive schema.

```sh
# Only from durable:
./node_modules/.bin/tsx scripts/issue-dispatch-cutover.ts rollback --all-instances-stopped --all-executions-reconciled
# Only to abandon an unfinished activation from transition:
./node_modules/.bin/tsx scripts/issue-dispatch-cutover.ts abort --all-instances-stopped --all-executions-reconciled
```

Verify `legacy_restored` and read back `legacy` **before** starting the selected
version, resuming the still-paused queue and reopening intake. Every blocker or
missing required table yields a nonzero exit; no force-release option exists.

## Investigating a held claim

Status shows the exact dispatch/job, task/run key, state, reason, process identity
where available, and whether the runtime start/stop checkpoints were saved.
A null effects checkpoint permits claim-token revocation before effects. Once
effects may have started, a restart can proceed only on positive evidence.
If a preflight withdrawal throws after it may have created or cancelled a
task, its exact no-launch exit receipt permits only task reconciliation.
Restoring the trigger cannot cause that old child to run.
If a verified terminal child or completed withdrawal cannot persist its final
SQLite write, the same executor retries that exact write from a bounded
in-memory receipt. It does not rerun the child or the withdrawal. A graceful
shutdown drains active jobs and retries these receipts before exit. Allow
enough stop time for this to finish. A shutdown signal is not proof of exit:
unverified runtime stops and failed writes stay held. Another worker cannot
use these receipts, so after a restart the usual stop-evidence rules apply.

The automatic sweeper can prove a previous Linux worker exited only inside
the same boot and PID namespace. A replacement Docker container normally
has a different PID namespace, even on the same host, so that case needs
operator evidence. A different host, old schema row, unreachable
provider or lost exit result remains held. A child also needs an exact
no-launch or stop receipt for its runtime. The sweeper can finalize a proven
child and retain its existing task outcome and worktree; it does not rerun
that child. A proven interrupted parent can replay idempotent label/matrix
work. If it had begun a follow-up POST, it reads back the uniquely marked
comment and cannot resend it merely because the comment is absent.

When automatic evidence cannot be obtained, keep the same exclusive
maintenance fence described above. With the queue paused, positively confirm
the exact old worker **cannot run again**, each corresponding runtime/provider
is terminal, and external side effects (task publication, branch/PR and
follow-up comment) have been reconciled. Preserve durable and provider evidence
in the operational incident record. Then use the exact dispatch ID, job ID
and heldClaims claim fingerprint from status, plus a non-secret audit reference:

```sh
./node_modules/.bin/tsx scripts/issue-dispatch-cutover.ts attest <dispatch> <job> <claim> <audit-reference> --all-instances-stopped --all-executions-reconciled
```

This is not a force-release. It stores a permanent receipt for that exact
claim, refuses an observably live worker, and leaves the queue paused and the
claim owned. After starting only compatible binaries and resuming the queue,
let the usual recovery sweep reconcile the attested claim. If a parent still
cannot read back an ambiguous follow-up, or an exact task cannot safely be
reconciled, it remains held. Do not invent an exit result or clear it manually.

If an interrupted **parent** began an irreversible follow-up request and you
choose not to continue it, use the same verified stop/reconciliation procedure
and replace `attest` with `retire-parent` for the held claim. The sweeper will
record a terminal failure for that exact parent and use the normal occurrence
settlement path. It will not resend the request, start a child or clear any
receipts. Choose this instead of `attest` when you do not want parent replay.

### A follow-up waiting for comment read-back

A lost POST response can leave the parent **pending** between read-back
attempts, with no running claim to attest. Prefer restoring GitHub read access
so the worker can find the comment. If you choose to abandon this request,
pause the queue and fence the fleet as above. Independently reconcile the exact
comment and confirm no request is still in flight. A missing marker or timeout
alone is not proof. Record the evidence in the incident log. Only for a matching
`pendingFollowups` entry in fresh `status` output, run:

```sh
./node_modules/.bin/tsx scripts/issue-dispatch-cutover.ts retire-pending-followup <dispatch> <job> <checkpoint> <audit-reference> --comment-reconciled --all-instances-stopped --all-executions-reconciled
```

This records an audited failure for that exact pending parent. It does not
repost or delete a comment, infer delivery, remove the queue job, or release
the slot. Resume the compatible durable workers for ordinary settlement;
the delayed delivery is now stale. A changed checkpoint requires a new review.

## Investigating a held disk-refusal comment

An unresolved comment blocks rollback even when the issue slot is free. Check
`heldRefusals` in `status` for the repository, issue, dispatch ID and claim
fingerprint. The normal durable sweeper can settle a lost response by finding
the app's own `<!-- propr-dispatch-refusal:<dispatch> -->` marker. If a
comment might have landed, leave it held and restore read access or reconcile
the bot identity. A timeout, missing marker, stopped worker or elapsed time
**does not prove non-delivery**.

Only if independent evidence proves the exact request **never reached GitHub**
(for example a traced crash before the request was sent), preserve that evidence
in the incident record. Under the exclusive fence above, pause the queue, stop
all publishers, reconcile executions and confirm no request remains in flight.
In durable mode, use the current fingerprint and a non-secret audit reference:

```sh
./node_modules/.bin/tsx scripts/issue-dispatch-cutover.ts attest-refusal-not-sent <dispatch> <claim> <audit-reference> --all-instances-stopped --all-executions-reconciled
```

`non_delivery_attested` records proof for this claim only. It does not send,
clear the claim, change mode or unblock rollback. Resume the compatible durable
workers to drain. The sweeper must check GitHub again: a verified marker settles
the report without reposting, an uncertain read leaves it held, and only a
clean absence allows a new send. Another ambiguous send needs its own proof.

## Independent labelled issue scheduling

After durable dispatch is active, open the repository's settings and configure **Ordinary issue queue**. The options are off by default. Enter priority labels highest first (for example `p1`, `p2`, `p3`), or leave the list empty to keep the normal ordering. An issue without a matching label ranks after the listed labels; if several match, the highest wins. Equal ranks retain their durable receipt insertion order. Priority follows bounded live observations; changing labels does not interrupt an admitted or running issue. GitHub observations are bounded by a short request deadline. A genuinely unreadable candidate waits rather than blocking a ready one; a candidate not yet examined in the cohort budget never loses priority. A budget interruption, even midway through several successful blocker reads, is not evidence that the peer is held; its own normal full-window delivery can finish that observation. The worker persists incremental label-rank observations for the exact repository, ready receipt set, policy and observed label revision, including across worker processes and restarts. Each delivery scans at most a bounded page, and slow dependency proofs are needed only for a receipt that could outrank the current one. An earliest highest-priority receipt does not need younger peers sampled. A rank observation is not permission to launch: the selected winner must prove its own dependencies live under its delivery deadline, and the exact durable wave, cohort and policy are checked under the claim writer lock. Genuine unavailable or blocked peer observations keep their original, expiring recheck horizon across worker restarts; they cannot be reused after expiry. A contradictory newer peer observation, including recovery before a hold expires, fences the old proof without discarding existing rank coverage. Budget-interrupted peers and truncated final winner rechecks remain unverified, never held. Refreshing an unchanged rank preserves its ordering age separately from transient readiness freshness. A single verified ready superior is enough to defer a lower-ranked arrival without re-proving all remaining superior peers. A claim or observed label/cohort/policy change starts fresh ordering. Existing issue webhooks and polling label snapshots fence changed waiting issues across workers, even when they create no new dispatch. There is no fixed receipt limit or total age cutoff for an actively progressing scan. Idle progress is refreshed after five minutes, and cached dependency verdicts expire independently. External edits not yet observed are not instantaneous; rank evidence represents last-observed labels, with the winner freshly rechecked. Persistent GitHub outages, continually changing cohorts or missing deliveries can still delay a safe decision rather than falling back to FIFO. This orders ready ordinary work within one repository, not all jobs or all agent/provider runtime capacity across repositories. An issue that is already executing, an explicit submission, plan/epic, goal child, publication or retry retains its existing scheduling path.

Turn **Wait for GitHub blocked-by issues to close** on to require a complete dependency read and positive closed-state proof for every listed blocker, including cross-repository blockers. An open blocker, missing permission, malformed or incomplete response, exceeded page limit or read failure keeps that issue waiting; independently ready issues can proceed. The GitHub App installation must be able to read the dependency endpoint and each blocking issue. This uses links visible to that installation; GitHub cannot report links it silently hides from the caller. Waiting dependency checks retry after 30 seconds or the installation's cooldown, whichever is later. The same receipt survives worker restart or queue redelivery. A removed trigger or closed issue is still handled by the existing withdrawal guard; if a second read does not confirm withdrawal, the receipt is deferred for a fresh scheduling decision, never launched without dependency proof. No dependency or priority labels are changed by ProPR.

CLI equivalent (replaces both options together):

```sh
propr repo toggle owner/repo --ordinary-issue-queue '{"priorityLabels":["p1","p2","p3"],"respectBlockedBy":true}'
propr repo toggle owner/repo --ordinary-issue-queue '{"priorityLabels":[],"respectBlockedBy":false}'
```

Legacy dispatch does not provide equivalent atomic ordering. The settings API refuses activation unless durable mode is active, and restoring legacy mode requires disabling both options first. FIFO is the order in which authorized requests were durably reserved, not GitHub timestamps or the order of agent process startup after provider/capacity deferrals.
