# Scheduled Dot private-draft pickup: developer proof, not a feature

This proposal and test do not change production code, a database migration, the
Dot MCP surface, existing scheduling, repository grants, or foreground/review
claims. The proof runs against only a simulated host and in-memory SQLite:

    node --test test/dotScheduledDraftPlanPrototype.test.mjs

## Why a generic scheduled claim is unsafe

ProPR main c2d1048d separates the 45-minute first-claim window for exact PR
reviews from their run budget. For a new plan or implementation, the current
dispatch sets a 30-minute default deadline at enqueue; claiming near the next
30-minute wake gives little or no time to finish. A live lease lasts only five
minutes and needs renewal while the client is actually running. A scheduler
wake is not a heartbeat.

Existing claim flags are not exclusive lanes. With planning and merge disabled,
general claims can still take implementation. Turning planning on permits plans
but does not exclude other work. Using the review queue's awaiting state for
plans would also be unsafe during mixed deployment: an older general claimer
can see any expired leased row, no matter how it entered that state. Validate
the lane and repository before acquiring any lease, not after reading the
assignment.

## Proposed first slice

- One private new draft plan for one explicitly approved fixture repository and
  authenticated host. Require an owner-authorized producer marker and bind the
  draft workspace to an exact input digest. Do not infer this marker from
  `kind: plan`, a PR number, client input, or prompt content. Ordinary plans,
  imports, repairs, implementation, merges, and reviews are ineligible.
- Keep scheduled-only rows physically out of the legacy selector, or use a
  fully versioned state and prove no old claimant can reclaim them at any phase.
  Keep the existing OAuth grant, policy checks, review/foreground defaults,
  scheduler and worker instructions unchanged. No general claim fallback.
- Atomically acquire at most one exact, eligible lease within its first-claim
  window. The fixture uses 45 minutes for pickup, 15 minutes for completion,
  and a renewable five-minute lease within that deadline. At most one
  replacement rotates the lease without resetting the completion budget.
  Production must also enforce owner, capacity, workflow and stop checks before
  admission and provide distinct expiry, exhaustion and cleanup receipts.
- Bind heartbeats and completion to the current authorized repository, host,
  assignment, lease, and bounded time. Expiry, revocation and cancellation must
  fence the result write. Pausing forbids new claims; let an in-flight authorized
  run finish only if still executing and holding a live lease. No background
  heartbeat or retry is implied by a saved schedule.
- Accept one result with the exact input digest. The test persists only a small
  synthetic text output. Production must call ProPR's canonical validator and
  save only a private draft; no Git, issue creation, dispatch, refinement,
  publishing, or approval transition can follow this receipt.

The test covers pre-lease lane and grant filtering, unchanged normal work,
fresh but bounded result time, lease rotation, stale/foreign/lost leases,
wrong input, oversized or non-draft output, at-most-once completion, and Stop
or pause. It does not test a real connector, distributed SQLite contention, or
the planner's actual write path.

## Before any staging test

Require an explicit opt-in that names staging, one disposable repository,
one private draft, and one bounded wake; the existing MCPTest review-only pilot
must not change. Confirm the client can discover exact-kind capability and
complete the bounded input/output contract, then queue only the authorized
draft and let the wake pick it up without a manual claim. Verify one private
result for the exact snapshot and one terminal receipt; no repository write,
other queue mutation or further claim. This needs the production admission,
compatibility and cancellation fences listed above before a live test.
