# Issue dispatch: design for review

Status: proposed, not implemented. See #3873 and the reviews on #3999 and #4075. This covers the legacy-queue handover as well as dispatch; green fresh-install tests alone did not catch the previous failures.

## Ownership and state

One SQLite slot per canonical issue identity (provider/repository identity plus issue number, using the existing canonical resolver). Its current dispatch has an immutable ID, a monotonic generation, an immutable accepted request and routing snapshot, and durable publication and execution evidence. Compare-and-set every mutation on issue, dispatch ID and generation, with an expected state or revision where required. A fresh request can acquire an empty or settled slot in one short transaction; replay of the same ingress identity returns its original receipt. Preserve required receipts across slot reuse. An occupied slot returns busy for another intent even if Redis has no job yet. No loser mutates GitHub, rewrites the winning payload, or returns the winner's receipt as its own.

Keep the slot occupied during preparation, publication, parent dispatch, live matrix/retry children, and final SQLite settlement. The parent only registers children; parent completion is not issue completion. On disk-pressure deferral the same job delays and does not consume an attempt. A later request after final refusal gets a new dispatch ID and new job IDs. Application code never removes or replaces jobs to obtain a slot.

## Publication, execution and recovery

1. Reserve the slot, bind any plan or submission occurrence, and persist the accepted request or a replayable preparation intent in the same SQLite transaction. Webhook, poller, plugin, plan implementation, explicit submission and issue follow-up use this reservation path. Keep GitHub and Redis calls outside SQLite transactions. Explicit intent supplies routing directly rather than toggling the trigger label to induce another producer. Issue follow-ups reserve before posting; only that intent can resume its comment or label projection. Use a dispatch-scoped comment marker and reconcile ambiguous GitHub writes by read-back; do not blindly resend an ambiguous POST. Treat external projection as idempotent where possible and keep unresolved operations visible, rather than promising exactly-once GitHub side effects.
2. Publish from durable records. The parent ID is unique to the dispatch; every child is registered in SQLite with a stable logical execution key and its own unique job ID before Redis is called. Lost publish acknowledgment retries that same ID and verifies it belongs to that record. Redis can deliver a stale record; the worker rejects it at state-and-generation admission before any side effects. An acknowledgment is conditional and cannot regress a row already admitted by a worker. Do not equate missing Redis data with a completed run.
3. Persist the worker's claim and stable task/run identity before invoking the runner, and reconcile existing task/run evidence before retrying an ambiguous launch. An expired heartbeat alone cannot authorize running a second copy: require proof the old execution cannot still act, or surface an unresolved dispatch and withhold automatic takeover. Keep retry/handoff identity explicit so advancing a real attempt cannot erase evidence about an earlier one. Record the first execution admission that proves work started; the matrix parent, delay, or uncertain legacy history is not proof of actual execution or proof of its absence.
4. Commit terminal evidence and matching plan/submission updates in the same SQLite transaction. If a projection cannot be atomic, persist an independently replayable obligation keyed by dispatch and occurrence; sweep it even after terminal settlement and slot advancement. Plan writes must match the linked nonterminal occurrence and wait for all relevant children. Refused children release through the same settlement path as refusal of the parent. Final comments and plan reasons use the same recorded start facts (unknown history gets neutral wording). Preserve disk measurements and final reports from #3862. Keep failed BullMQ jobs under a bounded retention policy, with SQLite retaining the evidence required after Redis cleanup.

## Upgrade and rollback boundary

Migrate schema additively. Do not allow old binaries to publish against the same queues and database while the new ownership rule is active. Pause intake for the cutover, drain or inventory live legacy parents **and** children, and keep the affected issue busy until correlated evidence settles them. Do not treat an absent fixed-ID job as clean when an execution child or initial submission may still exist. Continue existing failure-evidence reconciliation for legacy submissions, even if an observation row was materialized. Keep ambiguous legacy plan occurrences untouched instead of guessing ownership. Before rolling back, pause producers and workers and drain or account for versioned work; do not restart an unfenced producer alongside live versioned jobs.

## Required verification before ready for review

| Fault injected | Required outcome |
| --- | --- |
| Two distinct producers reserve from separate SQLite connections, including plan vs. follow-up | One winner, immutable payload, no label/comment side effect or misleading success from the loser |
| Process stops after reservation; Redis hangs; add succeeds but its reply is lost | Replay the durable request after restart; unrelated SQLite writer still commits; one admitted job |
| Worker starts before publication acknowledgment, or a stale publisher resumes after a later generation starts | No state regression, no deletion, no admission of stale work |
| Crash after child registration or after uncertain task launch; delayed provider handoff survives restart | Recover the existing logical execution and task; never start a second copy without proof |
| Parent or final child refused; process dies on the settlement boundary | Correct plan/submission result converges after restart; historical and later occurrences are unchanged |
| Clean upgrade, live legacy child, removed legacy submission plus final-failure evidence | No double run or stranded submission; ambiguous correlation is surfaced |
| Disk deferral, final refusal, relabel/re-detection | Same ID and no attempt spent for deferral; fresh ID after refusal; consistent evidence-based report |

Use a table-driven SQLite transition suite and real SQLite + BullMQ/Redis fault-injection tests at public producer and worker entry points. Assert negative side effects and restart outcomes, not just row counts on a happy path. No production code, migration or test changes are included at the design-review stage.
