---
sidebar_label: "Runner acceptance"
title: "Runner live acceptance"
description: "The recorded acceptance of runners on real machines and accounts: commands, expected outcomes and the record of each run, including those not performed yet."
---
# Runner live acceptance

Issue #4092 requires the runner path to be proved on real machines: a NAT
host, a Fly-hosted control plane, an SSH-bootstrapped host, an Apple Silicon
Mac, and each official provider plugin against a real account. This page is
the runbook and the record. Each acceptance run lists:

- the exact commands;
- what must be observed for it to pass;
- an **Outcome** record.

An outcome is filled in only by whoever performed the run, with the date, the
ProPR commit, the host and the evidence (command output, task links,
screenshots). A run not performed stays **Not performed**, with the reason.
It is never reported as passed. Redact one-time tokens from evidence,
including the printed join and SSH commands. Use `--no-connect` for service
installation so that enrolment exits instead of running in the foreground.

## Record at a glance

| # | Acceptance run | Outcome |
| --- | --- | --- |
| A0 | Automated: runner against a second Docker daemon (CI) | Added in #4092. First result is in the pull request's `Runner End-to-End` check, not recorded yet. |
| A1 | Local Docker plus a dial-out runner behind NAT | **Not performed**: needs a second machine behind NAT and a running instance |
| A2 | Fly-hosted control plane with Sprites plus a dial-out runner | **Not performed**: needs a Fly.io account, a Sprites token and a runner machine |
| A3 | Dial-in runner bootstrapped over SSH | **Not performed**: needs an SSH-reachable Linux host with Docker |
| A4 | Apple Silicon Mac with Docker Desktop, joined and started by launchd | **Not performed**: needs a physical Apple Silicon Mac |
| A5 | Hetzner Cloud provider plugin against a real project | **Not performed**: needs a Hetzner Cloud project and API token |
| A6 | Fly Machines provider plugin against a real organization | **Not performed**: needs a Fly.io organization and deploy token |
| A7 | Disconnect and reattach with replay; grace-window expiry | **Not performed live**: needs a runner on a second host. The same checks run in A0 against a second daemon. |
| A8 | Revoke a runner with a run in flight | **Not performed**: needs a running instance with a joined runner |
| A9 | Compute cost and its source for each runner kind | **Not performed**: needs A1–A6 |

**Why these were not performed.** The change was prepared by an unattended
agent run in a Linux container. That container had no Docker daemon, no
`ssh` client, no second machine, no Mac, and no Fly.io, Sprites or Hetzner
credentials. It could build and typecheck the suites and confirm that they
skip without their variables, nothing more. Every live run below needs a
person with those machines and accounts.

## Shared preparation

- An instance built from the commit under test, with agent-run admission on
  (`PROPR_AGENT_RUN_LIMIT=4`, `PROPR_INSTANCE_ID=<id>`).
- `API_PUBLIC_URL` (or `PROPR_RUNNER_INSTANCE_URL`) reachable from the runner
  machines.
- `PROPR_REMOTE_RUNNER_IMAGE=docker.io/propr/agent@sha256:<digest>` on the
  API and workers.
- ProPR MCP enabled.
- A test repository registered, and one agent (for example Claude Code) with
  working credentials.
- On every runner machine: Docker, and `npm install -g propr-cli@<version under test>`.
- Record the outcomes as `YYYY-MM-DD, commit <sha>, <host>`, followed by the
  evidence.

## A0. Automated: a runner against a second Docker daemon

The CI workflow `.github/workflows/runner-e2e.yml` (`Runner End-to-End`)
starts a Docker-in-Docker daemon and runs
`packages/cli/src/runner/runner.dockerE2e.test.ts` against it. To run it
locally with Docker:

