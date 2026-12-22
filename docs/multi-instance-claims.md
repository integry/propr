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

## Decision: one opt-in coordinator, not one webhook destination

Use a durable coordinator alongside Connect and a **single fenced writer**
for shared repositories. A direct GitHub App, poller or scheduler must use
the same coordination domain even when it bypasses Connect delivery. Without
that service, use disjoint repository lists. A GitHub ref alone cannot retire
a previous owner's permissions. This is a new protocol, not a feature of the
current relay.

[Connect acknowledgements](docs/operations/propr-connect.md#delivery-decisions-and-acknowledgements)
are terminal, even `ignored` and `blocked`. Delivery interest filters events;
it does not authorize an actor or reserve capacity. Keep local policy checks.
In coordinated mode persist the occurrence and enough evidence to reconstruct
it **before** acknowledging delivery. Losing a client's response must not
lose the receipt or count acceptance twice. A peer declining a model is not a
terminal decision for the group. Negotiate these semantics explicitly; never
interpret an old client's ACK as a lease.

### One occurrence, one resource lane

- Deduplicate across delivery paths by GitHub host, immutable repository ID
  and logical occurrence, not installation, instance or webhook delivery ID.
  Use the label application event, comment ID and actionable revision, review
  ID, CI run/attempt and head, Ultrafix cycle/step or shared automation ID and
  scheduled occurrence. Resolve a poll and webhook to the same event; if a
  reapplication cannot be distinguished from replay, reconcile before acting.
- Serialize distinct commands in durable admission order per issue or PR.
  A matrix is one occurrence with multiple children. Bind a new PR to the
  originating owner before releasing its pending follow-ups. Keep completed
  receipts across lane reuse so a late retry returns its original result.
- Only authorized, ready peers supporting the requested agent/model can win.
  Prefer the PR owner. An unavailable model does not permit taking a live
  owner's lane: arrange a drained handoff first. With no candidate, retain
  pending work. Repositories shows peers, owner, lease health and wait reason;
  a pin restricts candidates, and an operator handoff uses the same drain.

### State transitions and crash boundaries

| Transition | Durable rule |
| --- | --- |
| Pending → leased | In one coordinator transaction reserve the idle lane, record the occurrence, owner incarnation, increasing epoch and deadline. Concurrent losers neither enqueue nor mutate GitHub. |
| Leased → admitted | Bind the grant to the local dispatch and persist a replayable receipt before launch. Retry interrupted admission with the same occurrence key. Renew only before expiry against the exact owner and epoch using coordinator time. |
| Admitted → settled | Account for every child, register publication intents and reconcile their results before reopening the lane. Record terminal refusal or cancellation too; a replay cannot resurrect it. |
| Expiry or handoff → draining | Refuse further launch permits, renewals and writes from the old epoch. Drain in-flight operations and establish that the old runtime stopped or is fenced. Expiry alone is not stop evidence. |
| Draining → reassigned or held | Reconstruct the branch, head, comments and owed operations from GitHub and durable checkpoints. Advance the epoch atomically for a capable successor; log and publish one takeover notice. Hold for operator attention if evidence or unique local edits are missing. |

The [SQLite reservation](../packages/core/src/queue/issueDispatchLedger.ts)
and [Redis PR lease](../src/jobs/prProcessingLock.ts) remain local guards,
not shared epochs. Persist the grant alongside the local dispatch identity
or PR handoff. No network call belongs inside a SQLite transaction. Recheck
authority at worker admission, including delayed retries and recovery. If
the coordinator is unreachable, pause shared work, never run it locally by
default. Keep credentials, worktrees, prompts and logs local; share opaque
identifiers, checkpoints and outcome references, not private workspace data.

A lease check followed by a direct GitHub write still races takeover. Route
branch updates, PR creation, labels, status comments and cleanup through the
writer, which accepts only the current grant and serializes by resource.
Give each effect a stable key across epochs. After a lost response, reconcile
against the expected head, existing PR or opaque comment marker; do not
blindly repeat a POST or remove a label of uncertain ownership. An unresolved
request blocks handoff. One live claim does **not** guarantee exactly-once
external effects.

### Passive occurrence journal

The [shadow journal](../packages/core/src/intake/sharedOccurrenceJournal.ts)
records resolved label applications and issue comments (including PR
conversation comments) in a separately provisioned SQLite store. It orders
observations, not work: replay returns the first receipt, and a conflicting
target requires reconciliation. Both observers must use the same store and
canonical GitHub web hostname. An edit needs a stable edit identity; neither
a timestamp nor a hash of the current text proves which edit occurred.

This module is not connected to intake. It stores identifiers only, not the
evidence needed to recover an action. A receipt must **not** acknowledge
delivery, suppress a task, or authorize a launch or GitHub mutation.

### Shadow ownership comparison

The [offline comparison](../packages/core/src/intake/shadowOwnership.ts)
takes a receipt and a synthetic snapshot for its lane. Only a matching first
unsettled receipt in an idle lane with reconciled writes can produce a
candidate. The journal cannot determine settlement, so the fixture supplies
the head explicitly. Replaying a receipt after the head advances cannot
nominate a peer for the newer command.

One ready, authorized instance must cover every requested agent/model pair.
A pin narrows that set. An existing PR binding requires the exact owner
incarnation, even when another instance is capable. A restart, partition,
pin change or missing model cannot establish a safe handoff. No owner means
**known unbound**; use an unknown lane state when evidence is missing.
For unbound ties, instance ID order makes comparisons reproducible, not fair.

These facts are test inputs, not peer claims or a new trust protocol.
A candidate is not a grant. The comparison neither updates the journal nor
runs in intake. Durable lane state, authenticated capability evidence,
draining, handoff, leases and writer fencing are still required before rollout.

### Offline lane reservation

The [lane fixture](../packages/core/src/intake/shadowLanes.ts) adds a separate
table to an explicitly provisioned shadow journal. In a single SQLite write,
it checks the first unsettled receipt and records at most one candidate for
that lane. The first eligible snapshot to win the insert is recorded; this
does **not** resolve contradictory peer policy or establish trust. A retry
returns no new reservation, including after a lost response.

Committed epochs increase across the store and may have gaps. SQLite can
reuse a rolled-back epoch, so settlement also checks a fresh random nonce
per attempt. A returned row is provisional until commit. Only the matching
reservation with synthetic evidence of stopped work, completed children and
reconciled writes can settle. A one-minute fixture deadline uses database
time and never releases the lane on its own. There is no delivery
ACK, dispatch, or authority to write. The app does not provision these tables
or call the fixture.

### Offline heartbeats

For long-running fixture work, `renewShadowLane` compares the busy snapshot
against the exact incumbent, including boot identity, required capabilities,
pin and journal head. Missing or draining evidence holds. One conditional
update checks the attempt and previous deadline while it is still live, and
sets a new deadline one minute from SQLite time, not one minute from the old
deadline. Two callers using the same previous deadline cannot both extend it.
A heartbeat in the same clock tick that would not extend the deadline is a
no-op. Use the committed result for binding, settlement or recovery.

On a lost response, `readShadowAttempt` reads back only that same unsettled
attempt, never a successor. It can return an expired row for reconciliation;
it cannot make it live. Neither operation grants launch or write authority.
Draining is a fixture input, not a durable runtime transition.

### PR affinity and interrupted follow-ups in the fixture

Use a fresh shadow store. Call `bindShadowPR` with the exact active, unexpired
origin reservation and the resolved issue and PR numbers in the same repository.
Use `reserveShadowFollowup` for PR comments, including ones observed before
binding: an unknown origin holds the comment. The general lane API cannot
infer that an unbound issue comment belongs to a PR. If an observer already
reserved that lane, binding fails rather than silently adopting it. A committed
binding outlives origin settlement. Even the general reservation insert now
checks that the selected instance and boot match any durable binding.

`recoverShadowPR` models a **mid-follow-up** crash only. The store must confirm
expiry and the exact unsettled reservation. A synthetic snapshot must confirm
the owner, reconciled writes and eligible successor; the fixture must separately
attest that the runtime and children stopped and the owed work was recovered.
In one transaction, retire the old attempt, move the binding, and reserve the
same receipt with a new epoch and nonce. Keep retired attempts for fencing;
a stopped incarnation cannot take back this lane. SQLite writer contention
can return a hold. Re-read state before retrying. Normal settlement may still
win first, in which case recovery cannot restart the command.

This does not recover real GitHub state or authenticate evidence. Idle-owner
handoff, publication through a fenced writer, takeover notices
and live intake remain out of scope. Never use these records to decide who
may run a task or remove a processing label.

### Optional PR comment origin receipts

The narrow comment-intake safeguard does not use any of the shadow tables.
For a GitHub.com repository, an operator can provision a local snapshot of
signed origin receipts. When the snapshot proves exactly one trusted issuer for
the authenticated repository ID and pull request number, only that instance
admits actionable PR conversation or inline review comments. A verified foreign
receipt prevents queueing, refusal or command replies and per-comment admission
receipts on that peer. The owner still applies the existing author, trigger and
assignment rules. No proof, disagreement, an unreadable snapshot, or an event
without the authenticated resource identity leaves existing behavior unchanged.
Changing the repository name or the PR head does not change its GitHub identity.
An edit still withdraws work from the previous comment revision before the normal
intake check decides whether to admit the replacement.

This is disabled by default. Give cooperating instances distinct, stable
`PROPR_INSTANCE_ID` values: lowercase ASCII DNS labels, 1–61 characters,
using letters, digits and interior hyphens only. Use this same form in the
issuer list and receipts because the packaged API uses lowercase identities.
A noncanonical local ID or configured issuer ID disables the safeguard for
that snapshot. Do not edit the issuer in a signed receipt; reissue any older
receipt under its canonical ID after verifying ownership again. Point
`PROPR_PR_ORIGIN_REGISTRY_FILE` at a small regular file at an absolute path
on each controller/daemon. Mount this file
outside agent worktrees and keep it writable only by trusted operators;
symlinks and files writable by the group or everyone are not used. Replace snapshots atomically
instead of editing in place. A restored instance should keep its original
instance ID and trust configuration. Only enable where every cooperating peer
uses the same evidence and the origin receives the GitHub events independently;
a local ignore is not a delivery or failover request.

The deployment supplies the snapshot. Its JSON has `version: 1`, `issuers`
and `origins` arrays:

- Each issuer has `id` (its stable instance ID), `publicKey` (a canonical unpadded
  base64url Ed25519 SPKI DER public key), and `repositories` (decimal-string
  GitHub repository IDs it is authorized to attest for). Do not share signing
  keys between instances or with coding agents.
- Each origin has `host: "github.com"`, `repositoryId` (decimal string),
  `pullRequestNumber` (positive integer), `issuer`, and `signature` (canonical
  unpadded base64url Ed25519 over the UTF-8 bytes of compact JSON
  `["propr-pr-origin-v1","github.com",repositoryId,pullRequestNumber,issuer]`).
  Mint only after the trusted publisher confirms the exact PR creation or
  verifies its own authenticated creation record. Do not sign a PR just because
  of a GitHub author, branch, description, label, or missing local task.
- Keep the file at most 256 KiB and at most 64 issuers and 2,048 receipts.
  Duplicate receipts are harmless; distinct trusted issuers for the same PR
  leave ownership unknown. Revoking a key or removing a receipt restores the
  unknown path, not ownership by another peer.

The automatic failed-CI reporter also checks the live PR's base repository and
PR number before claiming a failure or posting/updating a report. A peer with
a verified foreign receipt skips the report, including during recovery polling.
The owner and instances with no conclusive receipt use the usual PR label,
head and failure checks. This neither forwards events nor withdraws work
already queued.

Automatic conflict resolution also skips a proven peer-owned PR before
reserving a Redis attempt or queueing a job. This covers pull-request events,
base-branch pushes and the repair sweep. For `auto_merge.require_up_to_date`,
if a comparison shows the head is behind, a peer with a verified foreign
receipt does not claim an update turn or request a branch update. If ownership
is discovered only after an update reports a conflict, the peer also suppresses
the waiting comment. The separate scheduled clean-branch sweep checks the
authenticated base repository and PR number before comparing commits, recording
a dispatch, or requesting an update. A verified peer skips that PR and still
advances its sweep cursor; unknown ownership preserves normal sweep behavior.
This does not change merges of already-current heads or manual commands.

There is no automatic minting, registration, distribution, lease or transfer
protocol in this increment. Existing queued work, other CI-triggered work,
status updates, direct API submissions and delivery policy are not governed
by these additions. Do not treat this as safe shared-repository mode;
without an independently verified setup, keep repository lists disjoint.

### Rollout boundary

Leave single-instance repositories on today's path with no coordination call.
Start with shadow comparisons, then pause intake, reconcile existing work,
and require all writers to support the protocol before switching the repository.
A worker retaining independent write access defeats fencing. Do not enable
shared mode for such an installation, even if it advertises delivery interest.
Roll back only after draining all shared grants and restoring a single writer.

## Acceptance tests before rollout

Use two independent databases and queues against one fake GitHub repository
and a controllable coordinator clock. Race a poll against the same label webhook;
deliver the same PR comment concurrently, then a different comment; withhold the
requested model on one instance; stop the owner before and after launch. Verify
one eligible owner, no premature takeover, no stale cleanup after handoff,
recovery after a lost write response, and no work lost when the service restarts.
Exercise direct and Connect intake together and verify zero coordinator calls
in single-instance mode. Crash between grant and local reservation, and between
local commit and admission receipt. Replay an old comment after a newer one,
deliver a genuine relabel, partition a still-running owner, and attempt a pin
change during a pending write. Assert the writer's actual calls and task starts,
not just the final labels. An ambiguous stop must hold the lane; a verified stop
must resume the owed operation without replaying completed work.
