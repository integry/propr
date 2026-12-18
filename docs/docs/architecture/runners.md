---
sidebar_label: "Runners"
title: "Runner architecture"
description: "How ProPR places agent runs on runners: the runner model, placement, admission, the runner protocol, event streaming and replay, fencing, trust, runner providers and the supported hosts."
---
# Runner architecture

A **runner** is a place where agent runs execute. This page explains how
runners fit together: what a runner is, how a run is placed on one and
admitted, what the instance and a remote runner process say to each other,
how output survives a dropped connection, how a run that lost its runner is
fenced, what a runner is trusted with, and how provider plugins add machines.

For day-to-day tasks see [Operate runners](../operations/runner-operations.md).
For the Settings page, CLI and MCP surfaces see [Manage and observe runners](../operations/runners.md).
For each runtime's configuration see the [Agent Runtime Reference](./agent-runtime.md).

## Supported hosts

A machine running `propr runner` needs Docker and runs the ProPR agent image,
which is published for Linux `amd64` only. This is the same support statement
as [the setup docs](../tutorials/setup.md#system-requirements):

| Host | Status |
| --- | --- |
| Linux `amd64` with Docker Engine | **Native and recommended.** The agent image runs natively. |
| Apple Silicon macOS with Docker Desktop | **Supported through emulation.** Docker Desktop runs the Linux `amd64` agent image under Rosetta or QEMU. The runner reports itself as emulated, and runs are slower. |
| Linux `arm64` with `binfmt` emulation | Works the same way as the Mac (emulated). It has not been exercised as much. |
| Native `arm64` | **Not available yet.** No native `arm64` agent image is published. |

The runner pins `--platform linux/amd64` on every pull, run and build, so an
`arm64` engine never resolves another manifest. A host whose engine cannot
start the image is refused. The message says how to turn on emulation: the
Docker Desktop setting, or `docker run --privileged --rm tonistiigi/binfmt --install amd64` on Linux.

## The runner model

There are two layers: **runner definitions**, which agents name, and
**enrolled machines**, which run `propr runner`.

| Kind | What executes the run | Where it is defined |
| --- | --- | --- |
| `docker` | A container on the worker's Docker daemon, or another daemon named by `DOCKER_HOST` in the runner's settings | Built in, or an operator definition |
| `sprites` | A leased Sprite from the pool | Built in, or an operator definition |
| `fly-machines` | A fresh Fly Machine per run | Built in, or an operator definition |
| `remote` | A long-lived `propr runner` on a machine that joined the instance | Created by **Add remote runner** or `propr runner add` |
| `ephemeral` | A disposable `propr runner run --ephemeral` inside the agent image, one run, then discarded | An operator definition for a job service |
| `plugin` | Machines a [runner provider](#runner-providers) plugin starts and stops, each running `propr runner` | **Add provider runner** or `propr runner add --provider` |

- **Definitions** are stored with the instance settings (`agent_runners`).
  Each has an `id`, a `kind`, `settings`, an optional operator `limit`, an
  optional `rate` and an `enabled` flag. An agent's `runtime` lists definition
  ids in order of preference.
- **Enrolled machines** are rows of the `runners` table: a runner id, its
  state (`pending`, `active` or `revoked`), the fingerprint of its public
  key, what it last reported about its host, and its connection state. A
  `remote` definition points at one enrolled machine: by default the machine
  with the same id, or another one named by `PROPR_REMOTE_RUNNER_ID` in its
  settings. Several definitions can point at one machine. Admin actions on an
  alias, such as a new token or revoke, act on that machine.
- **Provider machines** enrol as runners of their own, but agents name the
  provider-backed definition, never its machines. Placement and the admission
  limit see the parent definition.

## Placement

Placement picks one runner from the agent's list for each run (`runAgent` in
`agents/runtime/registry.ts`):

1. **Capability filter.** Runners that cannot run the job are skipped: a disabled runner,
   one that cannot enforce the run's restricted network, one that cannot apply
   the run's Extension Library classes, one that lacks the run's CLI version,
   runtime packages or bind mounts, and a provider runner whose plugin is
   paused, disabled or failing. A run is never moved to weaker isolation than
   it requires.
2. **First free slot.** The run takes the first remaining runner with room.
   Choosing the runner and taking the slot happen in one atomic admission
   acquire.
3. **Spill.** When no runner has room, the run waits on its preferred runner.
   After `PROPR_AGENT_RUNNER_SPILL_SECONDS` (default 60) the next runner may
   admit it too, and so on down the list.

The chosen runner is recorded on the task (`agent_runner`, the `agent.runner`
timeline event with the spill source and wait, and the estimated hourly price
of each candidate) and in the run's compute usage. Cost never reorders
runners: placement follows the agent's preference order.

## Admission

Every physical execution, on every runner, takes a holder in one Redis
ledger. Protocol `runners-v2` is described in
[Physical agent-run admission](./agent-run-admission.md). For runners this
means:

- **One atomic check.** The global limit, the agent's ceiling and the
  runner's **effective limit** are checked together. The effective limit is
  the lower of the limit the runner **infers** and the **operator** limit on
  its definition, and it is read again before every acquire.
- **What each runner infers.** A remote runner divides the CPUs and memory its
  Docker engine reports by the per-run limits. An ephemeral runner holds
  one run. A provider runner holds `maxMachines × runsPerMachine` (one run per
  machine for an ephemeral provider). See
  [Per-runner limits](../operations/agent-run-capacity.md#per-runner-limits).
- **Dispatch boundary.** Remote and provider runners admit at dispatch. The
  run's id is attached to its holder before the start request is sent, and
  the container carries a digest of the admission token
  (`propr.runner.admission`).
- **Release after removal.** An attached remote slot is released only on
  confirmed cleanup: a successful `remove` reply (including idempotent absence),
  a runner removal event, or a reap report. Lease expiry tries to trigger
  removal; it does not prove that removal happened (see [Fencing](#fencing)).
- **Identity.** A remote runner registers the identity `remote:<runner id>`.
  Before registering, the instance checks that the runner reports no runs
  (`assertEmpty`).

## The runner protocol

`propr runner run` is a long-lived process, shipped in the CLI, that manages
Docker on its own machine. Both sides compile against
`packages/shared/src/runnerProtocol.ts`. The protocol is JSON messages over an
abstract duplex channel:

| Direction | Message | Purpose |
| --- | --- | --- |
| runner → instance | `hello` | Protocol version, runner id, instance hash, the runs it holds with their acknowledged and end offsets and leases, and runs it removed on its own (`reaped`). Also whether it enforces restricted networking, and whether it is ephemeral. |
| instance → runner | `welcome` / `refused` | Accepts the version (with `resume` offsets per run), or refuses it with both versions named. |
| instance → runner | `request` | One operation (below), answered by a `response` with the same id. |
| runner → instance | `event` | One event of a run with its spool `offset` and `end`. |
| instance → runner | `ack` | The instance has processed a run's events up to an offset. |
| runner → instance | `run-reaped` | A run removed because its lease lapsed. It is repeated until the instance answers `reaped-ack`. |
| both | `forward` | Bytes of one connection through a run's loopback forward. |

Operations: `capabilities`, `prepare-image`, `probe-image`,
`build-runtime-image`, `start`, `renew-lease`, `write-stdin`, `stop`, `inspect`,
`collect`, `remove`, `open-forward` and `close-forward`.

**Interactive stdin.** A `start` with `interactiveStdin` keeps the run's stdin
open; `write-stdin` writes to it (at most 64 KiB per call) or ends it. Runners
report the `interactiveStdin` and `transientInteractiveOutput` capabilities.
Interactive output uses a small memory-only buffer and disables Docker
container logging; normal runs still use the durable event spool. The
instance refuses a login if either capability is missing. Input belongs to
the first attachment, so restart the login if the attachment is lost. After
a runner process restarts, it removes interrupted interactive sessions
rather than adopting them. Agent logins run this way on instances without
Docker (see
[Interactive login without Docker](../features/agents-and-models.md#interactive-login-without-docker)).

**Versions.** The current protocol is **v2**: `probe-image` and
`build-runtime-image` are required, so a v1 runner cannot safely start runs.
An instance accepts only the versions in `SUPPORTED_RUNNER_PROTOCOL_VERSIONS`.
Upgrade the instance and its runners together, as described in
[Upgrade the runner process](../operations/runner-operations.md#upgrade-the-runner-process).

**Run specs.** The instance renders each run. A runner needs no knowledge of
GitHub or the provider to execute one. The runner refuses:

- host bind mounts and host env files;
- named networks;
- variables without a value, and multi-line variables;
- a restricted network it cannot enforce.

Variables go in through a private env file, so they never appear in a process
list. Files (credentials, the prompt, skills, lock files) are uploaded into
the stopped container before it starts. They are root-owned and read-only.

### Transports

| Transport | How | Used by |
| --- | --- | --- |
| `stdio` | One JSON message per line on the runner's stdin and stdout; logs on stderr. | A runner started as a child process, locally or through `ssh host propr runner run --transport stdio`. The CI and live acceptance suites use it. |
| Dial-out (`websocket`) | The runner opens a WebSocket to `/api/runners/connect` (subprotocol `propr-runner-ssh.v1`) and runs an SSH client over it. The API is the SSH server. | Every joined runner (`propr runner join`), behind NAT or not. Nothing listens on the runner host. |
| Internal channel | A worker in another process opens `/api/internal/runners/<id>/channel` on the API process holding the session, signed with `SYSTEM_TASK_SECRET`. The API splices it to a channel inside the session. | Workers not in the API process. |

Inside a dial-out session, the runner asks for a remote forward of the virtual
address `propr-runner:1`. Each protocol connection the instance opens arrives
there as a channel. A second virtual port (`propr-runner:1+<version>`)
answers only `probe-image`, so the connection test never replaces the
connection a worker drives runs over. Both sides send SSH keepalives every 15
seconds. After three silent intervals the session closes with code 4408.
The API process holding a session records it in Redis
(`propr:runner-session:<id>`), with a deadline it keeps pushing forward. If
that process dies, any other API process notices the deadline passing.

"Dial-in over SSH" in these docs means you reach the machine over SSH to
bootstrap it: the SSH form of the join command, or `ssh host propr runner run --transport stdio`.
A joined runner's session always dials out.

## Event streaming and replay

Output is never lost by a dropped connection or a slow instance:

- **Spool.** The runner writes every event of a run to a per-run spool on disk
  and sends it with its byte `offset` and `end`. Output events carry their own
  per-stream offset (stdout and stderr count separately).
- **Window.** At most `DEFAULT_RUNNER_SEND_WINDOW_BYTES` (1 MiB) of
  unacknowledged events are in flight per run. The rest waits in the spool.
- **Acknowledgement.** The instance acknowledges an offset only after the run
  pipeline has accepted the chunk. That pipeline feeds the live log, session
  inspection, secret redaction and the cost guard. An event the pipeline
  throws on is not acknowledged.
- **Replay.** On reconnect, `welcome` names the offset the instance already
  holds for each run, and the runner resumes there. An instance that lost
  what it had not acknowledged omits that offset, and the runner replays from
  the last acknowledged one. Either way the events arrive in spool order, with
  nothing lost or repeated.
- **Cap.** Past the per-run spool cap (64 MiB by default,
  `--spool-cap-mib`), the oldest unacknowledged events are dropped behind one
  explicit `truncated` marker covering the dropped range.
- **Live output on the task page.** Remote output enters the same pipeline as
  a local Docker run, chunk by chunk, so the task page streams it live. The
  timeline shows the runner disconnecting, and since when
  (`agent.runner.connection`), and the replay on reattach.
- **Runner restarts.** A restarted runner finds its containers by label and
  adopts them. Its spool continues at the next offset. Output a container
  wrote while no runner process was attached is not in the stream, and the
  stream says so with a `reattach` startup event.

## Fencing

A run that lost its runner must not keep running unaccounted for, and its slot
must not be reused while it might. Both sides enforce this.

**On the runner: leases and self-fencing.** Every run has a lease that the
worker renews. When a lease lapses, the runner stops and removes the
container on its own and reports the run as `lease-expired`. It records the
reap on disk before removing anything and retries a failed removal, so a
crash mid-reap still produces the report. A dropped connection extends every
lease to at least the **grace window** (3 minutes by default; runner
`--grace-seconds`, worker `PROPR_REMOTE_RUNNER_GRACE_MS`), so a short outage
can be reattached. Keep the runner's grace no longer than the worker's.

**On the instance: admission fences.**

- **Disconnect fence.** When a session ends, the runner is marked
  disconnected and a fence is scheduled for when the lease window ends. The
  schedule is kept in Redis, so it survives an API restart. If no new session
  arrives in time, the runner's holders are fenced. The fence reaches only
  holders admitted before the fence was claimed (`admittedUntil`), so work
  admitted after a reconnect is never touched.
- **Revocation fence.** Revoking a runner fences every holder on it at once.
- **What a fence does.** A fenced holder's next renew fails, so its worker
  stops the run. Recovery then removes the execution through the runner's own
  hook (`removeExecution`) before the slot is released. An unreachable holder
  normally blocks new starts until recovery works. A standalone attached
  holder with unconfirmed cleanup can instead be isolated (or quarantined
  after permanent revocation). Its capacity remains charged, while healthy
  runners can use spare capacity.

A run past its grace window fails on the instance with a transport error. A
live owner can still finish an ordinary disconnect after the lease grace
period, but that is not removal proof and cannot release an attached remote
holder, even before a revocation fence reaches Redis. Recovery
after a worker crash has no owner estimate and requires evidence that the run
is gone before releasing its charge. If a runner loses the result of an engine
create and cannot tell whether it may still complete, cancellation does not
report removal or reap. The runner persists that uncertainty across a restart
and reconciles any container it actually finds by ownership labels. An empty
listing alone cannot settle an unaccounted-for create.

## Trust

A runner receives repository tokens and provider credentials for every run
placed on it. Adding one is therefore an explicit administrator action, and
the exchange is built so that nothing reusable leaks:

- **Enrolment.** An administrator creates the runner and gets a one-time
  enrolment token (`prre_…`). The token expires after one hour by default,
  24 hours at most, and only its hash is stored. On first start, the runner
  generates an **Ed25519 key** and presents the token with its public key at
  `POST /api/runners/enrol`. From then on, only that key is accepted for that
  runner id.
- **Pinned host key.** The enrolment answer carries the instance's host key,
  which the runner pins. Every later session checks the server's key against
  it.
- **Key storage.** The key (`runner-key.pem`) and identity (`config.json`) live
  in `$PROPR_RUNNER_HOME` (default `~/.propr/runner`), which only the owner
  can open. No keychain is used.
- **Session authentication.** The SSH user is the runner id, and the key must
  be the enrolled one. A wrong key, or an unknown, pending or revoked runner,
  is refused with close code 4403. A refused runner does not retry. It
  supervises its runs until their leases lapse, then exits 78 (0 under
  launchd).
- **The token over SSH.** The SSH form of the join command passes the token in
  the runner's environment (`PROPR_RUNNER_TOKEN`). The SSH command itself
  contains the token and may appear in process arguments or shell history.
- **Bootstrap handoff.** A provisioned machine whose boot script is readable
  by others (cloud-init user data) never receives the token. It gets a
  one-time bootstrap code (`prbc_…`) that it redeems at
  `POST /api/runners/bootstrap`. The token is stored sealed under a key
  derived from the code, and the code works once.
- **What a run can reach.** Runs get no host bind mounts or host env files.
  Container names include a digest of the runner id and instance. The runner
  touches only containers whose `propr.runner.id`, `propr.runner.instance` and
  `propr.runner.run` labels show they are its own. ProPR MCP is reached
  through a loopback forward inside the run, never through the host's
  network. Restricted runs use a per-run allowlist proxy when `propr runner join`
  verified it (see [Network egress](./agent-runtime.md#network-egress)).
- **Revocation.** Revoking closes the session in whichever API process holds
  it (announced over Redis) and fences the runner's holders. The runner's
  reconnects are refused from then on.

## Runner providers

A **runner provider** is part of a plugin
([`contributes.runnerProviders`](../plugins/authoring.md#runner-providers)):
handlers that `provision`, `status`, `list`, `price` and `destroy` machines on
a service. The provider **never carries runs**. Every machine it starts runs
the same `propr runner` process as a hand-joined machine, enrols with a
one-time token, and from then on talks to the instance directly over its own
dial-out session.

| Provider mode | Machine | Example |
| --- | --- | --- |
| `host` | A long-lived VM running the `propr-runner` service. It holds `runsPerMachine` runs (default 2) and is destroyed after `idleSeconds`. | [Hetzner Cloud](../plugins/hetzner-cloud.md) |
| `ephemeral` | The agent image started as a one-off machine running `propr runner run --ephemeral`. It holds one run, then exits and is destroyed. | [Fly Machines](../plugins/fly-machines.md) |

The provisioning controller (`runners/providers/runnerProviderController.ts`)
runs on the worker and does all the scaling:

- **Scale up.** When runs wait and the machines that are up or starting cannot
  take them, or fewer than `minWarm` are up, the controller reserves a slot
  under the runner's `maxMachines` and the instance-wide
  `PROPR_PROVIDER_MACHINES_MAX` (default 10). It then mints a one-time token
  (or bootstrap code) and calls `provision` with a provisioning id generated
  beforehand. If a `provision` outcome is lost, the controller asks `list` for
  that id before retrying, so it never creates a second machine. A machine is
  ready when its runner joins, not when the handler returns.
- **Destroy.** The controller destroys a machine when:
  - it has not joined within `joinTimeoutSeconds`;
  - it has been idle for `idleSeconds` and is above `minWarm`;
  - it is ephemeral and its run has ended;
  - its runner was revoked;
  - it disconnected and the service reports it failed or gone, or it stayed
    disconnected past the join timeout;
  - its definition was removed;
  - it was started with provider settings the runner no longer has (an
    administrator changed its server type or location) and holds no run.

  A failed `destroy` is retried with backoff and surfaced to operators, since
  a surviving machine keeps costing money. Machines already up are still
  checked and destroyed after their plugin is disabled, and a disabled runner
  or plugin keeps no machine warm. A plugin cannot be uninstalled, nor its
  connection cleared, while any of its machines is up, since destroying one
  needs that connection.
- **Machines that stop before joining.** A starting machine that the service
  reports failed or gone (an image whose entrypoint exits, a crash at boot), or
  that is still not joined when the join timeout passes (it boots but cannot
  reach the instance: a wrong instance URL, a firewall, a broken bootstrap), is
  destroyed and counted. After three in a row the runner is blocked like a
  failed provisioning: the runs waiting on it fail, or move down their agent's
  runner list, with "N machines in a row did not get their runner joined;
  the last: `<detail>`" (Fly Machines names the exit code). It is tried again after
  the cooldown or once its settings change; a machine that joins clears the
  count. Without this, a broken image started a new billable machine every
  minute for as long as a run waited.
- **Machines deleted outside ProPR.** `status` is asked at most once a minute
  per machine. A ready machine whose runner disconnected, and which the
  service reports gone, is dropped and replaced on demand.
- **Orphans.** A periodic `list` finds machines tagged with this instance that
  the controller no longer tracks, and destroys them. A machine tagged for
  another instance is never touched.
- **Health.** While the plugin is paused, disabled or degraded, or its calls
  keep failing, its runners are unavailable to placement, so runs spill to
  the next listed runner. Runs already on its machines continue, since they
  never pass through the plugin.
- **Settings changes.** An administrator can replace a runner's settings in
  place (`PUT /api/admin/runners/:id/settings`, `propr runner set`, **Edit
  settings**). Each machine stores the provider settings it was started with.
  One whose settings differ from the runner's current ones takes no new runs,
  is not counted as warm or as room for waiting runs, and is destroyed once no
  run holds it. It keeps its slot until then, so `maxMachines` still holds.
  New machines get the new settings. New scaling limits apply on the next pass
  to every machine. A provision block (no machine after a refused or
  exhausted `provision`) lasts until its cooldown ends or the provider settings
  change, so new settings are tried at once.
- **Replaced token.** Saving a replacement clears only the failure window and
  provisioning block tied to that connection's previous credential. General
  provisioning and machine-start failures keep their cooldown. The API
  rechecks availability after a save, and the worker retries cleanup refused
  by the previous credential on its next pass, even for a disabled runner.
  A late 401 or 403 from a request already using the previous credential
  cannot refuse the replacement. The plugin page shows only refusals tied
  to the currently saved credential, and keeps **Connect** unfinished while
  that credential is refused.
- **State.** Machines are stored in `runner_provider_machines`, so a restarted
  worker resumes where the last one stopped.

## Compute cost

Each settled run is priced at its runner's rate, and the source is recorded
in `costSource`:

1. `runtime`: the runtime reported its own cost.
2. `runner_rate`: the operator's rate on the definition (`propr runner rate`).
3. `provider_price`: the provider plugin's `price` handler. Hetzner Cloud
   prices from its API; Fly Machines from Fly's published list prices built
   into the plugin (its API returns none).
4. `rate_table`: `PROPR_COMPUTE_RATES`, by runner id and then by kind.

If none applies, the run is unpriced (`null`); ProPR never guesses a price.
A runner billed while idle (`monthlyUsd`, or a rate with `billedWhileIdle`)
also reports idle cost per runner. Idle cost is never attributed to a run.
See [Compute usage](./coding-agent-integration.md#compute-usage).

## How this is tested

| Layer | Where |
| --- | --- |
| Protocol, spool, leases, forwards, adoption against a Docker simulator | `packages/cli/src/runner/runner.test.ts`, `spool.test.ts`, `attach.test.ts`, `forwardSidecar.test.ts` |
| Dial-out sessions, fences, enrolment, provider controller | `packages/api/test/runnerDialOut*.test.ts`, `runnerEnrolment.test.ts`, `packages/core/test/runnerFenceQueue.test.ts`, `runnerProviderController.test.ts` |
| A real runner against a **second Docker daemon** (CI job `Runner End-to-End`) | `packages/cli/src/runner/runner.dockerE2e.test.ts`, `.github/workflows/runner-e2e.yml` |
| A real runner on a **second host** over SSH (live, gated by environment variables) | `test/remoteRunner.live.test.ts` |
| Recorded acceptance on real machines and accounts | [Runner acceptance](../operations/runner-acceptance.md) |

The CI job and the live suite share their scenarios
(`packages/cli/src/runner/testing/runnerAcceptance.ts`):

- capabilities and the image probe;
- a run with live output, collection and removal;
- the loopback forward ProPR MCP uses;
- reattach with resume offsets;
- replay of unacknowledged output;
- grace-window expiry, with the run removed before it is reported.
