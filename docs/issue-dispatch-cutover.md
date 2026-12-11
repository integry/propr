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
   any unlinked processing plan. A missing job, PID from another boot, elapsed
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

Status shows the exact dispatch/job, task/run key, state, reason and
`effects_started_at`. A null checkpoint allows a still-owned pre-effects
claim to be revoked by a compare-and-set. A non-null checkpoint means external
effects **may** have started, not that they finished. Preserve SQLite, task
history, provider and GitHub evidence. Correlate executor and actual outcome
before deciding how the business operation ended, including already-created
PRs or posted comments. If the worker recorded a stop-backed provider retry
or terminal outcome, let that same durable workflow reconcile it. If the
evidence does not establish a safe next action, **leave the dispatch held**.
The operator command intentionally cannot rearm/settle an ambiguous run; it
does not invent a terminal outcome, and cannot declare it safe to downgrade.