```bash
npm ci && npm run test:prepare
docker run -d --privileged --name propr-runner-e2e-dind -p 127.0.0.1:23750:2375 \
  -e DOCKER_TLS_CERTDIR= docker:27-dind --host=tcp://0.0.0.0:2375 --host=unix:///var/run/docker.sock --tls=false
PROPR_RUNNER_E2E_DOCKER_HOST=tcp://127.0.0.1:23750 PROPR_TEST_REQUIRE_DOCKER=1 \
  npx tsx --test --test-reporter=spec packages/cli/src/runner/runner.dockerE2e.test.ts
docker rm -f propr-runner-e2e-dind
```

It passes when all nine tests pass:

- the second daemon is not the default one, and the run's container lives on
  it only;
- capabilities, and the image probe reports `native`;
- a run's live output, exit code 7, collected file and removal;
- the loopback forward returns `PING FROM THE RUN`;
- reattach resumes with no gap or duplicate;
- unacknowledged output is replayed from offset 0;
- a short lease renewed immediately before disconnect is extended through
  the grace window, the container is gone before the `lease-expired`
  report, and the run id is reused;
- a restarted runner adopts the run;
- nothing is left on the daemon.

**Outcome:** the suite has not run in this environment (no Docker). Its first
CI result is in the pull request's `Runner End-to-End` check.

### Live suite on a second host

The same scenarios, against a real `propr runner` on another machine over SSH:

```bash
PROPR_RUNNER_LIVE_SSH=runner@build-box.internal \
PROPR_RUNNER_LIVE_IMAGE='docker.io/propr/agent@sha256:<digest>' \
  npx tsx --test --test-reporter=spec test/remoteRunner.live.test.ts
# On an Apple Silicon Mac:
PROPR_RUNNER_LIVE_SSH=me@mac.local PROPR_RUNNER_LIVE_EXECUTION=emulated \
PROPR_RUNNER_LIVE_COMMAND='PATH=/opt/homebrew/bin:/usr/local/bin:$PATH propr runner run' \
PROPR_RUNNER_LIVE_DOCKER=/usr/local/bin/docker \
PROPR_RUNNER_LIVE_IMAGE='docker.io/propr/agent@sha256:<digest>' \
  npx tsx --test --test-reporter=spec test/remoteRunner.live.test.ts
```

Each `[runner-live]` line it prints is the evidence to paste into A3, A4 or A7.

## A1. Local Docker plus a dial-out runner behind NAT

**Setup.** Use an operator-defined local Docker runner
(`{"id":"local-box","kind":"docker","settings":{},"enabled":true}` in
`agent_runners`), not the read-only built-in `docker`. Allow at least two
concurrent runs globally and on the agent. The second machine is a Linux `amd64` host behind NAT with no
inbound ports, for example a home network or a cloud VM with no public
inbound rule.

```bash
# Workstation
propr runner add nat-box --id nat-box
# On nat-box (behind NAT), using the printed command:
propr runner join 'https://<instance>' --token 'prre_…' --no-connect && propr runner install
systemctl --user daemon-reload && systemctl --user enable --now propr-runner.service && loginctl enable-linger "$USER"
propr runner status
# Workstation: set the runner limit so the spill is observable
propr runner limit local-box 1
propr runner limit nat-box 1
```

In the agent editor, set the agent's runners to `local-box`, then `nat-box`.
Then set `PROPR_AGENT_RUNNER_SPILL_SECONDS=30` on the worker.

**Checks.**

1. Start one task. It runs on `local-box`: the timeline shows
   `agent.runner local-box`.
2. Start a second task while the first runs. It waits on `local-box`, and after
   30 s spills to `nat-box`. The timeline shows `spilled from local-box after 30s`,
   and `propr admission` shows one run on each runner.
3. The task on `nat-box` uses ProPR MCP. Its run reaches
   `http://127.0.0.1:39081/api/mcp` through the forward (no public MCP URL is
   configured), and an MCP tool call such as `get_task` succeeds.
4. The task page of the `nat-box` run streams output live while it runs.
5. Both tasks complete and open pull requests.

**Outcome:** Not performed. The reason is in the table above.

## A2. Fly-hosted control plane with Sprites plus a dial-out runner

