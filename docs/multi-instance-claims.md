# Sharing a repository across instances

Design proposal for #3918, not a supported failover mode. For now, keep repository
lists disjoint. The [local dispatch ledger](issue-dispatch-design.md) serializes
workers sharing one database, not two installations with separate stores. The
[worker's marker checks](docs/architecture/worker.md#multiple-instances-on-one-github-installation)
reduce overlap but neither identify the owner nor make a read and write atomic.

## Which system can arbitrate?

| Option | What it can do | Failure boundary |
| --- | --- | --- |
| [GitHub labels](https://docs.github.com/en/rest/issues/labels) and [comments](https://docs.github.com/en/rest/issues/comments) | Show progress and a stable, opaque claim ID. A late reader can stand down. | Two readers can both see no marker. Adding the same label doesn't identify the winner; deleting by name cannot require the original owner. Ordering comments after the fact cannot undo an agent launch. |
| [Git reference per event](https://docs.github.com/en/rest/git/refs#create-a-reference) | One deterministic ref name, with an owner-specific commit, gives a create-if-absent candidate even for direct webhooks. Read back the exact ref after an ambiguous response; a 422 alone isn't proof of contention. | Requires Contents write and leaves visible repository state. Ref deletion has no expected-old-SHA parameter. Even conditional ref updates cannot fence label writes or stop an old runner. |
| Connect with a durable claim service | Choose one capable instance, store its lease and generation in one transaction, and serialize writes through the same authority. | Single delivery alone loses work after an ACK followed by a crash. Polling, direct webhooks and local schedulers must also participate. On coordinator outage, pause shared work, never fall back to competing local execution. |

## Proposed opt-in protocol

1. Keep the existing single-instance path. Enable coordinated mode only after
   all writers for a repository have joined and existing work has drained or
   been reconciled. A direct GitHub App must use the same claim service even
   without Connect delivery. Uncoordinated or mixed installations must partition
   repositories; a shared App identity does not identify a worker.
2. Persist an inbox receipt before acknowledging delivery. Deduplicate by stable
   repository ID and logical occurrence, **not** by webhook delivery ID. Use
   label application event ID, comment ID plus relevant revision, review ID,
   CI run/attempt and head, ultrafix cycle/step, or automation ID and scheduled
   occurrence. Keep distinct events on one PR ordered. An issue matrix is one
   claim, not competing claims for each requested model.
3. Filter by repository authorization, runtime readiness and requested
   agent/model before assigning. Prefer the PR's previous owner; retain work
   if no eligible instance exists. Show observers, owner, lease health and
   pending reason on Repositories. A pin limits eligibility; a handoff drains
   the current owner before changing it.
4. Renew using coordinator time and compare-and-set on owner and generation.
   Route GitHub mutations, including cleanup and delayed retries, through one
   serialized writer per resource. Reject stale generations; drain outstanding
   requests and reconcile ambiguous results before advancing. Reuse an opaque
   operation marker for status comments. A worker retaining independent write
   credentials can bypass fencing, so it cannot offer this guarantee.
5. On configurable lease expiry, stop new writes and verify the previous
   runtime is stopped or fenced. Recover branch, PR, comments and current head
   from GitHub plus durable checkpoints. If evidence is insufficient, surface
   an attention item rather than launching a duplicate. Otherwise advance the
   generation, log the handoff and publish one takeover notice. Exactly-once
   claim selection does not mean exactly-once external side effects.

## Acceptance tests before rollout

Use two independent databases and queues against one fake GitHub repository
and a controllable coordinator clock. Race a poll against the same label webhook;
deliver the same PR comment concurrently, then a different comment; withhold the
requested model on one instance; stop the owner before and after launch. Verify
one eligible owner, no premature takeover, no stale cleanup after handoff,
recovery after a lost write response, and no work lost when the service restarts.
Exercise direct and Connect intake together and verify zero coordinator calls
in single-instance mode.