**Setup.** Deploy with `propr deploy fly` (Sprites runtime), then join a
runner from any machine, using the runner port that does not wake the
Machine. After deployment, add an operator definition
`{"id":"sprite-pool","kind":"sprites","settings":{},"enabled":true}`
to `agent_runners`. The built-in `sprites` limit is read-only. Allow two
concurrent runs globally and on the agent and use the spill delay from A1.

```bash
propr deploy fly            # follow the prompts; Sprites as the runtime
propr runner limit sprite-pool 1
propr runner add laptop --id laptop
# On the runner machine:
propr runner join 'https://<app>.fly.dev:8443' --token 'prre_…' --no-connect && propr runner install
```

Start the service using the printed commands. Set the agent's runners to
`sprite-pool`, then `laptop`.

**Checks.**

1. A task runs on Sprites.
2. Start a second task while the first still occupies `sprite-pool`. After
   the spill delay it runs on `laptop` and completes.
3. When the Fly Machine stops for idle shutdown, the runner keeps retrying on
   port 8443 without waking it. When a request wakes the instance, the runner
   reconnects (`propr runner list` shows `connected`).

**Outcome:** Not performed. The reason is in the table above.

## A3. Dial-in runner bootstrapped over SSH

**Setup and checks.**

```bash
propr runner add ssh-box --id ssh-box --ssh runner@ssh-box.internal
# Run the printed SSH command as-is. It checks the remote CLI before using the token.
ssh runner@ssh-box.internal 'systemctl --user daemon-reload && systemctl --user enable --now propr-runner.service && loginctl enable-linger $USER'
ssh runner@ssh-box.internal 'ls -ld ~/.propr/runner && ls -l ~/.propr/runner'   # drwx------, runner-key.pem -rw-------
propr runner list           # ssh-box: connected, ok
```

Then run the [live suite](#live-suite-on-a-second-host) against the same
host, and one real task placed on `ssh-box`.

**Outcome:** Not performed. The reason is in the table above.

## A4. Apple Silicon Mac with Docker Desktop, started by launchd

Record this the way [the macOS local setup acceptance](./macos-local-setup-acceptance.md)
records its native evidence: the exact commit, the Mac model, the macOS and
Docker Desktop versions, the emulation setting, and the command output.

```bash
# Workstation:
propr runner add mac-box --id mac-box
# On the Mac:
sw_vers; uname -m; docker version --format '{{.Server.Version}} {{.Server.Arch}}'
propr runner join 'https://<instance>' --token 'prre_…' --no-connect && propr runner install
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.propr.runner.plist
launchctl kickstart -k gui/$(id -u)/dev.propr.runner
launchctl print gui/$(id -u)/dev.propr.runner | grep -E 'state|pid'
tail -n 50 ~/Library/Logs/propr-runner.log
propr runner status
```

**Checks.**

1. `propr runner join` reports the agent image probe as emulated, and the
   runner row in Settings shows OS `darwin/arm64` with emulation.
2. A task placed on the Mac completes. Its timeline has
   `agent.runner.emulation`, and its output has the emulation note.
3. ProPR MCP works over the forward: an MCP tool call from the run succeeds.
4. **Sleep.** Run `pmset sleepnow` (or close the lid) with no run in flight,
   wait five minutes, and wake the Mac. The log shows the clock jump and an
   immediate reconnect, and `propr runner list` shows `connected` within a
   minute.
5. **Sleep mid-run.** Repeat with a run in flight and sleep longer than the
   grace window. On wake, the runner reports the run as removed
   (`lease-expired`), and the task fails with a transport error.
6. `launchctl kickstart -k …` restarts the agent, and the runner reconnects.

**Outcome:** Not performed. The reason is in the table above.

## A5 and A6. Official provider plugins against a real account

Run these once per official provider plugin:
[Hetzner Cloud](../plugins/hetzner-cloud.md) (A5, a `host` provider) and
[Fly Machines](../plugins/fly-machines.md) (A6, an `ephemeral` provider). Also
complete each plugin README's smoke-test checklist.

```bash
# A5: substitute an available server type, location and image digest.
propr runner add cloud --provider hetzner-cloud/server --max-machines 2 --idle-seconds 120 \
  --setting location=fsn1 --setting serverType=cx22 --setting 'agentImage=docker.io/propr/agent@sha256:<digest>'
propr runner list --json | jq '.runners[] | select(.id=="cloud") | .machines'
# A6: substitute the dedicated app and a digest Fly can pull.
propr runner add flyrun --provider fly-machines/machine --max-machines 2 \
  --setting app=propr-runners --setting 'image=registry.fly.io/propr-runners@sha256:<digest>'
propr runner list --json | jq '.runners[] | select(.id=="flyrun") | .machines'
```

**Checks.**

1. **Scale up.** With no machine running, start a task on the runner. A
   machine is provisioned: the Runners page shows `provisioning`, then
   `starting`, then `ready` once its runner joined.
2. **Run completion.** The run completes on that machine.
3. **Idle destroy.** After `idleSeconds` (host) or at the end of the run
   (ephemeral), the machine is destroyed. It is gone from the provider's
   console, and the Runners page shows it destroyed.
4. **Provider price.** On Hetzner Cloud, the run's compute cost shows source
   `provider_price`, at the server type's hourly price converted at USD per
   EUR. On Fly Machines, it shows `provider_price` at Fly's list price of the
   guest in its region (see the plugin page). Record both rates.
5. **Deleted outside ProPR.** While a machine is ready, delete it in the
   provider's console (`hcloud server delete …` or `fly machine destroy --force …`).
   Within a few minutes the Runners page drops it. The next waiting run starts
   a new machine, and no orphan remains.

**Outcome (A5, Hetzner Cloud):** Not performed. The reason is in the table
above.
**Outcome (A6, Fly Machines):** Not performed. The reason is in the table
above.

## A7. Disconnect and reattach; grace-window expiry

The [live suite](#live-suite-on-a-second-host) covers both by killing the SSH
session that carries the runner connection. Against a joined runner, the same
checks on a real task:

1. **Reattach with replay.** While a task on the runner is printing, cut the
   runner's network for about a minute, less than the grace window. For
   example run `sudo iptables -I OUTPUT -d <instance ip> -j DROP`, then
   `sudo iptables -D OUTPUT -d <instance ip> -j DROP`, or turn Wi-Fi off. The
   timeline shows `agent.runner.connection` disconnected, and since when. On
   reconnect, the live log fills in the missed output in order, with no gap
   and no repeated line, and the task completes.
2. **Grace expiry.** Cut the network for longer than the grace window. The
   task fails with a transport error. While the runner is disconnected,
   `propr admission` still counts the attached run even if the lease has
   elapsed or a local `docker ps` no longer shows the container. After
   reconnecting, the runner reports the run as `lease-expired` or confirms
   removal. An authenticated removal acknowledgement or reap report, not
   the passage of time, permits that charged slot to be reused.

**Outcome:** Not performed live. The reason is in the table above. A0 covers
transport and reaping against a second daemon. Disposable Redis tests cover
admission proof and continuing on healthy runners without reusing the charge.

## A8. Revoke a runner with a run in flight

```bash
# While a task is running on nat-box:
propr runner revoke nat-box --yes
propr admission
```

**Checks.**

1. The task fails, and the revocation is on its timeline.
2. `propr admission` shows the unconfirmed holder as `recovering`, still
   counted against instance, agent and runner limits. With spare capacity,
   a new task can start on a different healthy runner; if the held charge
   fills an applicable limit, that task must wait instead. No definition of
   the revoked machine can take new work.
3. Lease expiry and an operator observing the container gone on the revoked
   machine are not acknowledgements received by ProPR. The closed runner
   session cannot provide a new removal acknowledgement, so no automatic
   release is expected in this case.
4. The runner's log shows the refusal (close code 4403). The service stays
   stopped after its runs are removed: exit code 78 on systemd,
   `systemctl --user status propr-runner` shows it inactive, and launchd does
   not restart it.
5. Joining again with the old identity is refused.

**Outcome:** Not performed live. The reason is in the table above. Disposable
Redis and fake-runner tests cover the retained charge, spare healthy capacity,
and the requirement for confirmed removal.

## A9. Compute cost and its source per runner kind

For each runner kind used in A1–A6, open one completed task's run summary
(Consumption) and `propr stats cost`. Record the compute cost and
`costSource`:

| Runner kind | Rate configured | Expected source | Recorded |
| --- | --- | --- | --- |
| `docker` | `PROPR_COMPUTE_RATES={"docker":{"perHourUsd":0.01}}` | `rate_table` | Not performed |
| `remote` (nat-box) | `propr runner rate nat-box --monthly 20` | `runner_rate` (and idle cost on the runner) | Not performed |
| `sprites` | `PROPR_COMPUTE_RATES` `sprites` entry | `rate_table` | Not performed |
| `plugin` (Hetzner Cloud) | none | `provider_price` | Not performed |
| `plugin` (Fly Machines) | none | none (unpriced) | Not performed |

**Outcome:** Not performed. The reason is in the table above.

## Scheduled staging intake and revoke checks (#4344, #4345)

**Status: not performed.** The `Runner staging acceptance` workflow schedules a
04:17 UTC daily staging check and also supports manual dispatch. The
`live` job is **skipped** unless the repository variable
`PROPR_RUNNER_STAGING_ACCEPTANCE=1` is set on `integry/propr`; it runs only
from main, never PR code. The PR fixture checks have a separate concurrency
group and cannot displace a pending staging run. A green fixture check or skipped
live job is **not** acceptance. The existing nightly second-Docker-daemon test covers individual
runner operations, not this GitHub intake path.

### Prerequisites before enabling

This PR supplies the workflow and scenario client, **not** a provisioned
staging controller. Do not enable it until an operator has set up:

- A dedicated ephemeral/self-hosted Linux Actions worker with Node 22+, label
  `propr-disposable-runner-staging`, isolated runner group restricted to this
  trusted workflow on main, and protected environment `runner-staging-acceptance`.
- An exclusive ProPR staging instance at the tested revision, capacity one,
  only a synthetic agent, no model credentials, no shared DB, queue or
  Docker daemon. Scope a separate GitHub App installation and intake to
  `integry/propr-test` only. There must be two distinct staging Docker hosts.
- A trusted **staging-only driver** listening on the local, access-controlled
  Unix socket `/run/propr-runner-staging/acceptance.sock`. This is a new
  test-fixture contract, **not a ProPR production endpoint**. The protected
  driver owns test credentials; no PAT, SSH command, target hostname or
  machine identifier is accepted from a dispatch. Absence of the socket,
  a rejected proof or a timeout fails the enabled job. Do not substitute
  the offline fake or run this against a shared GitFix installation.

### Driver contract and evidence

The client sends JSON `{version:1,repo,revision,run}` via `POST /v1/<action>`
with additional release conditions described below. The driver must
independently enforce scope, verify isolation on **every** mutation, and derive
resource IDs from the run. Echo the envelope and action with the actual observed
values checked in `scripts/runner-staging-acceptance.mjs`. Never echo
credentials, raw logs or user content. The per-step deadline is 85 s except
for physical removal (330 s, allowing the default three-minute grace plus lease
expiry).
The steps are:

1. `inspect`: read-only, attest the dedicated single-slot staging instance,
   exclusive pair of machines, matched revision, real dial-out and Docker,
   test-repo-only intake, synthetic-only execution, unused run namespace.
2. `prepare`: acquire the run namespace; create and join two **new** runner
   records named `s-<first 27 nonce hex digits>-a` and `-b` (31 characters).
   Verify both names are unused and persist their exact machine IDs against
   the full nonce; a name match alone is not ownership. Never adopt, stop or
   revoke existing runner registrations. `fallback`: open a run-tagged GitHub
   issue on the ordered fixture route A then B. For that same issue/task, observe
   the actual effective candidate order, both configured, A offline at route time,
   B ready and selected, and one real container on B exiting 0. An unrelated
   health snapshot, or B success with A unconfigured or second, is not fallback.
   Do not substitute a direct task submission.
3. `hold`: reconnect A, open another issue, observe its running task and
   Docker container on A. `revoke`: ordinary revoke, *not* force release;
   observe that task's recovering holder. `waiter`: open the third issue
   targeting B; observe that holder (not a timer) blocking its start.
4. `observe-removal`: inspect A's actual Docker engine for the exact recorded
   container's absence while the same holder remains charged. Return the complete
   machine holder inventory, including nested or non-visible entries. It must
   contain exactly one holder: the recovering holder from this run (machine,
   runner, opaque non-secret holder ID, task, issue and container). A filtered
   view or aggregate count is not proof.
5. The client requests `confirmed-release` only after that proof and sends
   `condition.expectedHolder` with that exact identity. Under the exclusive
   fixture lock, before the machine-wide operation, the driver independently
   rechecks the full machine inventory, revoked state, run ownership and
   physical absence, with no intervening holder or registration changes allowed.
   On any mismatch it must abort **without calling release**. Return the fresh
   pre-mutation inventory and attestation of the lock and removal, not only the
   number released. The caller cannot enforce server behavior; the driver needs
   its own tests showing it never executes the machine-wide mutation when the
   inventory changes or the fixture lock cannot be held. A successful response
   lets `completion` verify the original queued task, issue, release ordering,
   real healthy-runner exit and absence of duplicate tasks.
6. `cleanup` must be idempotent and only close/remove run-owned disposable
   issues, tasks and new registrations. The driver needs a server-side lease
   and expiry sweeper: a killed Actions job cannot guarantee final cleanup.
   An absent response does not imply a failed mutation; preserve ownership
   and check pending work before cleanup.

Publish only the run ID/revision/result. Never mark either issue live-verified
until the enabled live job completes on the real fixture with cleanup confirmed.

### Existing integration points for a staging driver

- Intake: create an issue in the dedicated test repo with its configured
  primary processing label and fixture-agent selector. Exercise the normal
  GitHub daemon intake described in `docs/docs/architecture/daemon.md`; do not
  use a direct task-submission API as a substitute.
- Registration: `POST /api/admin/runners/remote` and the real CLI
  `propr runner join` / `connect` (see `runnerRouteRegistry.ts` in
  `packages/api` and `packages/cli/src/commands/runnerDialOutCommands.ts`).
  Keep each single-use token with its own test host. Record the machine ID
  separately from its short runner alias.
- Observation: `GET /api/tasks` filtered to the staging repository,
  `GET /api/task/:taskId/history`, `GET /api/agent-run-admission`
  and exact run/runner labels on the **owning** Docker host. Aggregate
  counters alone cannot prove the identity of a task or a removed container.
- Revoke, then release: `packages/cli/src/commands/runnerAdminCommands.ts`
  and `POST /api/admin/runners/:runnerId/{revoke,release-runs}`. The REST
  release is machine-wide, not a per-holder removal proof. Before invoking
  it, recheck exclusive ownership, no other holders, exact single-holder
  identity and physical absence. Do not send an affirmative CLI confirmation
  instead of that observation.
- The deterministic agent here means a **fixture executable/image** without
  a model or network, not ProPR's Synthetic Pools: those route to direct
  provider accounts. Provisioning must supply the digest-pinned fixture,
  test-only GitHub intake identity, dedicated host supervision and lease
  cleanup before the controller can drive those real services.

### First controller milestone

Start with read-only `inspect`, then one run-scoped GitHub intake/fallback
scenario using the two registered fixture runners and cleanup. Prove the
real ordered route for that issue, including A offline at route time, before
adding revoke/release capabilities. Do not enable this workflow as a partial
test: the release-side controller, fixture lock and complete evidence
are still required. This workflow does not provision the instance, runner
machines, test agent, controller or credentials.
